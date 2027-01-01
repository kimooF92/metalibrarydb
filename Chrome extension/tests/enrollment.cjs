// Isolated transaction tests. These exercise enrollment without production writes or paid calls.
const assert = require("node:assert/strict");
const {PgDialect} = require("drizzle-orm/pg-core");
Object.assign(process.env,{DATABASE_URL:"postgres://localhost:1/mock",
  UPSTASH_REDIS_REST_URL:"",UPSTASH_REDIS_REST_TOKEN:"",AUTH_SECRET:"enrollment-test-key"});
const {db} = require("../../db");
const schema = require("../../db/schema");
require("../../lib/cache-service");
const invalidations = [];
require.cache[require.resolve("../../lib/cache-service")].exports = {
  invalidateWorkspaceEntities:async (workspaceId,entities)=>invalidations.push({workspaceId,entities}),
};
const {importExtensionSnapshot} = require("../../lib/extension-import");
const {createSessionToken} = require("../../lib/auth");
const {extensionId} = require("../../lib/extension-access");
const {POST} = require("../../app/api/extension/[operation]/route");
const {extensionCloudPage} = require("../../lib/extension-cloud-policy");
const {sql} = require("drizzle-orm");
const dialect = new PgDialect();
const compiled = value=>dialect.sqlToQuery(value);
let state;
let failObservations = false;
let running = false;
const job = {
  scanId:"11111111-0000-4000-8000-000000000001",
  workspaceId:"00000000-0000-4000-8000-000000000001",
  pageId:"1299901419863901",country:"ALL",startedAt:"2026-12-31T00:00:00Z",
  result:{totalAds:1,capturedAt:"2026-12-31T00:01:00Z",coverage:"capped"},
};
const records = [{adArchiveId:"123",pageId:job.pageId,pageName:"Fixture brand",captionPrefix:"Captured copy",
  startDate:null,isActive:true,copiesCount:2,mediaType:"video",landingPath:"shop.example/products/fixture",
  mediaUrls:["https://video.xx.fbcdn.net/ad.mp4"]}];
