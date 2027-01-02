import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { ads, adObservations, productTranscriptionQueue, scrapedProducts, trackedPages } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { getCached, setCached } from "@/lib/cache-service";
import { FRESH_WINNER_DEFAULTS } from "@/lib/fresh-winner-defaults";
import { calculateWinnerScore } from "@/lib/winner-score";

const DISCOVERY_BATCH = 100;

type ProductObservation = {
  product_id: string;
  started_at: Date | null;
  first_seen_at: Date;
  observed_at: Date;
  copies: number;
  surge: number;
  media_type: string | null;
  priority: boolean;
};

export async function discoverTranscriptionProducts(
  workspaceId: string,
  scope?: { scanId: string } | { productId: string },
) {
  const cursorKey = `product-transcription:discovery:v2:${workspaceId}`;
  const sweep = scope ? null : await getCached<{ afterId: string | null; nextSweepAt?: number }>(cursorKey);
  if (sweep?.nextSweepAt && sweep.nextSweepAt > Date.now()) return;
  const cursor = sweep?.afterId;
  const productScope = scope && "scanId" in scope
    ? inArray(scrapedProducts.id, db.select({ id: ads.productId }).from(ads)
        .innerJoin(adObservations, eq(adObservations.adId, ads.id))
        .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
        .where(and(eq(adObservations.creativeScanId, scope.scanId), eq(trackedPages.workspaceId, workspaceId))))
    : scope ? eq(scrapedProducts.id, scope.productId) : cursor ? gt(scrapedProducts.id, cursor) : undefined;
  const products = await db.select({ id: scrapedProducts.id }).from(scrapedProducts)
    .where(and(eq(scrapedProducts.workspaceId, workspaceId), productScope))
    .orderBy(asc(scrapedProducts.id)).limit(DISCOVERY_BATCH);

  if (products.length) {
    const productIds = sql.join(products.map(({ id }) => sql`${id}::uuid`), sql`, `);
    const observations = await db.execute<ProductObservation>(sql`
      select a.product_id, a.started_running_on as started_at, a.first_seen_at,
        latest.observed_at, latest.duplication_count as copies, a.media_type,
        coalesce(scaling.surge, 0) as surge, p.is_favorite is true as priority
      from ads a
      join scraped_products p on p.id = a.product_id
      join lateral (
        select o.observed_at, o.duplication_count, o.is_active
        from ad_observations o
        join tracked_pages t on t.id = o.tracked_page_id
        where o.ad_id = a.id and t.workspace_id = ${workspaceId}
        order by o.observed_at desc, o.id desc
        limit 1
      ) latest on latest.is_active
      left join lateral (
        select max(o.duplication_count) - min(o.duplication_count) as surge
        from ad_observations o
        join tracked_pages t on t.id = o.tracked_page_id
        where o.ad_id = a.id and t.workspace_id = ${workspaceId}
          and o.is_active and o.observed_at >= now() - interval '7 days'
      ) scaling on true
      where a.product_id in (${productIds}) and a.is_archived is not true
    `);
    const groups = Map.groupBy(observations, (row) => row.product_id);
    const cutoff = Date.now() - FRESH_WINNER_DEFAULTS.windowDays * 86_400_000;
    const eligible = [...groups].flatMap(([productId, rows]) => {
      const fresh = rows.length >= FRESH_WINNER_DEFAULTS.minCreatives
        && rows.reduce((sum, row) => sum + row.copies, 0) >= FRESH_WINNER_DEFAULTS.minCopies
        && rows.some((row) => new Date(row.started_at ?? row.first_seen_at).getTime() >= cutoff);
      const winner = rows.some((row) => {
        const score = calculateWinnerScore({
          startedRunningOn: row.started_at, firstSeenAt: row.first_seen_at, lastSeenAt: row.observed_at,
          isActive: true, duplicationCount: row.copies, recentSurge: row.surge,
          mediaType: row.media_type, productCreativeCount: rows.length,
        });
        return score.isBreakout || score.winnerTier === "high" || score.winnerTier === "super";
      });
      return fresh || winner || (scope && "productId" in scope && rows.some((row) => row.priority))
        ? [productId] : [];
    });
    if (eligible.length) {
      const counts = await db.select({ productId: ads.productId, videoCount: sql<number>`count(*)::int` })
        .from(ads).where(and(inArray(ads.productId, eligible), eq(ads.mediaType, "video"),
          observedInWorkspace(ads.id, workspaceId))).groupBy(ads.productId);
      if (counts.length) {
        const queue = productTranscriptionQueue;
        const moved = sql`${queue.workspaceId} <> excluded.workspace_id`;
        await db.insert(queue).values(counts.flatMap(({ productId, videoCount }) =>
          productId ? [{ productId, workspaceId, videoCount }] : [],
        )).onConflictDoUpdate({
          target: queue.productId,
          set: { workspaceId, videoCount: sql`excluded.video_count`, nextCheckAt: sql`now()`,
            afterAdId: null, hasVideo: false, hasUnfinishedVideo: false, latestTranscriptAt: null,
            firstCompletedAt: sql`case when ${moved} then null else ${queue.firstCompletedAt} end` },
          setWhere: sql`${moved} or ${queue.videoCount} <> excluded.video_count`,
        });
      }
    }
    // A scan or manual product action can surface changed media or additional linked ads.
    if (scope) {
      await db.update(productTranscriptionQueue).set({
        nextCheckAt: sql`now()`, afterAdId: null, hasVideo: false, hasUnfinishedVideo: false, latestTranscriptAt: null,
      })
        .where(and(eq(productTranscriptionQueue.workspaceId, workspaceId),
          inArray(productTranscriptionQueue.productId, products.map(({ id }) => id)),
          or(sql`${productTranscriptionQueue.afterAdId} is not null`,
            gt(productTranscriptionQueue.nextCheckAt, sql`now() + interval '15 minutes'`))));
    }
  }
  if (!scope) {
    const nextSweep = products.length === DISCOVERY_BATCH
      ? { afterId: products.at(-1)!.id }
      : { afterId: null, nextSweepAt: Date.now() + 6 * 60 * 60_000 };
    await setCached(cursorKey, nextSweep, 86_400);
  }
}
