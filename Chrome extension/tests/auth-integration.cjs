// Exercise Chromium's real request headers and the app handlers together.
// Network is disabled. Only the database result and login settings are fixtures.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");
Object.assign(process.env, {
  DATABASE_URL: "postgres://localhost:1/mock", UPSTASH_REDIS_REST_URL: "",
  UPSTASH_REDIS_REST_TOKEN: "", AUTH_SECRET: "extension-test-secret",
  STAFF_PASSWORD: "test-staff", APP_PASSWORD: "test-admin",
});
const { db } = require("../../db");
const { workspaces, appSettings } = require("../../db/schema");
const { middleware } = require("../../middleware");
const { NextRequest } = require("next/server");
const handlers = require("../../app/api/extension/[operation]/route");
const { extensionId } = require("../../lib/extension-access");
db.select = () => ({
  from(table) {
    if (table === appSettings) return {where: () => ({limit: () => []})};
    assert.equal(table, workspaces);
    return {orderBy: () => [{id:"00000000-0000-4000-8000-000000000001",name:"Sandbox"}]};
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
      if (!req.url().startsWith("https://metalibrarydb.vercel.app/api/extension/")) return route.abort();
      const incoming = new NextRequest(req.url(),{
        method:req.method(), headers:await req.allHeaders(), body:req.postData() ?? undefined,
      });
      const check = await middleware(incoming);
      const response = check.headers.get("x-middleware-next") ? await handlers[req.method()](incoming) : check;
      requests.push([req.method(), incoming.nextUrl.pathname, response.status]);
      await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
    });
    const panel = await browser.newPage();
    await panel.goto("chrome-extension://"+extensionId+"/panel.html");
    await panel.getByLabel("App password").fill("test-admin");
    await panel.getByRole("button",{name:"Unlock",exact:true}).click();
    await panel.getByLabel("Workspace").waitFor();
    assert.deepEqual(requests.filter(item=>item[0]!=="OPTIONS"),[
      ["POST","/api/extension/auth",200],["GET","/api/extension/workspaces",200],
    ]);
    assert.equal(await panel.getByLabel("Workspace").innerText(),"Sandbox");
    console.log("Chromium sign-in through middleware and API handlers passed offline.");
  } finally { await browser.close(); }
}
run().catch(err=>{console.error(err);process.exitCode=1;});

