import { chromium, Browser, BrowserContext, Page } from "playwright";
import { db } from "../../db";
import { ads, adObservations, trackedPages } from "../../db/schema";
import { eq } from "drizzle-orm";
import { deleteByPrefix, invalidateWorkspaceEntities } from "../../lib/cache-service";
import { isB2Configured, uploadMediaWithHashing } from "../../lib/b2-storage";
import { isPermanentMediaUrl, isGenuineVideoUrl, isFbCdnUrlExpired } from "../../lib/fb-cdn";
import {
  consolidateRefreshedMedia,
  resolveRefreshedMediaType,
} from "../../lib/ad-media-utils";
import { extractSingleAdFromPage } from "../../lib/meta-single-ad-extractor";

export interface RefreshAdMediaOptions {
  adId?: string;
  adArchiveId?: string;
  force?: boolean;
}

export interface RefreshAdMediaResult {
  success: boolean;
  adId?: string;
  adArchiveId?: string;
  isActive?: boolean;
  isArchived?: boolean;
  mediaUrls?: string[];
  thumbnailUrl?: string | null;
  refreshedVideoUrl?: string | null;
  refreshedThumbnailUrl?: string | null;
  message?: string;
  error?: string;
}

/**
 * Core engine to refresh single ad media and active status via Playwright.
 * Runs inside Trigger.dev Cloud container with dedicated Playwright Chromium.
 */
