import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { ads, adObservations } from "@/db/schema";
import { eq } from "drizzle-orm";
import { validateApiSecret } from "@/lib/api-guard";
import { tasks, runs } from "@trigger.dev/sdk";
import { isFbCdnUrlExpired, isGenuineVideoUrl } from "@/lib/fb-cdn";
import type { RefreshAdMediaResult } from "@/src/trigger/ad-media-refresher";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // 60s max on platforms supporting it

export type { RefreshAdMediaResult };

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await validateApiSecret(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: "Missing ad ID" }, { status: 400 });
    }

    const [adRecord] = await db
      .select({
        id: ads.id,
        adArchiveId: ads.adArchiveId,
        mediaUrls: ads.mediaUrls,
        thumbnailUrl: ads.thumbnailUrl,
        pageId: ads.pageId,
        pageName: ads.pageName,
        caption: ads.caption,
        title: ads.title,
        linkUrl: ads.linkUrl,
        productId: ads.productId,
        mediaType: ads.mediaType,
        startedRunningOn: ads.startedRunningOn,
        firstSeenAt: ads.firstSeenAt,
        lastSeenAt: ads.lastSeenAt,
        isArchived: ads.isArchived,
        archivedAt: ads.archivedAt,
        createdAt: ads.createdAt,
        updatedAt: ads.updatedAt,
      })
      .from(ads)
      .where(eq(ads.id, id))
      .limit(1);

    if (!adRecord) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    if (!adRecord.adArchiveId) {
      return NextResponse.json({ error: "Ad lacks archive ID" }, { status: 400 });
    }

    const adArchiveUrl = `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&id=${adRecord.adArchiveId}`;
    const searchParams = req.nextUrl?.searchParams || new URL(req.url).searchParams;
    const forceRefresh = searchParams.get("force") === "true";

    // 1. Fast skip: If media is valid & unexpired on Meta CDN/B2, skip Trigger.dev unless forced.
    // Also apply a 2-minute cooldown for missing-media auto-refreshes so unresolvable ads don't loop Playwright.
    const firstVideo = adRecord.mediaUrls?.find(isGenuineVideoUrl);
    const hasImageMedia = Boolean(
      adRecord.thumbnailUrl || adRecord.mediaUrls?.some((u) => !isGenuineVideoUrl(u))
    );
    const hasMedia = Boolean(firstVideo || hasImageMedia);
    const isVideo = adRecord.mediaType === "video" || Boolean(firstVideo);
    const isThumbExpired = adRecord.thumbnailUrl ? isFbCdnUrlExpired(adRecord.thumbnailUrl) : false;
    const isVidExpired = firstVideo ? isFbCdnUrlExpired(firstVideo) : false;
    const recentRefreshMs = Date.now() - new Date(adRecord.updatedAt || 0).getTime();
    const isMissingVideoStream = isVideo && !firstVideo;
    const hasFreshValidMedia =
      hasMedia &&
      !isThumbExpired &&
      (!isVideo || (Boolean(firstVideo) && !isVidExpired));
    const isWithinMissingMediaCooldown =
      (!hasMedia || isMissingVideoStream) && recentRefreshMs < 2 * 60 * 1000;

    if (!forceRefresh && (hasFreshValidMedia || isWithinMissingMediaCooldown)) {
      const [obs] = await db
        .select({ isActive: adObservations.isActive })
        .from(adObservations)
        .where(eq(adObservations.adId, id))
        .limit(1);

      const isActiveState = obs?.isActive !== null && obs?.isActive !== undefined ? Boolean(obs.isActive) : true;

      return NextResponse.json({
        success: true,
        ad: {
          ...adRecord,
          isActive: isActiveState,
        },
        isActive: isActiveState,
        cooldownSkipped: isWithinMissingMediaCooldown && !hasFreshValidMedia,
        message: hasFreshValidMedia
          ? "Ad media is currently fresh and valid."
          : "Ad media was checked recently; skipping duplicate Trigger.dev run.",
        adArchiveUrl,
      });
    }

    let refreshResult: RefreshAdMediaResult | null = null;

    // 2. Refresh Engine: Dispatch Trigger.dev Cloud Task (keeps Playwright isolated out of Vercel bundle)
    if (!process.env.TRIGGER_SECRET_KEY) {
      return NextResponse.json({
        success: false,
        message: "Trigger.dev is not configured (missing TRIGGER_SECRET_KEY). Click 'Watch on Meta Ad Library' to view.",
        adArchiveUrl,
      });
    }

    try {
      console.log(`[Ad Refresh] Dispatching Trigger.dev task 'refresh-ad-media' for ad: ${adRecord.adArchiveId}...`);
      const handle = await tasks.trigger("refresh-ad-media", {
        adId: id,
        adArchiveId: adRecord.adArchiveId,
        force: forceRefresh,
      });

      // Safe poll bounded to 45s (within 60s maxDuration) to handle cold starts cleanly
      const startTime = Date.now();
      const MAX_WAIT_MS = 45000;
      const TERMINAL_FAILURE_STATUSES = new Set([
        "FAILED",
        "CRASHED",
        "CANCELED",
        "SYSTEM_FAILURE",
        "TIMED_OUT",
        "EXPIRED",
      ]);
      let pollRun: any = null;

      while (Date.now() - startTime < MAX_WAIT_MS) {
        pollRun = await runs.retrieve(handle.id);
        if (pollRun?.isCompleted || (pollRun?.status && TERMINAL_FAILURE_STATUSES.has(pollRun.status))) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }

      if (pollRun && pollRun.isCompleted && pollRun.output) {
        refreshResult = pollRun.output as RefreshAdMediaResult;
      } else {
        console.warn(`[Ad Refresh] Trigger.dev run ${handle.id} status: ${pollRun?.status || "timed_out"}`);
      }
    } catch (triggerErr: any) {
      console.error(`[Ad Refresh] Trigger.dev task execution issue: ${triggerErr?.message}`);
    }

    if (!refreshResult || !refreshResult.success) {
      return NextResponse.json({
        success: false,
        message: refreshResult?.error || "Could not refresh media right now. Click 'Watch on Meta Ad Library' to view.",
        adArchiveUrl,
      });
    }

    const isAdActive = refreshResult.isActive ?? true;

    // 3. Auto-unarchive if Meta confirms active, or auto-archive if Meta confirms inactive
    if (isAdActive && adRecord.isArchived) {
      await db
        .update(ads)
        .set({
          isArchived: false,
          archivedAt: null,
          lastSeenAt: new Date(),
        })
        .where(eq(ads.id, id));
    } else if (!isAdActive && !adRecord.isArchived) {
      await db
        .update(ads)
        .set({
          isArchived: true,
          archivedAt: adRecord.archivedAt || new Date(),
          updatedAt: new Date(),
        })
        .where(eq(ads.id, id));
    }

    // 4. Fetch updated ad record for clean response
    const [finalAd] = await db
      .select({
        id: ads.id,
        adArchiveId: ads.adArchiveId,
        mediaUrls: ads.mediaUrls,
        thumbnailUrl: ads.thumbnailUrl,
        pageId: ads.pageId,
        pageName: ads.pageName,
        caption: ads.caption,
        title: ads.title,
        linkUrl: ads.linkUrl,
        productId: ads.productId,
        mediaType: ads.mediaType,
        startedRunningOn: ads.startedRunningOn,
        firstSeenAt: ads.firstSeenAt,
        lastSeenAt: ads.lastSeenAt,
        isArchived: ads.isArchived,
        archivedAt: ads.archivedAt,
        createdAt: ads.createdAt,
        updatedAt: ads.updatedAt,
      })
      .from(ads)
      .where(eq(ads.id, id))
      .limit(1);

    return NextResponse.json({
      success: true,
      ad: {
        ...(finalAd || adRecord),
        isActive: isAdActive,
        isArchived: isAdActive ? false : Boolean(finalAd?.isArchived ?? adRecord.isArchived),
      },
      isActive: isAdActive,
      refreshedVideoUrl: refreshResult.refreshedVideoUrl,
      refreshedThumbnailUrl: refreshResult.refreshedThumbnailUrl,
      message: refreshResult.message || (isAdActive ? "Media refreshed and ad is actively running on Meta." : "Media refreshed. Ad has ended on Meta."),
    });
  } catch (err: any) {
    console.error("[Ad Refresh Error]:", err);
    return NextResponse.json(
      {
        success: false,
        error: err.message || "Failed to refresh ad",
        message: "Could not refresh media. Click 'Watch on Meta Ad Library' to view.",
      },
      { status: 200 }
    );
  }
}
