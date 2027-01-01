// Exercise the actual handler with an isolated completed scan and fixture credentials.
require("tsx/cjs");
const assert = require("node:assert/strict");

module.exports = async function exportRouteFixture(appOrigin, scanId, workspaceId) {
  Object.assign(process.env, {
    DATABASE_URL:"postgres://localhost:1/mock", UPSTASH_REDIS_REST_URL:"https://example.invalid",
    UPSTASH_REDIS_REST_TOKEN:"test", AUTH_SECRET:"test-only",
  });
  const {extensionExportRateLimiter} = require("../../lib/ratelimit");
  extensionExportRateLimiter.limit = async()=>({success:true,limit:120,remaining:119,reset:Date.now()+1000});
  const key = "ext:v1:job:"+scanId;
  const redis = {
    get:async id=>id === key ? {scanId,workspaceId,status:"succeeded",result:{totalAds:2}} : null,
    hmget:async (id,...ads)=>{
      assert.ok(ads.includes("123"));
      if (id === key+":text") return {123:{caption:"Full caption 123"},124:{caption:"Full caption 124"}};
      assert.equal(id,key+":media");
      return {123:[
        {kind:"video",url:"https://video.xx.fbcdn.net/ad.mp4",extension:"mp4"},
        {kind:"image",url:"https://video.xx.fbcdn.net/ad.png",extension:"png"},
      ]};
    },
  };
  const path = require.resolve("../../lib/redis");
  require(path);
  require.cache[path].exports = {getRedis:()=>redis,redis};
  const {extensionId} = require("../../lib/extension-access");
  const {createSessionToken} = require("../../lib/auth");
  const {GET} = require("../../app/api/extension/scan/[[...parts]]/route");
  const headers = {"x-extension-id":extensionId,authorization:"Bearer "+await createSessionToken(300,"admin","extension")};
  const url = new URL(`/api/extension/scan/${scanId}/export?workspaceId=${workspaceId}&adId=123`,appOrigin);
  const media = await GET(new Request(url,{headers}));
  assert.equal(media.status,200);
  url.searchParams.append("adId","124");
  url.searchParams.set("text","true");
  const text = await GET(new Request(url,{headers}));
  assert.equal(text.status,200);
  return {media:await media.json(),text:await text.json()};
};
