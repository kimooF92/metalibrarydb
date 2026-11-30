import { eq } from "drizzle-orm";
import { db } from "../../db";
import { creativeScans, trackedPages } from "../../db/schema";
import { resetStuckJobs, enqueueAllPagesForRefresh } from "../repositories/queue-repo";
import { purgeOldRawExtracts } from "../repositories/scan-history-repo";
import {
  listPendingScanCheckpoints,
  readScanCheckpoint,
  cleanupScanCheckpoint,
} from "../scanners/checkpoint-service";
import { dispatchIngestBatches } from "../scanners/ad-spy-crawler";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Replays leftover on-disk `.jsonl` creative scan checkpoints left behind by
 * interrupted or hard-killed (`SIGKILL` / OOM) local worker runs before stuck
 * jobs are swept. Always ingests with `scanQuality: "partial"` so captured ads,
 * B2 thumbnails, observations, and product links are persisted without falsely
 * archiving un-crawled ads.
 */
export async function replayPendingScanCheckpoints(): Promise<{
  replayedScans: number;
  recoveredAds: number;
}> {
  const pending = listPendingScanCheckpoints();
  if (pending.length === 0) {
    return { replayedScans: 0, recoveredAds: 0 };
  }

  let replayedScans = 0;
  let recoveredAdsTotal = 0;

  for (const item of pending) {
    if (!UUID_RE.test(item.scanId)) {
      continue;
    }

    try {
      const scanRecord = await db.query.creativeScans.findFirst({
        where: eq(creativeScans.id, item.scanId),
        columns: {
          id: true,
          trackedPageId: true,
          status: true,
          extractedCount: true,
        },
      });

      if (!scanRecord) {
        cleanupScanCheckpoint(item.scanId);
        continue;
      }

      if (scanRecord.status === "completed" && (scanRecord.extractedCount || 0) > 0) {
        cleanupScanCheckpoint(item.scanId);
        continue;
      }

      const pageRecord = await db.query.trackedPages.findFirst({
        where: eq(trackedPages.id, scanRecord.trackedPageId),
        columns: {
          id: true,
          pageId: true,
          displayName: true,
        },
      });

      if (!pageRecord) {
        cleanupScanCheckpoint(item.scanId);
        continue;
      }

      const { ads: checkpointAds, skippedCorruptLines } = readScanCheckpoint(item.scanId);
      if (skippedCorruptLines > 0) {
        console.warn(
          `[Checkpoint Replay] ⚠️ Skipped ${skippedCorruptLines} truncated/corrupt line(s) in scan ${item.scanId}.`
        );
      }

      if (checkpointAds.length === 0) {
        cleanupScanCheckpoint(item.scanId);
        continue;
      }

      const numericDbPageId =
        pageRecord.pageId && /^\d{6,25}$/.test(pageRecord.pageId.trim())
          ? pageRecord.pageId.trim()
          : null;
      const numericAdPageId =
        checkpointAds.find((ad) => ad.pageId && /^\d{6,25}$/.test(ad.pageId.trim()))?.pageId.trim() || null;
      const resolvedPageId = numericDbPageId || numericAdPageId;

      const extractedPageIds = Array.from(
        new Set([
          ...(resolvedPageId ? [resolvedPageId] : []),
          ...checkpointAds
            .map((ad) => ad.pageId?.trim())
            .filter((id): id is string => Boolean(id && id !== "0")),
        ])
      );

      console.log(
        `[Checkpoint Replay] 🔄 Recovering ${checkpointAds.length} ad(s) for interrupted scan ${item.scanId} ("${pageRecord.displayName}")...`
      );

      await dispatchIngestBatches({
        creativeScanId: item.scanId,
        trackedPageId: scanRecord.trackedPageId,
        resolvedPageId,
        resolvedPageName: pageRecord.displayName || null,
        fallbackDisplayName: pageRecord.displayName || null,
        extractedPageIds,
        metaReportedCount: null,
        observedAtIso: new Date().toISOString(),
        scanQuality: "partial",
        adsList: checkpointAds,
      });

      cleanupScanCheckpoint(item.scanId);
      replayedScans++;
      recoveredAdsTotal += checkpointAds.length;
    } catch (replayErr: unknown) {
      const msg = replayErr instanceof Error ? replayErr.message : String(replayErr);
      console.warn(`[Checkpoint Replay] Notice for scan ${item.scanId} (keeping checkpoint on disk): ${msg}`);
    }
  }

  return { replayedScans, recoveredAds: recoveredAdsTotal };
}

export interface StartupMaintenanceOptions {
  isCoordinator: boolean;
  shouldSkipEnqueue?: boolean;
  shouldSkipStartupSweep?: boolean;
  isForceRefresh?: boolean;
  shouldRefreshAll?: boolean;
  staleHours?: number;
}

export async function runStartupMaintenance(options: StartupMaintenanceOptions) {
  if (!options.isCoordinator || options.shouldSkipEnqueue) return;

  await replayPendingScanCheckpoints();
  await resetStuckJobs();

  if (options.shouldRefreshAll) {
    const cooldownHours = options.isForceRefresh
      ? 0
      : parseInt(process.env.AUTO_REFRESH_COOLDOWN_HOURS || String(options.staleHours || 12), 10);
    console.log(
      `[Refresh Mode] Enqueuing eligible pages for auto-refresh (cooldown: ${cooldownHours}h)...`
    );
    await enqueueAllPagesForRefresh(cooldownHours);
  }

  if (!options.shouldSkipStartupSweep) {
    try {
      const { rescueFailedProductsBatch, validateForeignCurrencyProductsBatch } = await import("../product-rescue");
      console.log("[Worker Startup] Checking for stuck or failed product scrapings to rescue...");
      const rescuedCount = await rescueFailedProductsBatch(5, true);
      if (rescuedCount > 0) {
        console.log(`[Worker Startup] 🟢 Rescued ${rescuedCount} stuck product(s) via local residential browser.`);
      }

      console.log("[Worker Startup] Checking for products with foreign currency / cloud geo-switches to validate...");
      const foreignCount = await validateForeignCurrencyProductsBatch(10, true);
      if (foreignCount > 0) {
        console.log(`[Worker Startup] 🟢 Validated ${foreignCount} product(s) with foreign currency via local residential connection.`);
      }
    } catch (rescueErr: any) {
      console.warn("[Worker Startup] Product rescue notice:", rescueErr?.message);
    }

    try {
      const { runJevMaintenanceSweep } = await import("../jev-maintenance");
      console.log("[Worker Startup] Checking active products for General Merchandise reclassification & 0 DT price resolution...");
      const jevStats = await runJevMaintenanceSweep();
      if (jevStats.reclassified > 0 || jevStats.pricesResolved > 0) {
        console.log(`[Worker Startup] 🚀 Jev Sweep: Reclassified ${jevStats.reclassified} products, Resolved ${jevStats.pricesResolved} prices.`);
      }
    } catch (jevErr: any) {
      console.warn("[Worker Startup] Jev maintenance notice:", jevErr?.message);
    }

    try {
      console.log("[Worker Startup] Purging expired rawExtract payloads (> 48h)...");
      const purgedCount = await purgeOldRawExtracts();
      if (purgedCount > 0) {
        console.log(`[Worker Startup] 🧹 Purged ${purgedCount} expired rawExtract JSON payload(s) (>48h old).`);
      }
    } catch (purgeErr: any) {
      console.warn("[Worker Startup] Purge raw extracts notice:", purgeErr?.message);
    }
  } else {
    console.log("[Worker Startup] ⏩ Startup rescue & maintenance sweep skipped by flag.");
  }
}

