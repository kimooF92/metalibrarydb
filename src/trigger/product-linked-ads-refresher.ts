import { chromium, Browser, BrowserContext, Page } from "playwright";
import { db } from "../../db";
import { ads, adObservations, scrapedProducts } from "../../db/schema";
import { eq } from "drizzle-orm";
import { deleteByPrefix } from "../../lib/cache-service";
import { consolidateRefreshedMedia, resolveRefreshedMediaType } from "../../lib/ad-media-utils";
import { extractSingleAdFromPage } from "../../lib/meta-single-ad-extractor";

export interface RecheckProductLinkedAdsOptions {
  productId: string;
  force?: boolean;
}

export interface SingleAdRecheckResult {
  adId: string;
  adArchiveId: string;
  previousStatus: "active" | "inactive";
  currentStatus: "active" | "inactive" | "not_found" | "rate_limited" | "error";
  isActive: boolean;
  isArchived: boolean;
  videoRefreshed: boolean;
  thumbnailRefreshed: boolean;
  refreshedVideoUrl?: string | null;
  refreshedThumbnailUrl?: string | null;
  error?: string;
}

export interface RecheckProductLinkedAdsResult {
  success: boolean;
  productId: string;
  productTitle: string | null;
  totalLinkedAds: number;
  checkedCount: number;
  activeCount: number;
  inactiveCount: number;
  notFoundCount: number;
  rateLimitedCount: number;
  errorCount: number;
  refreshedMediaCount: number;
  updatedAds: SingleAdRecheckResult[];
  message: string;
  error?: string;
}

/**
 * Checks and refreshes all linked ads for a given product.
 * Launches a single Playwright instance and inspects each ad archive ID directly.
 * Runs in Trigger.dev Cloud container with $0 Apify credits.
 */
