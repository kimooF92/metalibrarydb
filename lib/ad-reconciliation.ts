import { db } from "@/db";
import type { DB } from "@/db";
import { ads, adObservations, trackedPages } from "@/db/schema";
import { eq, and, or, inArray, isNull } from "drizzle-orm";
import {
  acquireLockDetailed,
  releaseLock,
  deleteCached,
  deleteByPrefix,
  invalidateWorkspaceEntities,
} from "@/lib/cache-service";

export interface ReconciliationOptions {
  isVerifiedZeroState?: boolean;
  isFullScan?: boolean;
}

export function shouldArchiveZeroCount(
  status: "success" | "unclear",
  results: number | null,
  holdStatus?: string | null,
  consecutiveZeroScans?: number | null
): boolean {
  if (status !== "success" || results !== 0) return false;
  if (holdStatus === "on_hold" && (consecutiveZeroScans ?? 0) < 3) {
    return false;
  }
  return true;
}

export function isActiveAdArchiveFlag(
  isArchived: boolean | null | undefined
): boolean {
  return isArchived !== true;
}

export type ZeroCountReconciler = (
  trackedPageId: string,
  creativeScanId: string | null,
  currentlyObservedAdArchiveIds: Set<string>,
  now: Date,
  options: ReconciliationOptions
) => Promise<{ archivedCount: number }>;

export async function reconcileZeroResultCount(
  trackedPageId: string,
  status: "success" | "unclear",
  results: number | null,
  now: Date,
  reconcile: ZeroCountReconciler = reconcileArchivedAds,
  holdStatus?: string | null,
  consecutiveZeroScans?: number | null
): Promise<number> {
  if (!shouldArchiveZeroCount(status, results, holdStatus, consecutiveZeroScans)) {
    return 0;
  }

  const { archivedCount } = await reconcile(
    trackedPageId,
    null,
    new Set<string>(),
    now,
    { isVerifiedZeroState: true }
  );

  return archivedCount;
}

/**
 * Reconciles missing ads after a FULL PAGE scan.
 * If an ad was previously observed for this tracked page, but is MISSING from the current full scan,
 * it means the advertiser has turned it off.
 * This function marks the ad as archived (`isArchived = true`, `archivedAt = now`) and sets `isActive = false`.
 * NOTE: This function MUST ONLY be called for Full Page Scans on official Meta Page ID targets.
 */
