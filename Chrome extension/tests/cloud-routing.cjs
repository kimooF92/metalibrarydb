const assert = require("node:assert/strict");
const {PgDialect} = require("drizzle-orm/pg-core");
Object.assign(process.env,{DATABASE_URL:"postgres://localhost:1/mock",
  UPSTASH_REDIS_REST_URL:"",UPSTASH_REDIS_REST_TOKEN:""});
const {db} = require("../../db");
const state = new Map();
const redis = {eval:async (_script,keys)=>{
  if(state.has(keys[0]) || (state.get(keys[1]) ?? 0)>=2) return 0;
  state.set(keys[0],1);state.set(keys[1],(state.get(keys[1]) ?? 0)+1);return 1;
}};
require("../../lib/redis");
require.cache[require.resolve("../../lib/redis")].exports = {getRedis:()=>redis};
let launches = 0;
let reject = false;
require("../../lib/extension-scans");
require.cache[require.resolve("../../lib/extension-scans")].exports = {startScan:async (scope,force,id,autoImport)=>{
  assert.equal(force,true);
  assert.equal(scope.country,"ALL");
  assert.ok(autoImport);
  launches++;
  return Response.json(reject ? {error:"cloud_unavailable"} : {status:"running"},{status:reject ? 503 : 202});
}};
const dialect = new PgDialect();
let schedules = 0;
db.select = fields=>({from:()=>({where:condition=>{
  const query = dialect.sqlToQuery(condition);
  assert.match(query.sql,/"source":"extension"/);
  return {
    orderBy:()=>({limit:async limit=>{
      assert.equal(limit,20);
      assert.ok(query.params.includes(true),"Only opt-in brands are selected");
      schedules++;
      return Array.from({length:5},(_,i)=>({id:"brand-"+i}));
    }}),
    limit:async()=>[{id:"brand-fixture",pageId:"1299901419863901",
      workspaceId:"workspace-fixture",country:"ALL"}],
  };
}})});
const {runExtensionSchedule} = require("../../lib/extension-scheduler");
const {dispatchCreativeScanForBrand} = require("../../lib/creative-scan-dispatch");
async function run() {
  process.env.EXTENSION_SCANS_PAUSED = "true";
  assert.deepEqual(await runExtensionSchedule(),{started:0,available:false});
  assert.equal(schedules,0);
  delete process.env.EXTENSION_SCANS_PAUSED;
  assert.equal((await runExtensionSchedule()).started,2);
  assert.equal((await runExtensionSchedule()).started,0);
  assert.equal(launches,2,"Cron retries must not start more paid runs");
  reject = true;
  const dispatch = await dispatchCreativeScanForBrand({trackedPageId:"brand-fixture",runner:"local"});
  assert.equal(dispatch.success,false);
  assert.equal(dispatch.runner,"apify","A requested local fallback cannot override the extension policy");
  // Real worker claim SQL must exclude enrollment receipts before claiming any desktop work.
  db.execute = async value=>{
    const query = dialect.sqlToQuery(value);
    assert.match(query.sql,/AND NOT exists/);
    assert.match(query.sql,/ec.tracked_page_id = queue.tracked_page_id/);
    return [];
  };
  const {claimNextPendingJob} = require("../../worker/repositories/queue-repo");
  assert.equal(await claimNextPendingJob(),null);
  assert.equal(schedules,2);
  console.log("Cloud routing passed: daily opt-in selection, shared budget, retry deduplication and no desktop fallback.");
}
run().catch(error=>{console.error(error);process.exitCode=1;});
