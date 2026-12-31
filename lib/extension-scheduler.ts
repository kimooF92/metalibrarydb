import { and, eq, isNull, or, sql, asc } from "drizzle-orm";
import { db } from "@/db";
import { trackedPages } from "@/db/schema";
import { extensionCloudPage } from "./extension-cloud-policy";
import { getRedis } from "./redis";
import { startScan } from "./extension-scans";
import { extensionLaunchOrigin } from "./extension-launch-config";

// Shared by the hosted cron and manual dashboard dispatch. No desktop queue is used.
export async function startTrackedExtensionScan(id:string) {
  const [page] = await db.select({
    id:trackedPages.id,pageId:trackedPages.pageId,workspaceId:trackedPages.workspaceId,country:trackedPages.country,
  }).from(trackedPages).where(and(eq(trackedPages.id,id),
    extensionCloudPage(sql`${trackedPages.id}`))).limit(1);
  if (!page?.pageId || !page.workspaceId) throw Error("not_found");
  return startScan({pageId:page.pageId,workspaceId:page.workspaceId,country:page.country || "ALL"},
    true,crypto.randomUUID(),page.id);
}

export async function runExtensionSchedule() {
  const redis = getRedis();
  if (!redis || !extensionLaunchOrigin()) return {started:0,available:false};
  const due = await db.select({id:trackedPages.id}).from(trackedPages).where(and(
    extensionCloudPage(sql`${trackedPages.id}`),
    eq(trackedPages.autoCreativeScan,true),
    or(isNull(trackedPages.lastCreativeScan),sql`${trackedPages.lastCreativeScan} < now() - interval '23 hours'`),
  )).orderBy(asc(trackedPages.lastCreativeScan),asc(trackedPages.id)).limit(20);
  const date = new Date().toISOString().slice(0,10);
  let started = 0;
  // Reserve a daily budget atomically across cron retries and serverless instances.
  const selected:string[] = [];
  for (const page of due) {
    const allowed = await redis.eval(`
      if redis.call("exists",KEYS[1]) == 1 then return 0 end
      local count = tonumber(redis.call("get",KEYS[2]) or "0")
      if count >= 2 then return 0 end
      redis.call("set",KEYS[1],"1","EX",172800)
      redis.call("incr",KEYS[2])
      redis.call("expire",KEYS[2],172800)
      return 1`,["ext:schedule:"+date+":"+page.id,"ext:schedule:budget:"+date],[]);
    if (allowed === 1) selected.push(page.id);
    if (selected.length === 2) break;
  }
  const results = await Promise.allSettled(selected.map(id=>startTrackedExtensionScan(id)));
  for (const result of results) {
    if (result.status === "fulfilled" && result.value.ok) started++;
  }
  return {started,available:true};
}
