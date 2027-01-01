import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { ads, adObservations, adScripts, trackedPages } from "@/db/schema";
import { calculateWinnerScore } from "@/lib/winner-score";

export function workspaceAdMetrics(workspaceId: string, adIds: string[]) {
  const latest = db.select({
    observedAt: adObservations.observedAt,
    isActive: adObservations.isActive,
    duplicationCount: adObservations.duplicationCount,
  }).from(adObservations)
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(and(eq(adObservations.adId, ads.id), eq(trackedPages.workspaceId, workspaceId)))
    .orderBy(desc(adObservations.observedAt), desc(adObservations.id)).limit(1).as("latest_observation");
  const scaling = db.select({
    recentSurge: sql<number>`coalesce(max(${adObservations.duplicationCount}) - min(${adObservations.duplicationCount}), 0)`.as("recent_surge"),
  }).from(adObservations)
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(and(
      eq(adObservations.adId, ads.id), eq(trackedPages.workspaceId, workspaceId), eq(adObservations.isActive, true),
      gte(adObservations.observedAt, sql`now() - interval '7 days'`),
    )).as("recent_scaling");

  return db.select({
    adId: ads.id,
    startedRunningOn: ads.startedRunningOn,
    firstSeenAt: ads.firstSeenAt,
    lastSeenAt: latest.observedAt,
    isActive: latest.isActive,
    isArchived: ads.isArchived,
    duplicationCount: latest.duplicationCount,
    recentSurge: scaling.recentSurge,
    mediaType: ads.mediaType,
  }).from(ads)
    .innerJoinLateral(latest, sql`true`)
    .innerJoinLateral(scaling, sql`true`)
    .where(inArray(ads.id, adIds));
}

export function scriptMetrics(observation: Awaited<ReturnType<typeof workspaceAdMetrics>>[number]) {
  const { winnerScore, winnerTier, isBreakout, daysRunning } = calculateWinnerScore(observation);
  return { winnerScore, winnerTier, isBreakout, daysRunning, copies: observation.duplicationCount, metricsAt: new Date() };
}

export async function refreshScriptMetrics(workspaceId: string, adIds: string[]) {
  if (adIds.length === 0) return;
  const tracked = await db.select({ adId: adScripts.adId }).from(adScripts)
    .where(and(eq(adScripts.workspaceId, workspaceId), inArray(adScripts.adId, adIds)));
  if (!tracked.length) return;
  const snapshots = (await workspaceAdMetrics(workspaceId, tracked.map(({ adId }) => adId)))
    .map((observation) => ({ ad_id: observation.adId, ...scriptMetrics(observation) }));
  if (!snapshots.length) return;
  await db.execute(sql`
    update ad_scripts s set winner_score = m."winnerScore", winner_tier = m."winnerTier",
      is_breakout = m."isBreakout", days_running = m."daysRunning", copies = m.copies, metrics_at = m."metricsAt"
    from jsonb_to_recordset(${JSON.stringify(snapshots)}::jsonb) as m(
      ad_id uuid, "winnerScore" integer, "winnerTier" text, "isBreakout" boolean,
      "daysRunning" integer, copies integer, "metricsAt" timestamptz
    )
    where s.workspace_id = ${workspaceId} and s.ad_id = m.ad_id and s.metrics_at <= m."metricsAt"
  `);
}