export async function refreshSingleAdMedia(
  options: RefreshAdMediaOptions
): Promise<RefreshAdMediaResult> {
  const { adId, adArchiveId: inputArchiveId, force } = options;

  if (!adId && !inputArchiveId) {
    return { success: false, error: "Missing adId or adArchiveId" };
  }

  // 1. Fetch target ad record with strict projection
  const [adRecord] = await db
    .select({
      id: ads.id,
      adArchiveId: ads.adArchiveId,
      mediaUrls: ads.mediaUrls,
      thumbnailUrl: ads.thumbnailUrl,
      mediaType: ads.mediaType,
      pageId: ads.pageId,
      pageName: ads.pageName,
      isArchived: ads.isArchived,
      archivedAt: ads.archivedAt,
      lastSeenAt: ads.lastSeenAt,
    })
    .from(ads)
    .where(adId ? eq(ads.id, adId) : eq(ads.adArchiveId, inputArchiveId!))
    .limit(1);

  if (!adRecord) {
    return { success: false, error: "Ad not found in database" };
  }

  const archiveId = adRecord.adArchiveId || inputArchiveId;
  if (!archiveId) {
    return { success: false, error: "Ad lacks archive ID" };
  }
  if (inputArchiveId && inputArchiveId !== archiveId) {
    return { success: false, error: "The ad record does not match the requested Meta Library ID." };
  }

  const adArchiveUrl = `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&id=${archiveId}`;

  // 2. Fast skip if thumbnails/images are on permanent storage and Meta CDN video stream (if video) is still valid
  const firstVideo = adRecord.mediaUrls?.find(isGenuineVideoUrl) || null;
  const hasFreshVideo = Boolean(firstVideo && !isFbCdnUrlExpired(firstVideo));
  const hasPermanentImageMedia = Boolean(
    adRecord.mediaUrls?.some((u) => !isGenuineVideoUrl(u) && isPermanentMediaUrl(u))
  );
  const hasValidThumb = Boolean(adRecord.thumbnailUrl && !isFbCdnUrlExpired(adRecord.thumbnailUrl));
  const isVideoAd =
    adRecord.mediaType === "video" || Boolean(firstVideo);

  if (hasValidThumb && (isVideoAd ? hasFreshVideo : hasPermanentImageMedia) && !force) {
    const [obs] = await db
      .select({ isActive: adObservations.isActive })
      .from(adObservations)
      .where(eq(adObservations.adId, adRecord.id))
      .limit(1);

    const isActiveState = obs?.isActive !== null && obs?.isActive !== undefined ? Boolean(obs.isActive) : true;
    return {
      success: true,
      adId: adRecord.id,
      adArchiveId: archiveId,
      isActive: isActiveState,
      mediaUrls: adRecord.mediaUrls || [],
      thumbnailUrl: adRecord.thumbnailUrl,
      message: "Media is currently fresh and valid.",
    };
  }

  // 3. Launch headless Playwright session
  const isHeadless = process.env.PLAYWRIGHT_HEADLESS !== "false";
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    const launchOptions: any = {
      headless: isHeadless,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-zygote",
        "--disable-blink-features=AutomationControlled",
        "--disable-extensions",
        "--mute-audio",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    };
    if (process.env.CHROME_CHANNEL) {
      launchOptions.channel = process.env.CHROME_CHANNEL;
    } else if (process.platform === "win32") {
      launchOptions.channel = "chrome";
    }

    browser = await chromium.launch(launchOptions);

    context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "en-US",
      extraHTTPHeaders: {
        "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
      },
      proxy: process.env.SCRAPING_PROXY_URL ? { server: process.env.SCRAPING_PROXY_URL } : undefined,
    });

    page = await context.newPage();

    console.log(`[Ad Media Refresher] Opening Meta Ad Library: ${adArchiveUrl}`);
    const evaluation = await extractSingleAdFromPage(page, archiveId, {
      timeoutMs: parseInt(process.env.PAGE_TIMEOUT || "45000", 10),
      knownVideoUrl: firstVideo,
    });

    if (evaluation.isRateLimited) {
      return {
        success: false,
        adId: adRecord.id,
        adArchiveId: archiveId,
        error: "Rate limited or CAPTCHA required by Meta",
      };
    }

    if (evaluation.isNotFound) {
      const now = new Date();
      await db
        .update(adObservations)
        .set({
          isActive: false,
          observedAt: now,
        })
        .where(eq(adObservations.adId, adRecord.id));

      await db
        .update(ads)
        .set({
          isArchived: true,
          archivedAt: adRecord.archivedAt || now,
          updatedAt: now,
        })
        .where(eq(ads.id, adRecord.id));

      deleteByPrefix("cache:spy_ads:").catch(() => {});

      return {
        success: true,
        adId: adRecord.id,
        adArchiveId: archiveId,
        isActive: false,
        isArchived: true,
        mediaUrls: adRecord.mediaUrls || [],
        thumbnailUrl: adRecord.thumbnailUrl,
        refreshedVideoUrl: null,
        refreshedThumbnailUrl: null,
        message: "Meta confirms ad has ended or is no longer available in the Ad Library.",
      };
    }

    const isAdActive = evaluation.isActive && !evaluation.isInactive;

    // 5. Consolidate media URLs safely using deterministic utility
    const consolidated = consolidateRefreshedMedia({
      existingMediaUrls: adRecord.mediaUrls,
      existingThumbnailUrl: adRecord.thumbnailUrl,
      existingMediaType: adRecord.mediaType,
      cardImages: evaluation.cardImages,
      videoSrc: evaluation.videoSrc,
      videoPoster: evaluation.videoPoster,
      hasVideoElement: evaluation.hasVideoElement,
      interceptedVideos: evaluation.interceptedVideos,
      isNotFound: false,
    });
    if (isVideoAd ? !consolidated.discoveredVideoUrl : !consolidated.discoveredVideoUrl && !evaluation.cardImages.length) {
      return {
        success: false,
        adId: adRecord.id,
        adArchiveId: archiveId,
        error: "Meta did not expose verifiable media for this ad. Saved media was kept.",
      };
    }

    // Persist any newly discovered ephemeral fbcdn assets into permanent B2 storage
    let finalThumbnailUrl = consolidated.updatedThumbnailUrl;
    let finalMediaUrls = consolidated.updatedMediaUrls;
    let finalDiscoveredVideoUrl = consolidated.discoveredVideoUrl;
    let finalDiscoveredThumbUrl = consolidated.discoveredThumbnailUrl;

    if (isB2Configured()) {
      if (finalThumbnailUrl && !isPermanentMediaUrl(finalThumbnailUrl)) {
        try {
          const uploaded = await uploadMediaWithHashing(finalThumbnailUrl, "thumbnails", `${archiveId}_thumb`);
          if (uploaded?.url) {
            finalThumbnailUrl = uploaded.url;
            if (finalDiscoveredThumbUrl) finalDiscoveredThumbUrl = uploaded.url;
          }
        } catch {}
      }
      if (finalMediaUrls.length > 0) {
        finalMediaUrls = await Promise.all(
          finalMediaUrls.map(async (url, idx) => {
            if (!url || isPermanentMediaUrl(url)) return url;
            const isVid = isGenuineVideoUrl(url);
            // Never upload .mp4 videos to B2; keep video streams on Meta CDN
            if (isVid) {
              return url;
            }
            try {
              const uploaded = await uploadMediaWithHashing(
                url,
                "images",
                `${archiveId}_${idx}`
              );
              if (uploaded?.url) {
                return uploaded.url;
              }
            } catch {}
            return url;
          })
        );
      }
    }

    const resolvedMediaType = resolveRefreshedMediaType({
      existingMediaType: adRecord.mediaType,
      discoveredVideoUrl: finalDiscoveredVideoUrl,
      hasVideoElement: evaluation.hasVideoElement,
      updatedMediaUrls: finalMediaUrls,
    });

    const now = new Date();

    // 6. Update Database: adObservations and ads table
    await db
      .update(adObservations)
      .set({
        isActive: isAdActive,
        observedAt: now,
      })
      .where(eq(adObservations.adId, adRecord.id));

    await db
      .update(ads)
      .set({
        mediaType: resolvedMediaType,
        mediaUrls: finalMediaUrls,
        thumbnailUrl: finalThumbnailUrl,
        updatedAt: now,
        isArchived: !isAdActive,
        archivedAt: isAdActive ? null : (adRecord.archivedAt || now),
        lastSeenAt: isAdActive ? now : adRecord.lastSeenAt,
      })
      .where(eq(ads.id, adRecord.id));

    // Non-blocking Redis & generational workspace cache invalidation
    deleteByPrefix("cache:spy_ads:").catch(() => {});
    if (adRecord.pageId) {
      db.select({ id: trackedPages.id, workspaceId: trackedPages.workspaceId })
        .from(trackedPages)
        .where(eq(trackedPages.pageId, adRecord.pageId))
        .then((rows) =>
          Promise.allSettled(
            rows.flatMap((r) => [
              invalidateWorkspaceEntities(r.workspaceId, ["spy_ads", "products"]),
              r.workspaceId
                ? deleteByPrefix(`cache:brand:${r.workspaceId}:${adRecord.pageId!.toLowerCase()}:`)
                : Promise.resolve(0),
              r.workspaceId
                ? deleteByPrefix(`cache:brand:${r.workspaceId}:${r.id.toLowerCase()}:`)
                : Promise.resolve(0),
            ])
          )
        )
        .catch(() => {});
    }

    return {
      success: true,
      adId: adRecord.id,
      adArchiveId: archiveId,
      isActive: isAdActive,
      isArchived: !isAdActive,
      mediaUrls: finalMediaUrls,
      thumbnailUrl: finalThumbnailUrl,
      refreshedVideoUrl: finalDiscoveredVideoUrl,
      refreshedThumbnailUrl: finalDiscoveredThumbUrl,
      message: isAdActive
        ? "Media refreshed and ad is actively running on Meta."
        : "Media refreshed. Meta confirms ad has ended (inactive).",
    };
  } catch (err: any) {
    console.error(`[Ad Media Refresher Error for ${archiveId}]:`, err);
    return {
      success: false,
      adId: adRecord.id,
      adArchiveId: archiveId,
      error: err?.message || "Failed to refresh ad media",
    };
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

