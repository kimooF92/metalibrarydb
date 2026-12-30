import assert from "node:assert/strict";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
const dist = fileURLToPath(new URL("../dist-connected", import.meta.url));
const context = await chromium.launchPersistentContext("", {
  channel:"chromium", headless:true, args:["--disable-extensions-except="+dist,"--load-extension="+dist],
});
try {
  context.setDefaultTimeout(5500);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  assert.equal(new URL(worker.url()).hostname,"gmbadgakhnogfmibagglomgpeenhdhkf");
  await context.setOffline(true);
  await worker.evaluate(() => {
    chrome.downloads.download = async options => {
      globalThis.downloads = [...(globalThis.downloads || []),options];
      return 1;
    };
    globalThis.fetch = async (url, init) => {
      globalThis.apiCalls = (globalThis.apiCalls || 0)+1;
      const target = new URL(url);
      if (target.origin !== "https://metalibrarydb.vercel.app" || init.credentials !== "omit" ||
          init.redirect !== "error" || init.headers["X-Extension-Id"] !== chrome.runtime.id) throw Error("request policy");
      if (target.pathname.endsWith("/auth")) {
        if (JSON.parse(init.body).password === "staff") return new Response(null,{status:403});
        return Response.json({token:"test-token",expiresAt:new Date(Date.now()+(globalThis.shortSession ? 1500 : 60000)).toISOString()});
      }
      if (init.headers.Authorization !== "Bearer test-token" || globalThis.rejectToken)
        return new Response(null,{status:401});
      if (globalThis.disconnected) return new Response(null,{status:503});
      if (target.pathname.endsWith("/workspaces"))
        return Response.json({items:["A","B"].map((name,i) => ({name,id:i+"0000000-0000-4000-8000-000000000000"}))});
      const scanId = "11111111-0000-4000-8000-000000000001";
      const summary = {scanId,startedAt:new Date().toISOString(),status:"running"};
      if (target.pathname.endsWith("/scan")) {
        if (!init.headers["Idempotency-Key"] || JSON.parse(init.body).country !== "TN") throw Error("bad launch");
        globalThis.launches = (globalThis.launches || 0)+1;
        return Response.json(summary);
      }
      if (target.pathname.endsWith("/cancel")) return Response.json({...summary,status:"cancelled"});
      if (target.pathname.endsWith("/products")) return Response.json({checkedUrls:1,items:[
        {id:"product-fixture",title:"Saved product fixture",url:"https://shop.example/product",price:"25",currency:"TND"}]});
      if (target.pathname.endsWith(scanId) && !globalThis.previewShown) {
        globalThis.previewShown = true;
        return Response.json({...summary,captureLimit:100,preview:[
          {adArchiveId:"123",captionPrefix:"First ad arrived",mediaType:"video"}]});
      }
      if (target.pathname.endsWith(scanId)) return Response.json({...summary,status:"succeeded",
        result:{totalAds:2,coverage:"full",capturedAt:new Date().toISOString()}});
      if (target.pathname.endsWith("/ads")) return Response.json({items:[
        {adArchiveId:"123",daysRunning:4,copiesCount:2,captionPrefix:"Winner fixture",mediaType:"video",
          destinationKind:"website",landingPath:"shop.example/product",landingDomain:"shop.example",assets:[{kind:"video",index:0}]},
        {adArchiveId:"124",daysRunning:11,copiesCount:1,captionPrefix:"Scaling fixture",mediaType:"image",destinationKind:"messenger"},
      ],nextCursor:null});
      if (target.pathname.endsWith("/media") &&
          target.searchParams.get("adArchiveId") === "123" && target.searchParams.get("asset") === "0")
        return Response.json({url:"https://video.xx.fbcdn.net/ad.mp4",filename:"123-1.mp4"});
      if (!target.pathname.endsWith("/page-status")) throw Error("unexpected request");
      if (target.searchParams.get("workspaceId").startsWith("1")) return Response.json({page:null});
      if (target.searchParams.get("pageId") === "777") await new Promise(resolve=>setTimeout(resolve,800));
      return Response.json({page:{displayName:"Example brand",currentResults:0,status:"success"},
        cachedScan:globalThis.launches===2 ? {scanId,totalAds:2,capturedAt:new Date().toISOString()} : null});
    };
  });
  const panel = await context.newPage();
  await panel.addInitScript(() => {
    chrome.tabs.query = async () => [{id:globalThis.fixtureTabId,url:globalThis.activeURL}];
    chrome.tabs.onActivated.addListener = handler => { globalThis.activate = handler; };
  });
  await panel.goto(new URL("panel.html",worker.url()).href);
  const button = name => panel.getByRole("button",{name,exact:true});
  const wait = text => panel.getByText(text,{exact:true}).waitFor();
  const login = async password => {
    await panel.getByLabel("App password").fill(password);
    await button("Unlock").click();
  };
  const activate = url => panel.evaluate(value => {globalThis.activeURL=value;globalThis.activate();},url);
  const library = "https://www.facebook.com/ads/library/?country=TN&view_all_page_id=";
  await context.route("https://www.facebook.com/ads/library/**",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:
    '<article><div><span>ID dans la bibliothèque : 123</span><button>Voir les détails de la publicité</button></div></article>'+
    '<article><div><span>Library ID: 124</span><button>See ad details</button></div></article>'}));
  const meta = await context.newPage();
  await meta.goto(library+"12345");
  const tabId = await worker.evaluate(async ()=>
    (await chrome.tabs.query({url:"https://www.facebook.com/ads/library/*"}))[0].id);
  await panel.evaluate(id=>{globalThis.fixtureTabId=id;},tabId);
  await panel.bringToFront();
  await login("staff");
  await wait("An admin password is required.");
  assert.equal(await panel.getByLabel("App password").inputValue(),"");
  await login("admin-test-only");
  await wait("Find an advertiser");
  assert.ok(!JSON.stringify(await worker.evaluate(()=>chrome.storage.local.get())).includes("admin-test-only"));
  await activate(library+"");
  await wait("Choose an advertiser");
  await activate(library+"12345");
  await wait("Example brand");
  const output = new URL("../.test-output/",import.meta.url);
  await mkdir(output,{recursive:true});
  await panel.setViewportSize({width:340,height:645});
  await panel.screenshot({path:fileURLToPath(new URL("connected.png",output))});
  await button("Find ads").click();
  await button("Cancel scan for this workspace").click();
  await wait("Scan cancelled.");
  await button("Find ads").click();
  await wait("First ad arrived");
  assert.equal(await panel.getByRole("progressbar").getAttribute("value"),"1");
  await wait("Winner fixture");
  assert.equal(await panel.getByRole("progressbar").count(),0);
  const tab = name => panel.getByRole("tab",{name,exact:true});
  assert.equal(await tab("Ads").getAttribute("aria-selected"),"true");
  assert.equal(await panel.locator(".creative-thumb").count(),2);
  const captionFits = await panel.locator(".research-caption").first().evaluate(node=>{
    const caption = node.textContent;
    node.textContent = "This is a long caption. ".repeat(40);
    const styles = getComputedStyle(node);
    const height = node.getBoundingClientRect().height;
    const clamped = height <= 2 * parseFloat(styles.lineHeight)+1 && node.scrollHeight > height;
    node.textContent = caption;
    return clamped;
  });
  assert.equal(captionFits,true);
  await tab("Download").click();
  assert.equal(await panel.locator("article").count(),1);
  const badges = meta.locator(".mbr-library-badge");
  await badges.nth(1).waitFor();
  assert.deepEqual(await badges.locator("strong").allTextContents(),["Winner · 4 days","Scaling · 11 days"]);
  await badges.first().getByRole("button",{name:"Download"}).click();
  await badges.first().getByText("Download started").waitFor();
  assert.equal((await worker.evaluate(()=>globalThis.downloads))[0].filename,"Meta Brand Result/123-1.mp4");
  await meta.locator("article span", {hasText:"Library ID: 124"}).evaluate(node=>{node.textContent="Library ID: 999";});
  await badges.nth(1).waitFor({state:"detached"});
  await panel.bringToFront();
  await tab("Settings").click();
  await panel.getByLabel("Library card badges").uncheck();
  await badges.first().waitFor({state:"detached"});
  await panel.getByLabel("Library card badges").check();
  await badges.first().waitFor();
  const readsBeforeScroll = await worker.evaluate(()=>globalThis.apiCalls);
  await meta.evaluate(()=>{
    const fragment = document.createDocumentFragment();
    for(let index=0; index<500; index++){
      const card = document.createElement("article");
      const label = document.createElement("span");
      label.textContent = "Library ID: "+(index===499 ? 124 : index+1000);
      card.append(label);
      fragment.append(card);
    }
    document.body.append(fragment);
  });
  await badges.nth(1).waitFor();
  assert.equal(await badges.count(),2);
  assert.equal(await worker.evaluate(()=>globalThis.apiCalls),readsBeforeScroll);
  await tab("Summary").click();
  await button("Find existing products").click();
  await wait("Saved product fixture");
  assert.ok((await panel.getByRole("link",{name:/Saved product fixture/}).getAttribute("href")).includes("/spy?productId="));
  await panel.locator(".metrics .Winners").click();
  assert.equal(await tab("Ads").getAttribute("aria-selected"),"true");
  assert.equal(await panel.locator("article").count(),1);
  await panel.getByText("Filter ads · Active",{exact:true}).click();
  await panel.getByRole("combobox",{name:/Destination/}).selectOption("messenger");
  await wait("No ads match this filter.");
  await button("Reset filters").click();
  assert.equal(await panel.locator("article").count(),2);
  await button("Check again").click();
  await panel.getByRole("button",{name:/Load cached scan/}).click();
  await wait("Scaling fixture");
  assert.equal(await worker.evaluate(()=>globalThis.launches),2);
  await panel.screenshot({path:fileURLToPath(new URL("scan-results.png",output)),fullPage:true});
  await activate(library+"777");
  await panel.waitForTimeout(350);
  await panel.getByLabel("Workspace").selectOption({label:"B"});
  await wait("Not in database for this workspace.");
  await panel.waitForTimeout(900);
  assert.equal(await panel.getByText("Example brand").count(),0);
  await worker.evaluate(()=>{globalThis.disconnected=true;});
  await button("Refresh workspaces").click();
  await wait("Connection interrupted");
  await worker.evaluate(()=>{globalThis.disconnected=false;});
  await button("Retry connection").click();
  await wait("Not in database for this workspace.");
  await button("Lock").click();
  await wait("Unlock your workspace");
  await panel.reload();
  await wait("Unlock your workspace");
  await panel.screenshot({path:fileURLToPath(new URL("unlock.png",output))});
  await login("admin-test-only");
  await wait("Find an advertiser");
  await worker.evaluate(()=>{globalThis.rejectToken=true;});
  await activate(library+"12345");
  await wait("Unlock your workspace");
  assert.equal(await worker.evaluate(async()=>!!(await chrome.storage.local.get()).session),false);
  await worker.evaluate(()=>{globalThis.rejectToken=false; globalThis.shortSession=true;});
  await login("admin-test-only");
  await wait("Not in database for this workspace.");
  await wait("Unlock your workspace");
  console.log("Connected panel passed offline with mock API and tab events.");
} finally { await context.close(); }

