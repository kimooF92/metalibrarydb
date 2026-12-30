// Run in an isolated process via node --require tsx/cjs. Never use live services.
const assert = require("node:assert/strict");
Object.assign(process.env, {
  DATABASE_URL: "postgres://localhost:1/mock", UPSTASH_REDIS_REST_URL: "",
  UPSTASH_REDIS_REST_TOKEN: "", AUTH_SECRET: "mock-signing-key-only-for-tests",
  APP_PASSWORD: "test-admin", STAFF_PASSWORD: "test-staff",
});
const { db } = require("../../db");
const { hashPassword } = require("../../lib/crypto-password");
const { extensionId } = require("../../lib/extension-access");
const { createSessionToken, verifySessionToken } = require("../../lib/auth");
const { GET, POST, OPTIONS } = require("../../app/api/extension/[operation]/route");
const { middleware } = require("../../middleware");
const { NextRequest } = require("next/server");

let rows = [];
db.select = projection => {
  assert.ok(projection && Object.keys(projection).length <= 6);
  const chain = { from: () => chain, where: () => chain, leftJoin: () => chain,
    orderBy: () => Object.assign([...rows], {limit: () => rows}), limit: () => rows };
  return chain;
};
const origin = "chrome-extension://" + extensionId;
const base = "https://example.test/api/extension/";
const headers = {origin, "x-extension-id": extensionId};
const login = password => POST(new Request(base+"auth", {
  method:"POST", headers:{...headers,"content-type":"application/json"}, body:JSON.stringify({password})
}));
const read = (token, path = "workspaces", extra = {}) => new NextRequest(base + path, {
  headers: {...headers, authorization:"Bearer " + token, ...extra}
});
async function run() {
  assert.equal((await OPTIONS(new Request(base+"auth", {method:"OPTIONS",headers:{origin,"access-control-request-method":"POST"}}))).status,204);
  assert.equal((await login("test-staff")).status,403);
  assert.equal((await login("wrong")).status,401);
  const ok = await login("test-admin");
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get("set-cookie"),null);
  const {token} = await ok.json();
  assert.equal(await verifySessionToken(token),null);
  assert.equal((await GET(read(await createSessionToken(60)))).status,401);
  assert.equal((await GET(read(await createSessionToken(60,"staff","extension")))).status,403);
  assert.equal((await GET(read(await createSessionToken(-60,"admin","extension")))).status,401);
  assert.equal((await GET(read("test-admin"))).status,401);
  assert.equal((await GET(read(token,"workspaces",{origin:"https://example.test"}))).status,403);
  assert.equal((await middleware(read("invalid"))).status,401);
  assert.equal((await middleware(read(token))).status,200);
  rows = [hashPassword("override")];
  assert.equal((await login("test-admin")).status,401);
  assert.equal((await login("override")).status,200);
  const workspaceId = "10000000-0000-4000-8000-000000000000";
  rows = [{id:workspaceId,name:"A"}];
  assert.deepEqual((await (await GET(read(token))).json()).items,rows);
  const pageId = "123456789012345678";
  const page = "page-status?" + new URLSearchParams({pageId, workspaceId, country:"TN",
    url:"https://www.facebook.com/ads/library/?country=TN&view_all_page_id="+pageId});
  assert.equal((await GET(read(token,page.replace(pageId,"1")))).status,400);
  rows = [];
  assert.equal((await GET(read(token,page))).status,403);
  rows = [{id:null}];
  assert.equal((await (await GET(read(token,page))).json()).tracked,false);
  rows = [{id:"record",displayName:"A"}];
  const result = await (await GET(read(token,page))).json();
  assert.equal(result.page.dashboardPath, "/spy/brand/" + pageId);
  assert.equal(result.page.workspaceId,workspaceId);
  for (let i=0;i<4;i++) assert.equal((await login("wrong")).status,401);
  assert.equal((await login("wrong")).status,429);
  console.log("Extension API checks passed with mock projections and no database or provider calls.");
}
run().catch(error => {console.error(error); process.exitCode = 1;});

