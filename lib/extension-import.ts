import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { ads, adObservations, creativeScans, trackedPages, workspaces, queue } from "@/db/schema";
import { invalidateWorkspaceEntities } from "./cache-service";
import { buildAdConflictUpdateSet } from "./ad-upsert-utils";

export type ImportAd = {
  adArchiveId:string; pageId:string; pageName:string|null; captionPrefix:string;
  startDate:string|null; isActive:boolean|null; copiesCount:number|null; mediaType:string;
  thumbnailUrl?:string|null; landingPath?:string|null;
  mediaUrls?:string[];
};
export type ImportSnapshot = {
  scanId:string; workspaceId:string; pageId:string; country:string;
  startedAt:string; result?:{totalAds:number;capturedAt:string;coverage:string};
  autoImport?:string;
};

export async function importExtensionSnapshot(job:ImportSnapshot, records:ImportAd[], daily?:boolean) {
  if (!job.result || records.length !== job.result.totalAds ||
      new Set(records.map(ad=>ad.adArchiveId)).size !== records.length ||
      records.some(ad=>ad.pageId !== job.pageId)) throw Error("invalid_snapshot");
  const result = await db.transaction(async tx=>{
    // Serialize imports for the same advertiser and workspace, including retries of a scan.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${job.workspaceId+":"+job.pageId}))`);
    const [workspace] = await tx.select({id:workspaces.id}).from(workspaces)
      .where(eq(workspaces.id,job.workspaceId)).limit(1);
    if (!workspace) throw Error("workspace_unavailable");
    const [receipt] = await tx.select({id:creativeScans.trackedPageId}).from(creativeScans)
      .innerJoin(trackedPages,eq(creativeScans.trackedPageId,trackedPages.id))
      .where(and(eq(creativeScans.id,job.scanId),eq(trackedPages.workspaceId,job.workspaceId))).limit(1);
    if (receipt) return {trackedPageId:receipt.id,importedAds:records.length,reused:true};
    let [page] = await tx.select({id:trackedPages.id}).from(trackedPages)
      .where(and(eq(trackedPages.pageId,job.pageId),eq(trackedPages.workspaceId,job.workspaceId))).limit(1);
    if (job.autoImport && page?.id !== job.autoImport) throw Error("brand_removed");
    const url = "https://www.facebook.com/ads/library/?view_all_page_id="+job.pageId+"&country="+job.country;
    const capturedAt = new Date(job.result!.capturedAt);
    if (!page) {
      [page] = await tx.insert(trackedPages).values({
        url,pageId:job.pageId,workspaceId:job.workspaceId,searchType:"page",country:job.country,
        displayName:records.find(ad=>ad.pageName)?.pageName || "Page "+job.pageId,
        status:"success",autoCreativeScan:daily ?? false,
      }).onConflictDoNothing().returning({id:trackedPages.id});
      if (!page) throw Error("brand_already_registered");
    }
    const [running] = await tx.select({id:queue.id}).from(queue)
      .where(and(eq(queue.trackedPageId,page.id),eq(queue.status,"running"))).limit(1);
    if (running) throw Error("brand_scan_in_progress");
    await tx.insert(creativeScans).values({
      id:job.scanId,trackedPageId:page.id,status:"completed",extractedCount:records.length,
      startedAt:new Date(job.startedAt),finishedAt:capturedAt,
      configSnapshot:JSON.stringify({source:"extension",runner:"apify",cloudOnly:true,
        country:job.country,coverage:job.result!.coverage,isFullScan:false}),
      outcomeDetails:"Imported captured snapshot; captions limited to 240 characters. Coverage is country-scoped and capped.",
    });
    if (records.length) {
      const refresh = buildAdConflictUpdateSet(capturedAt);
      await tx.insert(ads).values(records.map(ad=>({
        adArchiveId:ad.adArchiveId,pageId:job.pageId,pageName:ad.pageName,
        caption:ad.captionPrefix,startedRunningOn:ad.startDate ? new Date(ad.startDate) : null,
        mediaType:ad.mediaType,thumbnailUrl:ad.thumbnailUrl,
        mediaUrls:ad.mediaUrls,
        linkUrl:ad.landingPath ? "https://"+ad.landingPath : null,
        firstSeenAt:capturedAt,lastSeenAt:capturedAt,
      }))).onConflictDoUpdate({target:ads.adArchiveId,set:{
        // Preserve existing full copy, permanent media and product associations.
        lastSeenAt:sql`greatest(${ads.lastSeenAt},excluded.last_seen_at)`,
        mediaUrls:refresh.mediaUrls,thumbnailUrl:refresh.thumbnailUrl,
      }});
      const stored = await tx.select({id:ads.id,archiveId:ads.adArchiveId}).from(ads)
        .where(and(eq(ads.pageId,job.pageId),inArray(ads.adArchiveId,records.map(ad=>ad.adArchiveId))));
      const byId = new Map(records.map(ad=>[ad.adArchiveId,ad]));
      if (stored.length !== records.length) throw Error("invalid_snapshot");
      await tx.insert(adObservations).values(stored.map(ad=>({
        creativeScanId:job.scanId,trackedPageId:page.id,adId:ad.id,
        isActive:byId.get(ad.archiveId)!.isActive,duplicationCount:byId.get(ad.archiveId)!.copiesCount ?? 1,
        observedAt:capturedAt,
      })));
    }
    await tx.update(trackedPages).set({
      lastCreativeScan:sql`greatest(${trackedPages.lastCreativeScan},${capturedAt})`,
      status:"success",updatedAt:new Date(),
      ...(daily === undefined ? {} : {autoCreativeScan:daily,country:job.country}),
    }).where(eq(trackedPages.id,page.id));
    // Quarantine older pending desktop work when a brand is explicitly enrolled from Chrome.
    await tx.update(queue).set({status:"cancelled",failureReason:"extension_cloud_only",finishedAt:new Date()})
      .where(and(eq(queue.trackedPageId,page.id),eq(queue.status,"pending")));
    return {trackedPageId:page.id,importedAds:records.length,reused:false};
  });
  await invalidateWorkspaceEntities(job.workspaceId,["pages","stats"]).catch(()=>{});
  return {...result,dashboardPath:"/spy?trackedPageId="+result.trackedPageId};
}
