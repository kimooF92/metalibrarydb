import { Page } from "playwright";
import { db } from "../db";
import { ads, scrapedProducts, adObservations } from "../db/schema";
import { eq } from "drizzle-orm";
import { randomDelay } from "./throttle";
import { AD_STATUS_AD_COLUMNS, AD_STATUS_PRODUCT_COLUMNS } from "../lib/product-projections";
import { extractSingleAdFromPage } from "../lib/meta-single-ad-extractor";
import { consolidateRefreshedMedia, resolveRefreshedMediaType } from "../lib/ad-media-utils";

export interface SingleAdStatusResult {
  adArchiveId: string;
  status: "active" | "inactive" | "not_found" | "rate_limited" | "error";
  reason?: string;
  checkedAt: Date;
  videoSrc?: string | null;
  videoPoster?: string | null;
  cardImages?: string[];
  hasVideoElement?: boolean;
  interceptedVideos?: string[];
}

export interface VerifyProductResult {
  productId: string;
  productTitle: string | null;
  productUrl: string;
  totalLinkedAds: number;
  activeAdsBefore: number;
  checkedAdsCount: number;
  activeCount: number;
  inactiveCount: number;
  notFoundCount: number;
  errorCount: number;
  skipped: boolean;
  skipReason?: string;
  updatedAds: Array<{
    adArchiveId: string;
    previousStatus: "active" | "inactive";
    currentStatus: "active" | "inactive" | "not_found" | "error";
    videoRefreshed?: boolean;
    refreshedVideoUrl?: string | null;
  }>;
}

/**
 * Checks a single Meta Ad status and extracts creative media by navigating to its Ad Archive URL
 * using the canonical single-ad extractor shared with Trigger.dev refreshers.
 * URL Format: https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&id=<adArchiveId>
 */
export async function checkSingleAdStatus(
  page: Page,
  adArchiveId: string
): Promise<SingleAdStatusResult> {
  const now = new Date();

  try {
    await randomDelay(1000, 2000);

    const extraction = await extractSingleAdFromPage(page, adArchiveId, {
      timeoutMs: parseInt(process.env.PAGE_TIMEOUT || "30000", 10),
    });

    let status: SingleAdStatusResult["status"] = "not_found";
    let reason = "Target ad card structure expired/unavailable";

    if (extraction.isRateLimited) {
      status = "rate_limited";
      reason = "CAPTCHA or rate limit required by Meta";
    } else if (extraction.isNotFound) {
      status = "not_found";
      reason = "Ad not found, expired, or not in Ad Library";
    } else if (extraction.isInactive) {
      status = "inactive";
      reason = "Ad card marked Inactive";
    } else if (extraction.isActive) {
      status = "active";
      reason = "Ad card marked Active";
    }

    return {
      adArchiveId,
      status,
      reason,
      checkedAt: now,
      videoSrc: extraction.videoSrc,
      videoPoster: extraction.videoPoster,
      cardImages: extraction.cardImages,
      hasVideoElement: extraction.hasVideoElement,
      interceptedVideos: extraction.interceptedVideos,
    };
  } catch (err: any) {
    return {
      adArchiveId,
      status: "error",
      reason: err?.message || "Navigation timeout or network error",
      checkedAt: now,
    };
  }
}

/**
 * Verifies all active ads for a given favorite product.
 * Automatically skips if the product has 0 active ads in the database.
 */
