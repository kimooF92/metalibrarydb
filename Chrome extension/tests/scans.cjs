// Offline contract tests. Simulate Redis reservations and Apify without credentials.
const assert = require("node:assert/strict");
Object.assign(process.env, {
  DATABASE_URL:"postgres://localhost:1/mock", UPSTASH_REDIS_REST_URL:"https://example.invalid",
  UPSTASH_REDIS_REST_TOKEN:"test", AUTH_SECRET:"test-only",
  APIFY_API_TOKENS:Array.from({length:6},(_,i)=>"apify_api_fixture"+(i+1)).join(","),
  APIFY_ACTOR_ID:"fixture/scanner",
});
const {db} = require("../../db");
const {scanRateLimiter} = require("../../lib/ratelimit");
const redis = {};
require.cache[require.resolve("../../lib/redis")].exports = { getRedis:()=>redis, redis };
const {extensionId} = require("../../lib/extension-access");
const {createSessionToken} = require("../../lib/auth");
const {GET,POST} = require("../../app/api/extension/scan/[[...parts]]/route");
const webhook = require("../../app/api/webhooks/extension-scan/route");
const {scanPointers} = require("../../lib/extension-scans");
const {workspaces,scrapedProducts} = require("../../db/schema");
const workspaceId = "10000000-0000-4000-8000-000000000000";
const pageId = "1234567890123456";
const country = "TN";
const scope = {workspaceId,pageId,country};
const url = "https://www.facebook.com/ads/library/?view_all_page_id="+pageId+"&country=TN";
db.select = fields => ({from(table) {
  if (table === scrapedProducts) {
    assert.deepEqual(Object.keys(fields),["id","url","title","price","currency"]);
    return {where:()=>({limit:()=>[{id:"product-fixture",url:"https://shop.example/products/same?variant=8",
      title:"Saved product",price:"25",currency:"TND"}]})};
  }
  assert.deepEqual(Object.keys(fields),["id"]);
  assert.equal(table,workspaces);
  return {where:()=>({limit:()=>[{id:workspaceId}]})};
}});
scanRateLimiter.limit = async()=>({success:true,limit:10,remaining:9,reset:Date.now()+1000});
const store = new Map();
redis.get = async k=>structuredClone(store.get(k) ?? null);
redis.mget = async (...keys)=>keys.map(k=>store.get(k) ?? null);
redis.set = async(k,value,opts)=>{
  if(opts.nx && store.has(k)) return null;
  store.set(k,structuredClone(value));return "OK";
};
redis.del = async k=>store.delete(k);
redis.pipeline = ()=>({
  set:(k,v)=>store.set(k,v), hset:(k,v)=>store.set(k,v), expire:()=>{}, exec:async()=>[],
});
redis.hget = async(k,field)=>store.get(k)?.[field] ?? null;
redis.eval = async(script,keys,args)=>{
  const [a,b,c,d] = keys;
  if (d) {
    const [digest,force,newId,raw] = args;
    if (store.has(a)) return store.get(a).digest===digest ? store.get(a).id : "conflict";
    const id = store.get(b) || (force==="0" && store.get(c)?.scanId) || newId;
    if (id===newId) {store.set(b,id);store.set(d,JSON.parse(raw));}
    store.set(a,{digest,id});return id;
  }
  if(store.get(a)!==args[0]) return 0;
  store.set(b,JSON.parse(args[1]));
  if(c){if(args[2]) store.set(c,JSON.parse(args[2]));store.delete(a);}
  return 1;
};
let launches = 0;
const attempts = [];
let hook;
let outcome = "SUCCEEDED";
global.fetch = async (uri,options) => {
  const target = new URL(uri);
  assert.equal(target.origin,"https://api.apify.com");
  if(target.pathname.endsWith("/runs")){
    attempts.push(options.headers.Authorization);
    if (options.headers.Authorization !== "Bearer apify_api_fixture6") return new Response(null,{status:402});
    launches++;
    const input = JSON.parse(options.body);
    assert.equal(input["scrapePageAds.countryCode"],"TN");
    assert.equal(input.count,100);
    hook = JSON.parse(Buffer.from(target.searchParams.get("webhooks"),"base64").toString())[0].requestUrl;
    return Response.json({data:{id:"run1"}});
  }
  assert.equal(options.headers.Authorization,"Bearer apify_api_fixture6");
  if(target.pathname.includes("datasets")){
    if (target.searchParams.has("offset")) {
      assert.equal(target.searchParams.get("limit"),"25");
      const row = {pageId,adArchiveId:"1",caption:"Live fixture"};
      if (target.searchParams.get("offset")==="0") return Response.json([row,row,{...row,pageId:"99999"}]);
      assert.equal(target.searchParams.get("offset"),"3");
      return Response.json([row,{...row,adArchiveId:"2"}]);
    }
    const items = Array.from({length:28},(_,i)=>({pageId,adArchiveId:String(i+1),caption:"x".repeat(500),
      isActive:true,startDate:"2026-01-01",duplicationCount:2}));
    items[0].linkUrl = "https://shop.example/products/same?utm_source=meta&variant=8";
    items[0].videoUrl = "https://video.xx.fbcdn.net/creative.mp4";
    items[0].videos = [{video_preview_image_url:"https://scontent.xx.fbcdn.net/preview.jpg"}];
    items[1].linkUrl = "https://m.me/advertiser";
    items[1].videoUrl = "https://fbcdn.net.example.com/creative.mp4";
    return Response.json([...items,items[0],{pageId:"999999",adArchiveId:"55"}]);
  }
  return Response.json({data:{id:"run1",status:target.pathname.endsWith("/abort")?"ABORTED":outcome,
    defaultDatasetId:"dataset",finishedAt:"2026-01-31T00:00:00Z"}});
};
async function run(){
  const base = "https://example.test/api/extension/scan";
  const headers = {origin:"chrome-extension://"+extensionId, "x-extension-id":extensionId,
    authorization:"Bearer "+await createSessionToken(300,"admin","extension")};
  const start = (forceRefresh=false,requestId=crypto.randomUUID(),extra={})=>POST(new Request(base,{
    method:"POST", headers:{...headers,"idempotency-key":requestId},
    body:JSON.stringify({...scope,url,forceRefresh,...extra})}));
  const read = (id,path="",ws=workspaceId)=>GET(new Request(base+"/"+id+path+(path.includes("?")?"&":"?")+"workspaceId="+ws,{headers}));
  assert.equal((await start(false,crypto.randomUUID(),{runner:"local"})).status,400);
  assert.equal((await POST(new Request(base,{method:"POST",headers:{...headers,authorization:""}}))).status,401);
  const key = crypto.randomUUID();
  const [first,second] = await Promise.all([start(false,key),start(true)]);
  const response = await first.json();
  assert.equal(first.status,202,JSON.stringify(response));
  assert.equal(response.status,"running");
  assert.deepEqual(attempts,Array.from({length:6},(_,i)=>"Bearer apify_api_fixture"+(i+1)));
  const id = response.scanId;
  assert.ok(id);
  assert.equal((await second.json()).scanId,id);
  assert.equal(launches,1);
  assert.equal((await start(true,key)).status,409);
  assert.equal((await read(id,"",crypto.randomUUID())).status,404);
  const callback = target=>webhook.POST(new Request(target,{method:"POST",body:JSON.stringify({resource:{id:"run1"}})}));
  outcome="RUNNING";
  assert.deepEqual((await (await read(id)).json()).preview.map(ad=>ad.adArchiveId),["1"]);
  store.delete("ext:v1:job:"+id+":preview-check"); // Simulate expiry between polls.
  assert.deepEqual((await (await read(id)).json()).preview.map(ad=>ad.adArchiveId),["1","2"]);
  outcome="SUCCEEDED";
  assert.equal((await callback(hook.replace(/proof=.*/,"proof="+crypto.randomUUID()))).status,404);
  assert.equal((await (await callback(hook)).json()).result.totalAds,28);
  assert.equal((await callback(hook)).status,200);
  const {items,nextCursor} = await (await read(id,"/ads")).json();
  assert.equal(items.length,25);
  assert.equal(items[0].captionPrefix.length,240);
  assert.equal(items[0].daysRunning,30);
  assert.equal(items[0].landingPath,"shop.example/products/same?variant=8");
  assert.deepEqual(items[0].assets,[{kind:"video",index:0}]);
  assert.equal(items[0].thumbnailUrl,"https://scontent.xx.fbcdn.net/preview.jpg");
  assert.equal(items[0].files,undefined);
  assert.equal(items[1].destinationKind,"messenger");
  assert.deepEqual(items[1].assets,[]);
  assert.equal(items[1].thumbnailUrl,null);
  const media = await read(id,"/media?adArchiveId=1&asset=0");
  assert.deepEqual(await media.json(),{url:"https://video.xx.fbcdn.net/creative.mp4",filename:"1-1.mp4"});
  assert.equal((await read(id,"/media?adArchiveId=2&asset=0")).status,404);
  assert.equal((await (await read(id,"/ads?cursor="+nextCursor)).json()).items.length,3);
  assert.equal((await read(id,"/products",crypto.randomUUID())).status,404);
  const products = await (await read(id,"/products")).json();
  assert.equal(products.items[0].title,"Saved product");
  assert.equal(products.checkedUrls,1);
  assert.equal((await (await start()).json()).scanId,id);
  assert.equal(launches,1);
  assert.equal((await scanPointers({...scope,country:"FR"})).cachedScan,null);
  const next = await (await start(true)).json();
  const cancelled = await POST(new Request(base+"/"+next.scanId+"/cancel?workspaceId="+workspaceId,{method:"POST",headers}));
  assert.equal((await cancelled.json()).status,"cancelled");
  assert.equal((await scanPointers(scope)).cachedScan.scanId,id);
  outcome="FAILED";
  const failure = await (await start(true)).json();
  assert.equal((await (await read(failure.scanId)).json()).status,"failed");
  assert.equal((await scanPointers(scope)).cachedScan.scanId,id);
  const before = launches;
  for (const name of Object.keys(process.env)) if (name.startsWith("APIFY_API_TOKEN")) delete process.env[name];
  assert.equal((await start(true)).status,503);
  assert.equal(launches,before);
  console.log("Cloud scan contracts passed using fake Redis and Apify.");
}
run().catch(error=>{console.error(error);process.exitCode=1;});

