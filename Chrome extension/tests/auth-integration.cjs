// Exercise Chromium's real request headers and the app handlers together.
// Network is disabled. The database and the Meta advertiser page are fixtures.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");
Object.assign(process.env, {
  DATABASE_URL: "postgres://localhost:1/mock", UPSTASH_REDIS_REST_URL: "",
  UPSTASH_REDIS_REST_TOKEN: "", AUTH_SECRET: "extension-test-secret",
  STAFF_PASSWORD: "test-staff", APP_PASSWORD: "test-admin",
});
const { db } = require("../../db");
const { workspaces, appSettings, trackedPages } = require("../../db/schema");
const { middleware } = require("../../middleware");
const { NextRequest } = require("next/server");
const handlers = require("../../app/api/extension/[operation]/route");
const { extensionId } = require("../../lib/extension-access");
const workspaceId = "00000000-0000-4000-8000-000000000001";
const pageId = "123456789";
const advertiserUrl = "https://www.facebook.com/ads/library/?country=TN&view_all_page_id="+pageId;
let savedPage;
db.select = fields => ({
  from(table) {
    if (table === appSettings) return {where: () => ({limit: () => []})};
    assert.equal(table, workspaces);
    if (fields.name) return {orderBy: () => [{id:workspaceId,name:"Sandbox"}]};
    return {leftJoin:()=>({where:()=>({orderBy:()=>({limit:()=>[savedPage ?? {id:null}]})})})};
  },
});
db.transaction = async fn=>fn({
  execute:async()=>{},
  select:()=>({from:table=>({where:()=>({limit:()=>table === workspaces ? [{id:workspaceId}] : []})})}),
  insert:table=>{
    assert.equal(table,trackedPages);
    return {values:values=>({onConflictDoNothing:()=>({returning:async()=>{
      assert.equal(values.pageId,pageId);
      assert.equal(values.workspaceId,workspaceId);
      assert.equal(values.displayName,"Fixture advertiser");
      assert.equal(values.autoCreativeScan,false);
      savedPage = {id:"00000000-0000-4000-8000-000000000002",displayName:values.displayName,status:values.status,
        lastCreativeScan:null,currentResults:null};
      return [savedPage];
    }})})};
  },
});

async function run() {
  const dist = path.resolve(__dirname,"../dist-connected");
  const browser = await chromium.launchPersistentContext("", {
    channel:"chromium", headless:true, offline:true,
    args:["--disable-extensions-except="+dist,"--load-extension="+dist],
  });
  try {
    browser.setDefaultTimeout(5000);
    const requests = [];
    await browser.route("**/*",async route => {
      const req = route.request();
      if (req.url().startsWith("chrome-extension://")) return route.continue();
      if (req.url() === advertiserUrl) return route.fulfill({contentType:"text/html",body:
        '<main><a href="/'+pageId+'/">Fixture advertiser</a></main>'});
      if (!req.url().startsWith("https://metalibrarydb.vercel.app/api/extension/")) return route.abort();
      const incoming = new NextRequest(req.url(),{
        method:req.method(), headers:await req.allHeaders(), body:req.postData() ?? undefined,
      });
      const check = await middleware(incoming);
      const response = check.headers.get("x-middleware-next") ? await handlers[req.method()](incoming) : check;
      requests.push([req.method(), incoming.nextUrl.pathname, response.status]);
      await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
    });
    const meta = await browser.newPage();
    await meta.goto(advertiserUrl);
    const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker");
    const tabId = await worker.evaluate(async ()=>(await chrome.tabs.query({url:"https://www.facebook.com/ads/library/*"}))[0].id);
    const panel = await browser.newPage();
    await panel.goto("chrome-extension://"+extensionId+"/panel.html");
    await panel.evaluate(({url,id})=>{chrome.tabs.query=async()=>[{id,url}];},{url:advertiserUrl,id:tabId});
    await panel.getByLabel("App password").fill("test-admin");
    await panel.getByRole("button",{name:"Unlock",exact:true}).click();
    const workspace = panel.getByRole("combobox",{name:/^Workspace/});
    await workspace.waitFor();
    await panel.getByRole("heading",{name:"Fixture advertiser",exact:true}).waitFor();
    await panel.getByRole("button",{name:"Save page",exact:true}).click();
    await panel.getByRole("link",{name:"Open in dashboard"}).waitFor();
    assert.deepEqual(requests.filter(item=>item[0]!=="OPTIONS"),[
      ["POST","/api/extension/auth",200],["GET","/api/extension/workspaces",200],
      ["GET","/api/extension/page-status",200],["POST","/api/extension/save-page",201],
    ]);
    assert.equal(await workspace.innerText(),"Sandbox");
    console.log("Chromium sign-in and page save through middleware and API handlers passed offline.");
  } finally { await browser.close(); }
}
run().catch(err=>{console.error(err);process.exitCode=1;});