export async function verifyProductFavoriteAds(
  page: Page,
  productId: string,
  options: { forceAll?: boolean } = {}
): Promise<VerifyProductResult> {
  const now = new Date();

  const product = await db.query.scrapedProducts.findFirst({
    where: eq(scrapedProducts.id, productId),
    columns: AD_STATUS_PRODUCT_COLUMNS,
  });

  if (!product) {
    throw new Error(`Product ${productId} not found`);
  }

  // 1. Fetch all ads linked to this product
  const allLinkedAds = await db.query.ads.findMany({
    where: eq(ads.productId, productId),
    columns: AD_STATUS_AD_COLUMNS,
  });

  const activeAds = allLinkedAds.filter((a) => !a.isArchived);

  // 2. Skip rule: If all ads are already archived/inactive and forceAll is not enabled
  if (activeAds.length === 0 && !options.forceAll) {
    return {
      productId: product.id,
      productTitle: product.title,
      productUrl: product.url,
      totalLinkedAds: allLinkedAds.length,
      activeAdsBefore: 0,
      checkedAdsCount: 0,
      activeCount: 0,
      inactiveCount: allLinkedAds.length,
      notFoundCount: 0,
      errorCount: 0,
      skipped: true,
      skipReason: "All linked ads are already archived/inactive in database",
      updatedAds: [],
    };
  }

  // When forceAll is enabled, still respect the 5-scan dormancy cutoff so we never resurrect dead ads older than 5 days
  const DORMANT_GRACE_PERIOD_DAYS = 5;
  const graceCutoff = new Date(Date.now() - DORMANT_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
  const adsToCheck = options.forceAll
    ? allLinkedAds.filter((a) => !a.isArchived || (a.archivedAt && new Date(a.archivedAt) >= graceCutoff))
    : activeAds;

  if (adsToCheck.length === 0) {
    return {
      productId: product.id,
      productTitle: product.title,
      productUrl: product.url,
      totalLinkedAds: allLinkedAds.length,
      activeAdsBefore: 0,
      checkedAdsCount: 0,
      activeCount: 0,
      inactiveCount: allLinkedAds.length,
      notFoundCount: 0,
      errorCount: 0,
      skipped: true,
      skipReason: "All linked ads are confirmed dead beyond 5-scan grace period",
      updatedAds: [],
    };
  }
  const updatedAds: VerifyProductResult["updatedAds"] = [];

  let activeCount = 0;
  let inactiveCount = 0;
  let notFoundCount = 0;
  let errorCount = 0;

  for (const ad of adsToCheck) {
    const previousStatus = ad.isArchived ? "inactive" : "active";
    const result = await checkSingleAdStatus(page, ad.adArchiveId);

    if (result.status === "active" || result.status === "inactive") {
      const isAdActive = result.status === "active";
      if (isAdActive) activeCount++;
      else inactiveCount++;

      const consolidated = consolidateRefreshedMedia({
        existingMediaUrls: ad.mediaUrls,
        existingThumbnailUrl: ad.thumbnailUrl,
        existingMediaType: ad.mediaType,
        cardImages: result.cardImages,
        videoSrc: result.videoSrc,
        videoPoster: result.videoPoster,
        hasVideoElement: result.hasVideoElement,
        interceptedVideos: result.interceptedVideos,
        isNotFound: false,
      });

      const resolvedMediaType = resolveRefreshedMediaType({
        existingMediaType: ad.mediaType,
        discoveredVideoUrl: consolidated.discoveredVideoUrl,
        hasVideoElement: result.hasVideoElement,
        updatedMediaUrls: consolidated.updatedMediaUrls,
      });

      const mediaChanged =
        consolidated.videoRefreshed ||
        consolidated.thumbnailRefreshed ||
        resolvedMediaType !== ad.mediaType;

      await db
        .update(ads)
        .set({
          isArchived: !isAdActive,
          archivedAt: isAdActive ? null : ad.archivedAt || now,
          lastSeenAt: now,
          updatedAt: now,
          ...(mediaChanged
            ? {
                mediaType: resolvedMediaType,
                mediaUrls: consolidated.updatedMediaUrls,
                thumbnailUrl: consolidated.updatedThumbnailUrl,
              }
            : {}),
        })
        .where(eq(ads.id, ad.id));

      await db
        .update(adObservations)
        .set({ isActive: isAdActive })
        .where(eq(adObservations.adId, ad.id));

      updatedAds.push({
        adArchiveId: ad.adArchiveId,
        previousStatus,
        currentStatus: result.status,
        videoRefreshed: consolidated.videoRefreshed,
        refreshedVideoUrl: consolidated.discoveredVideoUrl,
      });
    } else if (result.status === "not_found") {
      notFoundCount++;

      await db
        .update(ads)
        .set({
          isArchived: true,
          archivedAt: ad.archivedAt || now,
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(eq(ads.id, ad.id));

      await db
        .update(adObservations)
        .set({ isActive: false })
        .where(eq(adObservations.adId, ad.id));

      updatedAds.push({
        adArchiveId: ad.adArchiveId,
        previousStatus,
        currentStatus: result.status,
      });
    } else {
      errorCount++;
      updatedAds.push({
        adArchiveId: ad.adArchiveId,
        previousStatus,
        currentStatus: "error",
      });
    }

    // Friendly delay between individual ad checks
    await randomDelay(1500, 3000);
  }

  // Update product's last scraped timestamp
  await db
    .update(scrapedProducts)
    .set({ updatedAt: now })
    .where(eq(scrapedProducts.id, product.id));

  return {
    productId: product.id,
    productTitle: product.title,
    productUrl: product.url,
    totalLinkedAds: allLinkedAds.length,
    activeAdsBefore: activeAds.length,
    checkedAdsCount: adsToCheck.length,
    activeCount,
    inactiveCount,
    notFoundCount,
    errorCount,
    skipped: false,
    updatedAds,
  };
}
