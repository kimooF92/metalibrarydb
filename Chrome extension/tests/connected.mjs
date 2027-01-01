import assert from "node:assert/strict";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { mkdir, readFile } from "node:fs/promises";
import { read as readArchive, find as findArchiveEntry } from "cfb";
import exportRouteFixture from "./export-route-fixture.cjs";
const pilotOrigin = process.env.EXTENSION_PILOT_ORIGIN;
const appOrigin = pilotOrigin || "https://metalibrarydb.vercel.app";
const sessionKey = pilotOrigin ? "session:"+appOrigin : "session";
const scanId = "11111111-0000-4000-8000-000000000001";
const workspaceId = "00000000-0000-4000-8000-000000000000";
const exportPayloads = await exportRouteFixture(appOrigin,scanId,workspaceId);
const dist = fileURLToPath(new URL(pilotOrigin ? "../dist-pilot" : "../dist-connected", import.meta.url));
const context = await chromium.launchPersistentContext("", {
  channel:"chromium", headless:true, args:["--disable-extensions-except="+dist,"--load-extension="+dist],
});
try {
  context.setDefaultTimeout(5500);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  assert.equal(new URL(worker.url()).hostname,"gmbadgakhnogfmibagglomgpeenhdhkf");
  await context.setOffline(true);
  await worker.evaluate(({appOrigin,scanId,workspaceId,exportPayloads}) => {
    chrome.downloads.download = async options => {
      globalThis.downloads = [...(globalThis.downloads || []),options];
      return 1;
    };
    globalThis.fetch = async (url, init) => {
      globalThis.apiCalls = (globalThis.apiCalls || 0)+1;
      const target = new URL(url);
      if (target.origin !== appOrigin || init.credentials !== "omit" ||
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
      if (target.pathname.endsWith("/save-page")) {
        const payload = JSON.parse(init.body);
        if (init.method !== "POST" || payload.workspaceId !== workspaceId ||
            payload.pageId !== "12345" || payload.country !== "TN" || payload.displayName !== "Example brand")
          throw Error("unexpected saved page");
        globalThis.saveAttempts = (globalThis.saveAttempts ?? 0)+1;
        if (globalThis.saveAttempts === 1) return Response.json({error:"save_unavailable"},{status:503});
        globalThis.registeredPage = {id:"00000000-0000-4000-8000-000000000001",displayName:payload.displayName,
          status:"pending",currentResults:null,lastCreativeScan:null};
        return Response.json({page:globalThis.registeredPage,created:true},{status:201});
      }
      const summary = {scanId,startedAt:new Date().toISOString(),status:"running"};
      if (target.pathname.endsWith("/scan")) {
        if (!init.headers["Idempotency-Key"] || JSON.parse(init.body).country !== "TN") throw Error("bad launch");
        globalThis.launches = (globalThis.launches || 0)+1;
        return Response.json(summary);
      }
      if (target.pathname.endsWith("/cancel")) return Response.json({...summary,status:"cancelled"});
      if (target.pathname.endsWith("/enroll")) {
        if (init.method !== "POST" || init.headers["Idempotency-Key"] !== scanId ||
            target.searchParams.get("daily") !== "false") throw Error("unsafe enrollment request");
        return Response.json({trackedPageId:"00000000-0000-4000-8000-000000000001",importedAds:2});
      }
      if (target.pathname.endsWith("/products")) return Response.json({checkedUrls:1,items:[
        {id:"product-fixture",title:"Saved product fixture",url:"https://shop.example/product",price:"25",currency:"TND"}]});
      if (target.pathname.endsWith("/export")) {
        if (globalThis.legacyExport) return Response.json({error:"not_found"},{status:404});
        const text = target.searchParams.get("text") === "true";
        if (target.pathname !== `/api/extension/scan/${scanId}/export` ||
            target.searchParams.get("workspaceId") !== workspaceId ||
            target.searchParams.getAll("adId").join(",") !== (text ? "123,124" : "123"))
          throw Error("unexpected export request");
        return Response.json(text ? exportPayloads.text : exportPayloads.media);
      }
      if (target.pathname.endsWith(scanId) && !globalThis.previewShown) {
        globalThis.previewShown = true;
        return Response.json({...summary,captureLimit:100,preview:[
          {adArchiveId:"123",captionPrefix:"First ad arrived",mediaType:"video"}]});
      }
      if (target.pathname.endsWith(scanId)) return Response.json({...summary,status:"succeeded",
        result:{totalAds:2,coverage:"full",capturedAt:new Date().toISOString()}});
      if (target.pathname.endsWith("/ads")) return Response.json({items:[
        {adArchiveId:"123",daysRunning:4,copiesCount:2,captionPrefix:"Winner fixture",mediaType:"video",
          pageName:"Example brand",thumbnailUrl:"https://video.xx.fbcdn.net/preview.png",
          destinationKind:"website",landingPath:"shop.example/product",landingDomain:"shop.example",
          assets:[{kind:"video",index:0},{kind:"image",index:1}]},
        {adArchiveId:"124",daysRunning:11,copiesCount:1,captionPrefix:"Scaling fixture",mediaType:"image",destinationKind:"messenger"},
      ],nextCursor:null});
      if (target.pathname.endsWith("/media") &&
          target.searchParams.get("adArchiveId") === "123" && target.searchParams.get("asset") === "0")
        return Response.json({url:"https://video.xx.fbcdn.net/ad.mp4",filename:"123-1.mp4"});
      if (!target.pathname.endsWith("/page-status")) throw Error("unexpected request");
      if (target.searchParams.get("workspaceId").startsWith("1")) return Response.json({page:null});
      if (target.searchParams.get("pageId") === "777") await new Promise(resolve=>setTimeout(resolve,800));
      return Response.json({page:globalThis.registeredPage ?? null,
        cachedScan:globalThis.launches===2 ? {scanId,totalAds:2,capturedAt:new Date().toISOString()} : null});
    };
  },{appOrigin,scanId,workspaceId,exportPayloads});
  const panel = await context.newPage();
  await panel.addInitScript(() => {
    chrome.tabs.query = async () => [{id:globalThis.fixtureTabId,url:globalThis.activeURL}];
    chrome.tabs.onActivated.addListener = handler => { globalThis.activate = handler; };
    const startDownload = chrome.downloads.download.bind(chrome.downloads);
    const searchDownloads = chrome.downloads.search.bind(chrome.downloads);
    chrome.downloads.download = async options => {
      globalThis.panelDownloads = [...(globalThis.panelDownloads ?? []),options];
      if (options.filename.endsWith(".zip")) {
        globalThis.zipDownloadId = await startDownload(options);
        return globalThis.zipDownloadId;
      }
      return globalThis.panelDownloads.length + 100;
    };
    chrome.downloads.search = async ({id}) => id === globalThis.zipDownloadId
      ? searchDownloads({id}) : [{state:id === 101 ? "interrupted" : "complete"}];
    const fetchOriginal = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (url,options)=>{
      if (url === "https://video.xx.fbcdn.net/ad.mp4")
        return Promise.resolve(new Response(Uint8Array.of(1,2,3),{headers:{"Content-Type":"video/mp4"}}));
      if (url === "https://video.xx.fbcdn.net/ad.png")
        return Promise.resolve(new Response(Uint8Array.of(4,5),{headers:{"Content-Type":"image/png"}}));
      return fetchOriginal(url,options);
    };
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
  await context.route("https://video.xx.fbcdn.net/preview.png",route=>route.fulfill({
    contentType:"image/png",path:fileURLToPath(new URL("../../public/favicon.png",import.meta.url)),
  }));
  await context.route("https://www.facebook.com/ads/library/**",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:
    '<main><h1>Ad Library</h1><a href="/12345/">Example brand</a></main>'+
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
  assert.ok(await worker.evaluate(async key=>!!(await chrome.storage.local.get(key))[key],sessionKey));
  assert.ok(!JSON.stringify(await worker.evaluate(()=>chrome.storage.local.get())).includes("admin-test-only"));
  await activate(library+"");
  await wait("Choose an advertiser");
  await activate(library+"12345");
  await wait("Example brand");
  const output = new URL("../.test-output/",import.meta.url);
  await mkdir(output,{recursive:true});
  await panel.setViewportSize({width:340,height:645});
  await panel.screenshot({path:fileURLToPath(new URL("connected.png",output))});
  const record = panel.locator(".record");
  await record.getByRole("button",{name:"Save page",exact:true}).click();
  await record.getByText("Could not save the page. Try again.",{exact:true}).waitFor();
  await record.getByRole("button",{name:"Save page",exact:true}).click();
  await record.getByRole("link",{name:"Open in dashboard"}).waitFor();
  await wait("● In database");
  assert.equal(await worker.evaluate(()=>globalThis.launches ?? 0),0);
  await button("Find ads").click();
  await button("Cancel scan for this workspace").click();
  await wait("Scan cancelled.");
  await button("Find ads").click();
  await wait("First ad arrived");
  assert.equal(await panel.getByRole("progressbar").getAttribute("value"),"1");
  await wait("Winner fixture");
  assert.equal(await panel.getByRole("progressbar").count(),0);
  assert.equal(await panel.getByLabel("Enable daily cloud scans").isChecked(),false);
  await button("Import captured ads").click();
  await wait("2 captured ads imported.");
  const tab = name => panel.getByRole("tab",{name,exact:true});
  assert.equal(await tab("Ads").getAttribute("aria-selected"),"true");
  assert.equal(await panel.locator(".creative-thumb").count(),2);
  const landingLink = panel.getByRole("link",{name:"Open landing page",exact:true});
  assert.equal(await landingLink.count(),1);
  assert.equal(await landingLink.getAttribute("href"),"https://shop.example/product");
  assert.equal(await landingLink.getAttribute("target"),"_blank");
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
  await wait("2 ads · 2 files");
  await button("Download 2 files").click();
  await wait("1 completed, 1 failed, 0 skipped.");
  await button("Retry failed files").click();
  await wait("1 completed, 0 failed, 0 skipped.");
  await button("Export Excel (.xlsx)").click();
  await wait("Exported 2 ads.");
  await panel.getByLabel("Save as").selectOption("zip");
  await worker.evaluate(()=>{globalThis.legacyExport = true;});
  await button("Download 2 files").click();
  await wait("Bulk export is unavailable for this scan. Try individual downloads from the Ads tab.");
  assert.equal(await panel.evaluate(()=>globalThis.panelDownloads.length),4);
  await worker.evaluate(()=>{globalThis.legacyExport = false;});
  await button("Download 2 files").click();
  await wait("2 completed, 0 failed, 0 skipped.");
  const zipPath = await panel.evaluate(async ()=>{
    const [item] = await chrome.downloads.search({id:globalThis.zipDownloadId});
    return item.filename;
  });
  const archive = readArchive(await readFile(zipPath),{type:"buffer"});
  assert.deepEqual([...findArchiveEntry(archive,"123-1.mp4").content],[1,2,3]);
  assert.deepEqual([...findArchiveEntry(archive,"123-2.png").content],[4,5]);
  const badges = meta.locator(".mbr-library-badge");
  await badges.nth(1).waitFor();
  assert.deepEqual(await badges.locator("strong").allTextContents(),["Winner · 4 days","Scaling · 11 days"]);
  await badges.first().getByRole("button",{name:"Save ad",exact:true}).click();
  await badges.first().getByRole("button",{name:"Remove saved ad",exact:true}).waitFor();
  await tab("Ads").click();
  await button("Remove saved ad").waitFor();
  await worker.evaluate(async workspace=>{
    const key = "saved:v1:"+workspace;
    const [first] = (await chrome.storage.local.get(key))[key];
    if (!first.ad.thumbnailUrl) throw Error("Saving discarded the thumbnail");
    const legacyAd = {...first.ad};
    delete legacyAd.thumbnailUrl;
    await chrome.storage.local.set({[key]:[{...first,ad:legacyAd},{
      scanId:"11111111-0000-4000-8000-000000000002",capturedAt:first.capturedAt,
      ad:{adArchiveId:"125",captionPrefix:"Previous advertiser fixture",pageName:"Another brand",
        mediaType:"image",daysRunning:12,copiesCount:1},
    }]});
  },workspaceId);
  await tab("Download").click();
  await panel.evaluate(()=>{
    window.scrollTo(0,document.documentElement.scrollHeight);
  });
  const savedNav = button("Saved ads");
  await savedNav.evaluate(node=>node.addEventListener("click",()=>{globalThis.researchScroll = window.scrollY;},{once:true}));
  await savedNav.click();
  await wait("2 ads across 2 advertisers");
  await panel.getByRole("heading",{name:"Example brand",exact:true}).waitFor();
  await panel.getByRole("heading",{name:"Another brand",exact:true}).waitFor();
  await wait("Previous advertiser fixture");
  const advertiserFilter = panel.getByRole("combobox",{name:"Advertiser",exact:true});
  await advertiserFilter.selectOption({label:"Another brand"});
  await panel.getByRole("heading",{name:"Example brand",exact:true}).waitFor({state:"hidden"});
  await advertiserFilter.selectOption({label:"All advertisers"});
  await panel.getByRole("heading",{name:"Example brand",exact:true}).waitFor();
  const savedPreview = panel.locator(".saved-group img");
  await savedPreview.waitFor();
  await panel.waitForFunction(()=>document.querySelector(".saved-group img")?.naturalWidth > 0);
  for (const width of [320,340,420]) {
    await panel.setViewportSize({width,height:645});
    assert.ok(await panel.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
    await panel.screenshot({path:fileURLToPath(new URL("saved-ads-"+width+".png",output)),fullPage:true});
  }
  await panel.setViewportSize({width:340,height:645});
  await button("Ad research").click();
  assert.equal(await tab("Download").getAttribute("aria-selected"),"true");
  await panel.waitForFunction(()=>globalThis.researchScroll > 0 && window.scrollY === globalThis.researchScroll);
  await tab("Ads").click();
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
  const storeUrl = "https://shop.example/product";
  const summaryLandingLink = panel.getByRole("link",{name:"Open landing page: shop.example/product",exact:true});
  assert.equal(await summaryLandingLink.getAttribute("href"),storeUrl);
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
  await tab("Summary").click();
  await context.route(storeUrl,route=>route.fulfill({body:"Store fixture"}));
  const [storeTab] = await Promise.all([context.waitForEvent("page"),summaryLandingLink.click()]);
  await storeTab.waitForURL(storeUrl);
  assert.equal(await storeTab.locator("body").textContent(),"Store fixture");
  await storeTab.close();
  await panel.bringToFront();
  await activate(library+"777");
  await panel.waitForTimeout(350);
  await panel.getByRole("combobox",{name:/^Workspace/}).selectOption({label:"B"});
  await wait("Not in database for this workspace.");
  await button("Saved ads").click();
  await wait("Save an ad from your scan results or from the Meta Ad Library to find it here.");
  await button("Ad research").click();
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
  assert.equal(await worker.evaluate(async key=>!!(await chrome.storage.local.get(key))[key],sessionKey),false);
  await worker.evaluate(()=>{globalThis.rejectToken=false; globalThis.shortSession=true;});
  await login("admin-test-only");
  await wait("Not in database for this workspace.");
  await wait("Unlock your workspace");
  console.log("Connected panel passed offline with mock API and tab events.");
} finally { await context.close(); }

