import { and, eq, exists, sql, type SQLWrapper } from "drizzle-orm";
import { db } from "@/db";
import { ads, adObservations, trackedPages } from "@/db/schema";

export function observedInWorkspace(adId: SQLWrapper, workspaceId: string | SQLWrapper) {
  return exists(db.select({ one: sql`1` }).from(adObservations)
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(and(eq(adObservations.adId, adId), eq(trackedPages.workspaceId, workspaceId))));
}

export async function canAccessObservedAd(adId: string, workspaceId: string) {
  const [row] = await db.select({ id: ads.id }).from(ads)
    .where(and(eq(ads.id, adId), observedInWorkspace(ads.id, workspaceId))).limit(1);
  return Boolean(row);
}