function reset() {
  state = {page:null,scans:[],ads:[],observations:[],updates:[]};
  invalidations.length = 0;
  failObservations = running = false;
}
const tx = {
  async execute(query) {assert.match(compiled(query).sql,/pg_advisory_xact_lock/);},
  select(fields) {
    return {from(table) {
      let condition;
      const chain = {
        innerJoin(){return chain;},
        where(value){condition=value;return chain;},
        limit(){return Promise.resolve(rows());},
        then(resolve,reject){return Promise.resolve(rows()).then(resolve,reject);},
      };
      function rows() {
        if(table===schema.workspaces) return [{id:job.workspaceId}];
        if(table===schema.creativeScans) {
          assert.ok(compiled(condition).params.includes(job.workspaceId));
          return state.scans.length ? [state.page] : [];
        }
        if(table===schema.trackedPages) return state.page ? [state.page] : [];
        if(table===schema.queue) return running ? [{id:"active-desktop-job"}] : [];
        if(table===schema.ads) return state.ads.map(ad=>({id:"ad-database-id",archiveId:ad.adArchiveId}));
        throw Error("Unexpected read");
      }
      return chain;
    }};
  },
  insert(table) {
    return {values(value) {
      const rows = Array.isArray(value) ? value : [value];
      if(table===schema.trackedPages) {
        state.page={...value,id:"00000000-0000-4000-8000-000000000002"};
        return {onConflictDoNothing:()=>({returning:async fields=>
          [Object.fromEntries(Object.keys(fields).map(key=>[key,state.page[key] ?? null]))]})};
      }
      if(table===schema.creativeScans){state.scans.push(...rows);return Promise.resolve();}
      if(table===schema.ads){
        state.ads.push(...rows);
        return {onConflictDoUpdate:async ({set})=>{
          assert.match(compiled(set.linkUrl).sql,/coalesce\(nullif\(.+"link_url", ''\), excluded\.link_url\)/);
        }};
      }
      if(table===schema.adObservations){
        if(failObservations)throw Error("simulated_database_failure");
        state.observations.push(...rows);return Promise.resolve();
      }
      throw Error("Unexpected write");
    }};
  },
  update(table){return {set(values){return {where:()=>{
    state.updates.push(Object.keys(values));
    if (table === schema.trackedPages) {
      if (values.currentResults) {
        const countUpdate = compiled(values.currentResults);
        assert.match(countUpdate.sql,/coalesce\("tracked_pages"\."current_results", \$\d+::integer\)/);
        const [country, count] = countUpdate.params.length === 1 ? [state.page.country, ...countUpdate.params] : countUpdate.params;
        if (country === state.page.country) state.page.currentResults ??= count;
      }
      Object.assign(state.page,{status:values.status,lastCreativeScan:job.result.capturedAt});
      return {returning:async()=>[state.page]};
    }
    return Promise.resolve();
  }};}};},
};
db.transaction = async fn=>{
  const before = structuredClone(state);
  try{return await fn(tx);}catch(error){state=before;throw error;}
};
async function run() {
  reset();
  const payload = {workspaceId:job.workspaceId,pageId:job.pageId,country:job.country,displayName:"  Fixture   brand  "};
  const token = await createSessionToken(60,"admin","extension");
  const save = (body=payload,session=token)=>POST(new Request("https://example.test/api/extension/save-page",{
    method:"POST",headers:{origin:"chrome-extension://"+extensionId,"x-extension-id":extensionId,
      authorization:"Bearer "+session,"content-type":"application/json"},body:JSON.stringify(body),
  }));
  assert.equal((await save(payload,"invalid")).status,401);
  assert.equal((await save({...payload,pageId:"invalid"})).status,400);
  const created = await save();
  assert.equal(created.status,201);
  const {page} = await created.json();
  assert.equal(page.displayName,"Fixture brand");
  assert.equal(page.status,"pending");
  assert.equal(page.currentResults,null);
  assert.equal(state.page.autoCreativeScan,false);
  assert.match(state.page.url,/#mbr-extension$/);
  assert.equal(state.scans.length,0);
  assert.deepEqual(state.updates,[]);
  const repeatedSave = await save({...payload,displayName:"Different label"});
  assert.equal(repeatedSave.status,200);
  assert.equal((await repeatedSave.json()).page.displayName,"Fixture brand");
  const importedPage = await importExtensionSnapshot(job,records);
  assert.equal(importedPage.trackedPageId,page.id);
  assert.equal(importedPage.page.status,"success");
  assert.equal(importedPage.page.currentResults,1);
  assert.equal(state.scans.length,1);
  reset();
  const first = await importExtensionSnapshot(job,records,false);
  assert.equal(first.importedAds,1);
  assert.equal(first.page.currentResults,1);
  assert.equal(state.page.autoCreativeScan,false);
  assert.equal(state.ads[0].mediaUrls[0],records[0].mediaUrls[0]);
  assert.equal(state.ads[0].linkUrl,"https://shop.example/products/fixture");
  assert.deepEqual(invalidations,[{workspaceId:job.workspaceId,entities:["pages","stats","spy_ads"]}]);
  assert.equal(state.scans.length,1);
  assert.equal(JSON.parse(state.scans[0].configSnapshot).source,"extension");
  assert.equal(JSON.parse(state.scans[0].configSnapshot).isFullScan,false);
  assert.equal(state.observations[0].duplicationCount,2);
  const repeated = await importExtensionSnapshot(job,records,false);
  assert.equal(repeated.reused,true);
  assert.equal(state.scans.length,1);
  assert.equal(state.observations.length,1);
  reset();
  const fullEmpty = {...job,result:{...job.result,totalAds:0,coverage:"full"}};
  assert.equal((await importExtensionSnapshot(fullEmpty,[])).page.currentResults,0);
  reset();
  const cappedInactive = [{...records[0],isActive:false}];
  assert.equal((await importExtensionSnapshot(job,cappedInactive)).page.currentResults,undefined);
  reset();
  await save();
  state.page.currentResults = 42;
  assert.equal((await importExtensionSnapshot(job,records)).page.currentResults,42);
  reset();
  await save({...payload,country:"TN"});
  assert.equal((await importExtensionSnapshot(job,records)).page.currentResults,undefined);
  reset();failObservations=true;
  await assert.rejects(importExtensionSnapshot(job,records),/simulated_database_failure/);
  assert.equal(state.page,null);
  assert.equal(state.scans.length,0);
  assert.equal(state.ads.length,0);
  reset();running=true;
  await assert.rejects(importExtensionSnapshot(job,records),/brand_scan_in_progress/);
  assert.equal(state.page,null);
  reset();
  await assert.rejects(importExtensionSnapshot({...job,autoImport:"removed-brand"},records),/brand_removed/);
  assert.equal(state.page,null);
  await assert.rejects(importExtensionSnapshot(job,[{...records[0],pageId:"wrong"}]),/invalid_snapshot/);
  const policy = compiled(extensionCloudPage(sql`queue.tracked_page_id`)).sql;
  assert.match(policy,/ep.id = queue.tracked_page_id/);
  assert.match(policy,/ec.tracked_page_id = queue.tracked_page_id/);
  assert.match(policy,/"source":"extension"/);
  console.log("Enrollment tests passed: receipt reuse, media import, partial rollback, active job guard and deleted brand guard.");
}
run().catch(error=>{console.error(error);process.exitCode=1;});