export async function reconcileArchivedAds(
  trackedPageId: string,
  creativeScanId: string | null,
  currentlyObservedAdArchiveIds: Set<string>,
  now: Date = new Date(),
  options: ReconciliationOptions = {},
  database: DB = db
): Promise<{ archivedCount: number }> {
  let archivedCount = 0;
  const lockKey = `lock:reconcile:${trackedPageId}`;
  let lockToken: string | null = null;

  try {
    const lockResult = await acquireLockDetailed(lockKey, 60);
    if (!lockResult.acquired && lockResult.reason === "contended") {
      console.warn(
        `[Ad Reconciliation] ⚠️ Another reconciliation is running for trackedPageId ${trackedPageId}. Skipping concurrent execution.`
      );
      return { archivedCount: 0 };
    }
    if (lockResult.acquired && lockResult.token) {
      lockToken = lockResult.token;
    }

    // 0. Safeguard: Only run auto-archival for official Meta Page targets
    const trackedPage = await database.query.trackedPages.findFirst({
      where: eq(trackedPages.id, trackedPageId),
      columns: {
        id: true,
        searchType: true,
        pageId: true,
        displayName: true,
        currentResults: true,
        holdStatus: true,
        consecutiveZeroScans: true,
        holdStartedAt: true,
        lastCreativeScan: true,
        workspaceId: true,
      },
    });

    const isPageTarget = Boolean(
      trackedPage && (
        trackedPage.searchType === "page" ||
        (trackedPage.pageId && trackedPage.pageId !== "0" && !trackedPage.pageId.includes(" "))
      )
    );

    if (!isPageTarget) {
      console.log(
        `[Ad Reconciliation] ⚠️ Skipped archival: Tracked page ${trackedPageId} ("${trackedPage?.displayName || "unknown"}") is not an official Page target (searchType="${trackedPage?.searchType || "none"}", pageId="${trackedPage?.pageId || "none"}").`
      );
      return { archivedCount: 0 };
    }

    // Stale Sequence Protection: Ignore out-of-order delayed scans
    if (
      trackedPage?.lastCreativeScan &&
      now.getTime() < new Date(trackedPage.lastCreativeScan).getTime()
    ) {
      console.warn(
        `[Ad Reconciliation] ⚠️ Skipped archival: Ingested batch timestamp (${now.toISOString()}) is older than last recorded scan (${new Date(trackedPage.lastCreativeScan).toISOString()}).`
      );
      return { archivedCount: 0 };
    }

    // Universal Zero-Drop Guard:
    // If the scan reports 0 observed ads (wiping all active ads), NEVER archive unless the page has confirmed inactive status
    // or has completed the 3-scan confirmation grace period.
    if (currentlyObservedAdArchiveIds.size === 0) {
      if (trackedPage?.holdStatus === "on_hold" && (trackedPage?.consecutiveZeroScans ?? 0) < 3) {
        console.log(
          `[Ad Reconciliation] ⏸️ Protected page ${trackedPageId} ("${trackedPage?.displayName || "unknown"}") from premature archival: Page is on hold (${trackedPage?.consecutiveZeroScans ?? 0}/3 scans).`
        );
        return { archivedCount: 0 };
      }
    }

    // 1. Fetch distinct ad IDs observed for this tracked page
    const previousObservations = await database.query.adObservations.findMany({
      where: eq(adObservations.trackedPageId, trackedPageId),
      columns: { adId: true },
    });

    const obsAdIds = Array.from(new Set(previousObservations.map((o) => o.adId)));

    // 2. Efficiently fetch canonical ads associated with this page that are currently ACTIVE (isArchived = false)
    // Strictly isolate reconciliation to ads belonging to this official Meta Page ID or previously observed for this tracked page
    const targetPageId = trackedPage?.pageId && trackedPage.pageId !== "0" ? trackedPage.pageId : null;

    const pageIdMatch = [
      targetPageId ? eq(ads.pageId, targetPageId) : undefined,
      obsAdIds.length > 0 ? inArray(ads.id, obsAdIds) : undefined,
    ].filter(
      (condition): condition is NonNullable<typeof condition> =>
        condition !== undefined
    );

    if (pageIdMatch.length === 0) {
      return { archivedCount: 0 };
    }

    const activeAds = (await database.query.ads.findMany({
      where: and(
        or(eq(ads.isArchived, false), isNull(ads.isArchived)),
        pageIdMatch.length === 1 ? pageIdMatch[0] : or(...pageIdMatch)
      ),
      columns: { id: true, adArchiveId: true, isArchived: true },
    })).filter((ad) => isActiveAdArchiveFlag(ad.isArchived));

    const previousActiveCount = activeAds.length;
    if (previousActiveCount === 0) {
      return { archivedCount: 0 };
    }

    // 3. Drop-rate & Zero-State Safeguards
    const observedCount = currentlyObservedAdArchiveIds.size;

    if (observedCount === 0) {
      if (!options.isVerifiedZeroState) {
        console.warn(
          `[Ad Reconciliation] ⚠️ Skipped 0-ad archival: 0 ads observed for ${trackedPage?.displayName || trackedPageId}, but isVerifiedZeroState flag is false.`
        );
        return { archivedCount: 0 };
      }
    } else {
      // Stateful Cliff-Drop Confirmation Guard
      // If active ads drop by >70% (observedCount < 0.3 * expectedBaseline) and expectedBaseline >= 10:
      // Require consecutive confirmation before archiving to protect against temporary crawler cutoffs/Meta glitches.
      // When trackedPage.currentResults is available and > 0, use Math.min(previousActiveCount, trackedPage.currentResults) as the baseline.
      // E.g. If currentResults is 52 and observedCount is 52, it is a complete scrape matching Meta live count, NOT a crawler cutoff from unarchived DB rows.
      const expectedBaseline = (trackedPage?.currentResults && trackedPage.currentResults > 0)
        ? Math.min(previousActiveCount, trackedPage.currentResults)
        : previousActiveCount;
      const isCliffDrop = !options.isVerifiedZeroState && expectedBaseline >= 10 && observedCount < expectedBaseline * 0.3;

      if (isCliffDrop) {
        const currentConsecutive = trackedPage?.consecutiveZeroScans ?? 0;
        if (currentConsecutive < 2) {
          console.warn(
            `[Ad Reconciliation] ⚠️ Suspicious cliff drop for ${trackedPage?.displayName || trackedPageId}: ${previousActiveCount} active ads (expected ~${expectedBaseline}) -> ${observedCount} observed. Placing on hold (${currentConsecutive + 1}/2) to confirm before archiving.`
          );
          await database
            .update(trackedPages)
            .set({
              holdStatus: "on_hold",
              consecutiveZeroScans: currentConsecutive + 1,
              holdStartedAt: trackedPage?.holdStartedAt || now,
              lastKnownValidResults: expectedBaseline,
              updatedAt: now,
            })
            .where(eq(trackedPages.id, trackedPageId));
          return { archivedCount: 0 };
        } else {
          console.log(
            `[Ad Reconciliation] 📉 Confirmed cliff drop for ${trackedPage?.displayName || trackedPageId} after ${currentConsecutive + 1} consecutive scans. Proceeding with archival.`
          );
          // Reset hold status upon confirmed transition
          await database
            .update(trackedPages)
            .set({
              holdStatus: "active",
              consecutiveZeroScans: 0,
              holdStartedAt: null,
              updatedAt: now,
            })
            .where(eq(trackedPages.id, trackedPageId));
        }
      } else if ((trackedPage?.consecutiveZeroScans ?? 0) > 0 || trackedPage?.holdStatus === "on_hold") {
        // If observed count returned normal, recover hold status
        await database
          .update(trackedPages)
          .set({
            holdStatus: "active",
            consecutiveZeroScans: 0,
            lastKnownValidResults: null,
            holdStartedAt: null,
            updatedAt: now,
          })
          .where(eq(trackedPages.id, trackedPageId));
      }

      if (!options.isFullScan) {
        // For automated background scans that are not verified full scans, check drop-rate
        const expectedCount = trackedPage?.currentResults || previousActiveCount;
        const threshold = Math.min(previousActiveCount, expectedCount) * 0.7;
        if (observedCount < threshold && observedCount < 5) {
          console.warn(
            `[Ad Reconciliation] ⚠️ Skipped archival: Scan captured ${observedCount} ads, which is below the threshold (${threshold}). Scan appears incomplete.`
          );
          return { archivedCount: 0 };
        }
      }
    }

    // 4. Filter down to active ads missing from the current full scan
    const adsToArchive = activeAds.filter(
      (ad) => !currentlyObservedAdArchiveIds.has(ad.adArchiveId)
    );

    if (adsToArchive.length === 0) {
      return { archivedCount: 0 };
    }

    const adIdsToArchive = adsToArchive.map((a) => a.id);

    // 5. Batch update canonical ads to archived status in a single query
    await database
      .update(ads)
      .set({
        isArchived: true,
        archivedAt: now,
        updatedAt: now,
        ...(targetPageId ? { pageId: targetPageId } : {}),
      })
      .where(inArray(ads.id, adIdsToArchive));

    // 6. Update or insert observations for this scan and mark previous observations as inactive
    for (const adId of adIdsToArchive) {
      // Ensure all observations for this archived ad are marked inactive
      await database
        .update(adObservations)
        .set({ isActive: false, duplicationCount: 0 })
        .where(eq(adObservations.adId, adId));

      if (creativeScanId !== null) {
        const existingObs = await database.query.adObservations.findFirst({
          where: and(
            eq(adObservations.creativeScanId, creativeScanId),
            eq(adObservations.adId, adId)
          ),
        });

        if (!existingObs) {
          await database.insert(adObservations).values({
            creativeScanId,
            adId,
            trackedPageId,
            isActive: false,
            duplicationCount: 0,
            observedAt: now,
          });
        }
      }
    }

    archivedCount = adIdsToArchive.length;

    if (archivedCount > 0) {
      console.log(
        `[Ad Reconciliation] 📦 Archived ${archivedCount} turned-off ad(s) for tracked page ${trackedPage?.displayName || trackedPageId}.`
      );

      // Invalidate Brand & Product Caches in Redis
      if (trackedPage?.workspaceId) {
        const wsId = trackedPage.workspaceId;
        invalidateWorkspaceEntities(wsId).catch(() => { });
        if (targetPageId) {
          deleteByPrefix(`cache:brand:${wsId}:${targetPageId}:`).catch(() => { });
        }
        deleteByPrefix(`cache:brand:${wsId}:${trackedPageId}:`).catch(() => { });
        if (database === db) {
          const { refreshScriptMetrics } = await import("@/lib/script-metrics");
          await refreshScriptMetrics(wsId, adIdsToArchive).catch((error) =>
            console.error("[Script Library] Archive snapshot refresh failed", error)
          );
        }
      }
    }
  } catch (error) {
    console.error("[Ad Reconciliation] Error reconciling archived ads:", error);
  } finally {
    if (lockToken) {
      await releaseLock(lockKey, lockToken).catch((err) =>
        console.warn(`[Ad Reconciliation] Failed to release lock ${lockKey}:`, err?.message || err)
      );
    }
  }

  return { archivedCount };
}