export async function recheckProductLinkedAds(
  options: RecheckProductLinkedAdsOptions
): Promise<RecheckProductLinkedAdsResult> {
  const { productId } = options;

  if (!productId) {
    return {
      success: false,
      productId: "",
      productTitle: null,
      totalLinkedAds: 0,
      checkedCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      notFoundCount: 0,
      rateLimitedCount: 0,
      errorCount: 0,
      refreshedMediaCount: 0,
      updatedAds: [],
      message: "Missing product ID",
      error: "Missing product ID",
    };
  }

  // 1. Fetch target product with strict lean projection (Rule 1: no SELECT *)
  const [product] = await db
    .select({
      id: scrapedProducts.id,
      title: scrapedProducts.title,
    })
    .from(scrapedProducts)
    .where(eq(scrapedProducts.id, productId))
    .limit(1);

  if (!product) {
    return {
      success: false,
      productId,
      productTitle: null,
      totalLinkedAds: 0,
      checkedCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      notFoundCount: 0,
      rateLimitedCount: 0,
      errorCount: 0,
      refreshedMediaCount: 0,
      updatedAds: [],
      message: "Product not found in database",
      error: "Product not found",
    };
  }

  // 2. Fetch linked ads with strict column projection (isolate & truncate heavy columns)
  const linkedAds = await db
    .select({
      id: ads.id,
      adArchiveId: ads.adArchiveId,
      mediaUrls: ads.mediaUrls,
      thumbnailUrl: ads.thumbnailUrl,
      mediaType: ads.mediaType,
      isArchived: ads.isArchived,
      archivedAt: ads.archivedAt,
      lastSeenAt: ads.lastSeenAt,
    })
    .from(ads)
    .where(eq(ads.productId, productId));

  if (linkedAds.length === 0) {
    return {
      success: true,
      productId,
      productTitle: product.title,
      totalLinkedAds: 0,
      checkedCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      notFoundCount: 0,
      rateLimitedCount: 0,
      errorCount: 0,
      refreshedMediaCount: 0,
      updatedAds: [],
      message: "No linked ads found for this product.",
    };
  }

  // Filter ads with valid archive ID, bounded to max 12 ads to keep execution within serverless/Trigger budgets
  const adsToCheck = linkedAds
    .filter((ad) => /^\d+$/.test(ad.adArchiveId?.trim() || ""))
    .sort((a, b) => Number(Boolean(a.isArchived)) - Number(Boolean(b.isArchived)) || a.id.localeCompare(b.id))
    .slice(0, 12);

  const isHeadless = process.env.PLAYWRIGHT_HEADLESS !== "false";
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  let activeCount = 0;
  let inactiveCount = 0;
  let notFoundCount = 0;
  let rateLimitedCount = 0;
  let errorCount = 0;
  let refreshedMediaCount = 0;
  const updatedAds: SingleAdRecheckResult[] = [];
  const now = new Date();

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

    for (const ad of adsToCheck) {
      const archiveId = ad.adArchiveId.trim();
      const previousStatus: "active" | "inactive" = ad.isArchived ? "inactive" : "active";

      let page: Page | null = null;

      try {
        page = await context.newPage();

        const evaluation = await extractSingleAdFromPage(page, archiveId, {
          timeoutMs: parseInt(process.env.PAGE_TIMEOUT || "30000", 10),
          requireExplicitStatus: true,
        });

        if (evaluation.isRateLimited) {
          rateLimitedCount++;
          updatedAds.push({
            adId: ad.id,
            adArchiveId: archiveId,
            previousStatus,
            currentStatus: "rate_limited",
            isActive: !ad.isArchived,
            isArchived: Boolean(ad.isArchived),
            videoRefreshed: false,
            thumbnailRefreshed: false,
            error: "Rate limited or CAPTCHA encountered",
          });
          break;
        }

        if (evaluation.isNotFound) {
          await db.transaction(async (tx) => {
            await tx
              .update(adObservations)
              .set({ isActive: false, observedAt: now })
              .where(eq(adObservations.adId, ad.id));

            await tx
              .update(ads)
              .set({
                isArchived: true,
                archivedAt: ad.archivedAt || now,
                updatedAt: now,
              })
              .where(eq(ads.id, ad.id));
          });
          notFoundCount++;
          inactiveCount++;

          updatedAds.push({
            adId: ad.id,
            adArchiveId: archiveId,
            previousStatus,
            currentStatus: "not_found",
            isActive: false,
            isArchived: true,
            videoRefreshed: false,
            thumbnailRefreshed: false,
          });
        } else {
          if (!evaluation.isActive && !evaluation.isInactive) {
            throw new Error("Meta did not show a clear delivery status for this ad.");
          }
          const isAdActive = evaluation.isActive;

          // Consolidate media safely using deterministic utility
          const consolidated = consolidateRefreshedMedia({
            existingMediaUrls: ad.mediaUrls,
            existingThumbnailUrl: ad.thumbnailUrl,
            existingMediaType: ad.mediaType,
            cardImages: evaluation.cardImages,
            videoSrc: evaluation.videoSrc,
            videoPoster: evaluation.videoPoster,
            hasVideoElement: evaluation.hasVideoElement,
            interceptedVideos: evaluation.interceptedVideos,
            isNotFound: false,
          });

          const resolvedMediaType = resolveRefreshedMediaType({
            existingMediaType: ad.mediaType,
            discoveredVideoUrl: consolidated.discoveredVideoUrl,
            hasVideoElement: evaluation.hasVideoElement,
            updatedMediaUrls: consolidated.updatedMediaUrls,
          });

          // Update adObservations and ads table
          await db.transaction(async (tx) => {
            await tx
              .update(adObservations)
              .set({
                isActive: isAdActive,
                observedAt: now,
              })
              .where(eq(adObservations.adId, ad.id));

            await tx
              .update(ads)
              .set({
                mediaType: resolvedMediaType,
                mediaUrls: consolidated.updatedMediaUrls,
                thumbnailUrl: consolidated.updatedThumbnailUrl,
                updatedAt: now,
                isArchived: !isAdActive,
                archivedAt: isAdActive ? null : (ad.archivedAt || now),
                lastSeenAt: isAdActive ? now : ad.lastSeenAt,
              })
              .where(eq(ads.id, ad.id));
          });

          if (isAdActive) activeCount++;
          else inactiveCount++;
          if (consolidated.videoRefreshed || consolidated.thumbnailRefreshed) {
            refreshedMediaCount++;
          }

          updatedAds.push({
            adId: ad.id,
            adArchiveId: archiveId,
            previousStatus,
            currentStatus: isAdActive ? "active" : "inactive",
            isActive: isAdActive,
            isArchived: !isAdActive,
            videoRefreshed: consolidated.videoRefreshed,
            thumbnailRefreshed: consolidated.thumbnailRefreshed,
            refreshedVideoUrl: consolidated.discoveredVideoUrl,
            refreshedThumbnailUrl: consolidated.discoveredThumbnailUrl,
          });
        }
      } catch (singleErr: any) {
        errorCount++;
        updatedAds.push({
          adId: ad.id,
          adArchiveId: archiveId,
          previousStatus,
          currentStatus: "error",
          isActive: !ad.isArchived,
          isArchived: Boolean(ad.isArchived),
          videoRefreshed: false,
          thumbnailRefreshed: false,
          error: singleErr?.message || "Inspection error",
        });
      } finally {
        if (page && !page.isClosed()) {
          await page.close().catch(() => {});
        }
      }

      // Small throttling delay between ads to prevent Meta blocks
      await new Promise((resolve) => setTimeout(resolve, 800));
    }

    // Touch product updatedAt
    await db
      .update(scrapedProducts)
      .set({ updatedAt: now })
      .where(eq(scrapedProducts.id, productId))
      .catch(() => {});

    // Invalidate product & ad caches (Upstash Redis)
    await Promise.allSettled([
      deleteByPrefix("cache:spy_ads:"),
      deleteByPrefix(`cache:product:${productId}`),
      deleteByPrefix("cache:products:"),
      deleteByPrefix("cache:fresh_winners:"),
      deleteByPrefix("cache:stats:"),
    ]);

    const verifiedCount = activeCount + inactiveCount;
    const unverifiedCount = linkedAds.length - verifiedCount;
    const message = `Verified ${verifiedCount} of ${linkedAds.length} linked ads (${activeCount} active, ${inactiveCount} inactive).`;
    return {
      success: verifiedCount > 0,
      productId,
      productTitle: product.title,
      totalLinkedAds: linkedAds.length,
      checkedCount: updatedAds.length,
      activeCount,
      inactiveCount,
      notFoundCount,
      rateLimitedCount,
      errorCount,
      refreshedMediaCount,
      updatedAds,
      message: unverifiedCount ? `${message} ${unverifiedCount} could not be verified in this run.` : message,
      error: verifiedCount === 0 ? updatedAds.find((ad) => ad.error)?.error ?? "No linked ads could be verified." : undefined,
    };
  } catch (err: any) {
    console.error(`[Recheck Product Linked Ads Error for ${productId}]:`, err);
    return {
      success: false,
      productId,
      productTitle: product.title,
      totalLinkedAds: linkedAds.length,
      checkedCount: updatedAds.length,
      activeCount,
      inactiveCount,
      notFoundCount,
      rateLimitedCount,
      errorCount,
      refreshedMediaCount,
      updatedAds,
      message: err?.message || "Failed to recheck product linked ads",
      error: err?.message || "Execution failure",
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

