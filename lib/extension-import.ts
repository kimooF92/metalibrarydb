import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { ads, adObservations, creativeScans, trackedPages, workspaces, queue } from "@/db/schema";
import { invalidateWorkspaceEntities } from "./cache-service";
import { buildAdConflictUpdateSet } from "./ad-upsert-utils";
import { cleanAdvertiserName, extensionPageMarker } from "./extension-advertiser";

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

type PageScope = Pick<ImportSnapshot,"workspaceId"|"pageId"|"country">;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const pageFields = {
  id:trackedPages.id,displayName:trackedPages.displayName,status:trackedPages.status,
  currentResults:trackedPages.currentResults,lastCreativeScan:trackedPages.lastCreativeScan,
};

async function lockAdvertiser(tx:Transaction,scope:PageScope) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${scope.workspaceId+":"+scope.pageId}))`);
  const [workspace] = await tx.select({id:workspaces.id}).from(workspaces)
    .where(eq(workspaces.id,scope.workspaceId)).limit(1);
  if (!workspace) throw Error("workspace_unavailable");
}

function findAdvertiser(tx:Transaction,scope:PageScope) {
  return tx.select(pageFields).from(trackedPages)
    .where(and(eq(trackedPages.pageId,scope.pageId),eq(trackedPages.workspaceId,scope.workspaceId))).limit(1);
}

async function insertAdvertiser(tx:Transaction,scope:PageScope,options:{
  displayName:string;status:"pending"|"success";daily:boolean;
}) {
  const url = "https://www.facebook.com/ads/library/?view_all_page_id="+scope.pageId+
    "&country="+scope.country+(options.status === "pending" ? extensionPageMarker : "");
  const [page] = await tx.insert(trackedPages).values({
    ...scope,url,searchType:"page",displayName:options.displayName || "Page "+scope.pageId,
    status:options.status,autoCreativeScan:options.daily,
  }).onConflictDoNothing().returning(pageFields);
  if (!page) throw Error("brand_already_registered");
  return page;
}

export async function saveExtensionPage(scope:PageScope,displayName:string) {
  const result = await db.transaction(async tx=>{
    await lockAdvertiser(tx,scope);
    const [existing] = await findAdvertiser(tx,scope);
    if (existing) return {page:existing,created:false};
    const page = await insertAdvertiser(tx,scope,{displayName:cleanAdvertiserName(displayName),status:"pending",daily:false});
    return {page,created:true};
  });
  if (result.created) await invalidateWorkspaceEntities(scope.workspaceId,["pages","stats"]).catch(()=>{});
  return result;
}

export async function importExtensionSnapshot(job:ImportSnapshot, records:ImportAd[], daily?:boolean, nameHint?:string) {
  if (!job.result || records.length !== job.result.totalAds ||
      new Set(records.map(ad=>ad.adArchiveId)).size !== records.length ||
      records.some(ad=>ad.pageId !== job.pageId)) throw Error("invalid_snapshot");
  const result = await db.transaction(async tx=>{
    // Serialize imports for the same advertiser and workspace, including retries of a scan.
    await lockAdvertiser(tx,job);
    const [receipt] = await tx.select(pageFields).from(creativeScans)
      .innerJoin(trackedPages,eq(creativeScans.trackedPageId,trackedPages.id))
      .where(and(eq(creativeScans.id,job.scanId),eq(trackedPages.workspaceId,job.workspaceId))).limit(1);
    if (receipt) return {trackedPageId:receipt.id,page:receipt,created:false,importedAds:records.length,reused:true};
    let [page] = await findAdvertiser(tx,job);
    if (job.autoImport && page?.id !== job.autoImport) throw Error("brand_removed");
    const capturedAt = new Date(job.result!.capturedAt);
    const displayName = cleanAdvertiserName(records.find(ad=>ad.pageName)?.pageName) || cleanAdvertiserName(nameHint);
    // The scan requests active ads, so records without an explicit status still count.
    // A capped snapshot can confirm activity, but only full coverage can confirm zero ads.
    const activeCount = records.filter(ad => ad.isActive !== false).length;
    const canSeedCount = activeCount > 0 || job.result!.coverage === "full";
    const created = !page;
    if (!page) {
      page = await insertAdvertiser(tx,{pageId:job.pageId,workspaceId:job.workspaceId,country:job.country},{
        displayName,status:"success",daily:daily ?? false,
      });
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
        linkUrl:sql`coalesce(nullif(${ads.linkUrl}, ''), excluded.link_url)`,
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
    const [savedPage] = await tx.update(trackedPages).set({
      lastCreativeScan:sql`greatest(${trackedPages.lastCreativeScan},${capturedAt.toISOString()}::timestamptz)`,
      status:"success",updatedAt:new Date(),
      ...(canSeedCount ? {
        currentResults: daily === undefined
          ? sql`case when coalesce(${trackedPages.country}, 'ALL') = ${job.country}
                then coalesce(${trackedPages.currentResults}, ${activeCount}::integer)
                else ${trackedPages.currentResults} end`
          : sql`coalesce(${trackedPages.currentResults}, ${activeCount}::integer)`,
      } : {}),
      ...(displayName && (!page.displayName || page.displayName === "Page "+job.pageId) ? {displayName} : {}),
      ...(daily === undefined ? {} : {autoCreativeScan:daily,country:job.country}),
    }).where(eq(trackedPages.id,page.id)).returning(pageFields);
    // Quarantine older pending desktop work when a brand is explicitly enrolled from Chrome.
    await tx.update(queue).set({status:"cancelled",failureReason:"extension_cloud_only",finishedAt:new Date()})
      .where(and(eq(queue.trackedPageId,page.id),eq(queue.status,"pending")));
    return {trackedPageId:page.id,page:savedPage,created,importedAds:records.length,reused:false};
  });
  await invalidateWorkspaceEntities(job.workspaceId,["pages","stats","spy_ads"]).catch(()=>{});
  return {...result,dashboardPath:"/spy?trackedPageId="+result.trackedPageId};
}
