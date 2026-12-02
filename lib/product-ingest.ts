import { db } from "@/db";
import { ads, scrapedProducts, trackedPages, brandDomains, adObservations, workspaces, queue } from "@/db/schema";
import { eq, sql, and, or, isNull, inArray } from "drizzle-orm";
import { getActiveWorkspace } from "@/lib/workspace-server";
import { normalizeProductUrl, extractProductFromUrl, isCategoryUrl } from "@/lib/firecrawl";
import type { ExtractedProductData } from "@/types";
import { generateUrlSearchVariants } from "@/lib/product-url-matcher";
import { getCleanDomain, isValidPageId } from "@/lib/utils";
import {
  extractTunisianPhoneNumbers,
  extractWhatsAppNumbers,
  extractMetaPixelIds,
  detectStorePlatform,
  extractDeliveryInfo,
} from "@/lib/network-extractor";
import { formatPrice, formatDelivery } from "@/lib/format-price";
import { classifyProductWithJev } from "@/lib/typesafe-jev";
import { validateAndGatekeepProduct, resolveEffectiveScrapeStatus, isGeoBlockedOrForbiddenError } from "@/lib/product-validator";
import { classifyProductOffline } from "@/lib/product-classifier";
import { detectExtractionDoubt, resolvePriceDoubtWithJev } from "@/lib/doubt-detector";
import { enhanceProductWithJev } from "@/lib/product-enhancer";
import { isQStashConfigured, enqueueProductScrape } from "@/lib/qstash";
import { tasks } from "@trigger.dev/sdk";
import { broadcastCatalogInflow } from "@/lib/realtime-scan";
import { deleteByPrefix, invalidateWorkspaceEntities } from "@/lib/cache-service";

/**
 * Generates lowercase base URLs (no query string, no trailing slash) across
 * http/https and www/non-www so SPLIT_PART(..., '?', 1) matches use expression indexes.
 */
export function buildHostNormalizedBaseVariants(rawUrl: string): string[] {
  const clean = rawUrl.trim().replace(/\/+$/, "");
  if (!clean) return [];
  const variants = new Set<string>([clean.toLowerCase()]);
  try {
    const parsed = new URL(clean.match(/^https?:\/\//i) ? clean : `https://${clean}`);
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const hostNoWww = parsed.hostname.toLowerCase().replace(/^www\./i, "");
    for (const proto of ["https:", "http:"]) {
      for (const host of [hostNoWww, `www.${hostNoWww}`]) {
        variants.add(`${proto}//${host}${basePath}`);
      }
    }
  } catch {}
  return Array.from(variants);
}

/**
 * Builds an indexed Drizzle WHERE predicate linking unlinked ads matching any
 * protocol, www-prefix, or tracking/variant query parameter form of a product URL.
 */
export function buildProductAdLinkWhere(canonicalUrl: string, searchVariants: string[]) {
  const cleanBaseVariants = buildHostNormalizedBaseVariants(canonicalUrl);
  const predicates = [];
  if (searchVariants.length > 0) {
    predicates.push(inArray(ads.linkUrl, searchVariants));
  }
  if (cleanBaseVariants.length > 0) {
    predicates.push(
      inArray(
        sql`LOWER(TRIM(TRAILING '/' FROM SPLIT_PART(${ads.linkUrl}, '?', 1)))`,
        cleanBaseVariants
      )
    );
  }
  return predicates.length === 1 ? predicates[0] : or(...predicates);
}

export function isTriggerDevConfigured(): boolean {
  return Boolean(process.env.TRIGGER_SECRET_KEY);
}

// In-flight URL scrape deduplication map to prevent redundant concurrent Firecrawl requests
const inFlightScrapes = new Map<string, Promise<any>>();

// Concurrency limiter for background auto-scraping (max 3 concurrent scrapes)
const MAX_CONCURRENT_AUTO_SCRAPES = 3;
let activeScrapesCount = 0;
let totalDrainedCount = 0;
const scrapeQueue: Array<() => Promise<void>> = [];
const drainListeners: Array<() => void> = [];

function checkDrainNotification() {
  if (activeScrapesCount === 0 && scrapeQueue.length === 0) {
    while (drainListeners.length > 0) {
      const listener = drainListeners.shift();
      listener?.();
    }
  }
}

function processNextScrape() {
  if (activeScrapesCount >= MAX_CONCURRENT_AUTO_SCRAPES || scrapeQueue.length === 0) {
    checkDrainNotification();
    return;
  }
  const nextTask = scrapeQueue.shift();
  if (nextTask) {
    activeScrapesCount++;
    nextTask().finally(() => {
      activeScrapesCount--;
      totalDrainedCount++;
      processNextScrape();
      checkDrainNotification();
    });
  }
}

function queueBackgroundScrape(task: () => Promise<void>) {
  scrapeQueue.push(task);
  processNextScrape();
}

/**
 * Awaits until all queued background product scrapes complete or until the timeout is reached.
 * When Trigger.dev, runner batching, or QStash is active, scrapes are durably managed in the cloud without stalling serverless requests.
 */
export async function waitForScrapeQueueDrain(timeoutMs: number = 45000): Promise<{ drained: number; remaining: number }> {
  if (isTriggerDevConfigured() || process.env.DISABLE_CLOUD_SCRAPER === "true" || isQStashConfigured()) {
    return { drained: totalDrainedCount, remaining: 0 };
  }

  if (activeScrapesCount === 0 && scrapeQueue.length === 0) {
    return { drained: totalDrainedCount, remaining: 0 };
  }

  return new Promise((resolve) => {
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ drained: totalDrainedCount, remaining: activeScrapesCount + scrapeQueue.length });
      }
    }, timeoutMs);

    drainListeners.push(() => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve({ drained: totalDrainedCount, remaining: 0 });
      }
    });
  });
}

/**
 * Normalizes, deduplicates, and automatically enriches product landing page URLs.
 * 1. Resolves Facebook redirect shims and strips UTM tracking parameters.
 * 2. Checks if product already exists in scrapedProducts (instant link, $0 cost).
 * 3. If new, creates a pending scrapedProduct record and triggers background Firecrawl extraction.
 */
export async function linkAndAutoScrapeProduct({
  adId,
  linkUrl,
  pageId,
  adCopy,
  workspaceId,
}: {
  adId?: string;
  linkUrl: string | null | undefined;
  pageId?: string | null;
  adCopy?: string | null;
  workspaceId?: string | null;
}): Promise<{ productId: string | null; isNew: boolean }> {
  if (!linkUrl) return { productId: null, isNew: false };

  const normalizedUrl = normalizeProductUrl(linkUrl);
  if (!normalizedUrl) return { productId: null, isNew: false };

  // Never scrape category or collection listing URLs
  if (isCategoryUrl(linkUrl) || isCategoryUrl(normalizedUrl)) {
    return { productId: null, isNew: false };
  }

  // Skip pure social media profile links
  const socialDomains = [
    "facebook.com",
    "instagram.com",
    "wa.me",
    "api.whatsapp.com",
    "m.me",
    "tiktok.com",
    "twitter.com",
    "x.com",
    "youtube.com",
    "t.me",
  ];
  const domain = getCleanDomain(normalizedUrl) || "";
  if (!domain || socialDomains.some((d) => domain.includes(d))) {
    return { productId: null, isNew: false };
  }

  try {
    // Resolve workspace and brand domain hierarchy
    let resolvedWorkspaceId = workspaceId;
    let resolvedBrandDomainId: string | null = null;

    let cleanPageId = isValidPageId(pageId) ? (pageId as string) : null;

    if (!cleanPageId && adId) {
      const adRec = await db.query.ads.findFirst({
        where: eq(ads.id, adId),
        columns: { pageId: true },
      });
      if (adRec?.pageId && isValidPageId(adRec.pageId)) {
        cleanPageId = adRec.pageId;
      }
    }

    if (!cleanPageId && domain) {
      const pageRec = await db.query.trackedPages.findFirst({
        where: or(
          sql`lower(${trackedPages.canonicalDomain}) = ${domain.toLowerCase()}`,
          sql`lower(${trackedPages.landingPage}) = ${domain.toLowerCase()}`
        ),
        columns: { pageId: true, brandDomainId: true, workspaceId: true },
      });
      if (pageRec?.pageId && isValidPageId(pageRec.pageId)) {
        cleanPageId = pageRec.pageId;
      }
      if (pageRec?.brandDomainId && !resolvedBrandDomainId) {
        resolvedBrandDomainId = pageRec.brandDomainId;
      }
      if (pageRec?.workspaceId && !resolvedWorkspaceId) {
        resolvedWorkspaceId = pageRec.workspaceId;
      }
    }

    if (cleanPageId) {
      const pageRec = await db.query.trackedPages.findFirst({
        where: eq(trackedPages.pageId, cleanPageId),
        columns: { workspaceId: true, brandDomainId: true },
      });
      if (pageRec?.workspaceId && !resolvedWorkspaceId) {
        resolvedWorkspaceId = pageRec.workspaceId;
      }
      if (pageRec?.brandDomainId) {
        resolvedBrandDomainId = pageRec.brandDomainId;
      }
    }

    if (domain) {
      const bd = await db.query.brandDomains.findFirst({
        where: sql`lower(${brandDomains.domain}) = ${domain.toLowerCase()}`,
        columns: { id: true, workspaceId: true },
      });
      if (bd) {
        if (!resolvedBrandDomainId) resolvedBrandDomainId = bd.id;
        if (!resolvedWorkspaceId && bd.workspaceId) resolvedWorkspaceId = bd.workspaceId;
      }
    }

    if (!resolvedWorkspaceId && adId) {
      const adObs = await db
        .select({
          workspaceId: trackedPages.workspaceId,
          brandDomainId: trackedPages.brandDomainId,
        })
        .from(adObservations)
        .innerJoin(trackedPages, eq(adObservations.trackedPageId, trackedPages.id))
        .where(eq(adObservations.adId, adId))
        .limit(1);

      if (adObs.length > 0 && adObs[0].workspaceId) {
        resolvedWorkspaceId = adObs[0].workspaceId;
        if (!resolvedBrandDomainId && adObs[0].brandDomainId) {
          resolvedBrandDomainId = adObs[0].brandDomainId;
        }
      }
    }

    if (!resolvedWorkspaceId) {
      const activeWs = await getActiveWorkspace();
      resolvedWorkspaceId = activeWs.id;
    }

    // 1. Check if product already exists in scrapedProducts table
    const searchVariants = generateUrlSearchVariants(linkUrl);
    const existing = await db
      .select({
        id: scrapedProducts.id,
        workspaceId: scrapedProducts.workspaceId,
        brandDomainId: scrapedProducts.brandDomainId,
        pageId: scrapedProducts.pageId,
        scrapeStatus: scrapedProducts.scrapeStatus,
        lastScrapedAt: scrapedProducts.lastScrapedAt,
      })
      .from(scrapedProducts)
      .where(inArray(scrapedProducts.url, searchVariants))
      .limit(1);

    if (existing.length > 0) {
      const prod = existing[0];
      // If user deleted or ignored this product, do not resurrect or link it
      if (prod.scrapeStatus === "deleted" || prod.scrapeStatus === "ignored") {
        return { productId: null, isNew: false };
      }

      const prodId = prod.id;

      // Reconcile and fix workspaceId / brandDomainId / pageId if missing or mismatched
      const updates: any = {};
      if (resolvedWorkspaceId && prod.workspaceId !== resolvedWorkspaceId) {
        updates.workspaceId = resolvedWorkspaceId;
      }
      if (resolvedBrandDomainId && prod.brandDomainId !== resolvedBrandDomainId) {
        updates.brandDomainId = resolvedBrandDomainId;
      }
      if (isValidPageId(pageId) && !prod.pageId) {
        updates.pageId = pageId;
      }

      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date();
        await db
          .update(scrapedProducts)
          .set(updates)
          .where(eq(scrapedProducts.id, prodId));
      }

      // Link ad and sibling unlinked ads to existing product record immediately
      if (adId) {
        await db
          .update(ads)
          .set({ productId: prodId, updatedAt: new Date() })
          .where(eq(ads.id, adId));
      }
      if (searchVariants.length > 0) {
        const cleanNorm = normalizedUrl.replace(/\/+$/, "");
        await db
          .update(ads)
          .set({ productId: prodId, updatedAt: new Date() })
          .where(and(isNull(ads.productId), buildProductAdLinkWhere(cleanNorm, searchVariants)));
      }
      return { productId: prodId, isNew: false };
    }

    // 2. Insert new pending product entry
    const now = new Date();

    const [newProduct] = await db
      .insert(scrapedProducts)
      .values({
        url: normalizedUrl,
        domain: domain || null,
        pageId: isValidPageId(pageId) ? pageId : null,
        workspaceId: resolvedWorkspaceId,
        brandDomainId: resolvedBrandDomainId || null,
        title: domain || "Product",
        scrapeStatus: "pending",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: scrapedProducts.id });

    const targetProductId = newProduct?.id;

    if (targetProductId && newProduct) {
      // Real-time catalog inflow telemetry (Method A: zero DB query overhead)
      broadcastCatalogInflow({
        workspaceId: resolvedWorkspaceId,
        productId: targetProductId,
        isNewProduct: true,
        domain: domain || null,
        timestamp: Date.now(),
      }).catch(() => { });
    }

    if (!targetProductId) {
      // Handled conflict: Fetch existing ID
      const recheck = await db
        .select({ id: scrapedProducts.id, workspaceId: scrapedProducts.workspaceId })
        .from(scrapedProducts)
        .where(eq(scrapedProducts.url, normalizedUrl))
        .limit(1);
      const prodId = recheck[0]?.id || null;

      if (prodId && resolvedWorkspaceId && recheck[0]?.workspaceId !== resolvedWorkspaceId) {
        await db
          .update(scrapedProducts)
          .set({ workspaceId: resolvedWorkspaceId, brandDomainId: resolvedBrandDomainId || undefined, updatedAt: now })
          .where(eq(scrapedProducts.id, prodId));
      }

      if (adId && prodId) {
        await db
          .update(ads)
          .set({ productId: prodId, updatedAt: now })
          .where(eq(ads.id, adId));
      }
      if (prodId && searchVariants.length > 0) {
        await db
          .update(ads)
          .set({ productId: prodId, updatedAt: now })
          .where(and(isNull(ads.productId), inArray(ads.linkUrl, searchVariants)));
      }
      return { productId: prodId, isNew: false };
    }

    // Link ad and sibling unlinked ads to newly created product record
    if (adId && targetProductId) {
      await db
        .update(ads)
        .set({ productId: targetProductId, updatedAt: now })
        .where(eq(ads.id, adId));
    }
    if (targetProductId && searchVariants.length > 0) {
      const cleanNorm = normalizedUrl.replace(/\/+$/, "");
      await db
        .update(ads)
        .set({ productId: targetProductId, updatedAt: now })
        .where(and(isNull(ads.productId), buildProductAdLinkWhere(cleanNorm, searchVariants)));
    }

    // Insert into PostgreSQL durable queue for background worker (Task 2.1)
    let targetTrackedPageUuid: string | null = null;
    if (isValidPageId(pageId)) {
      try {
        const pageRec = await db.query.trackedPages.findFirst({
          where: eq(trackedPages.pageId, String(pageId)),
          columns: { id: true },
        });
        if (pageRec) targetTrackedPageUuid = pageRec.id;
      } catch { }
    }

    try {
      await db
        .insert(queue)
        .values({
          trackedPageId: targetTrackedPageUuid,
          jobType: "product_scrape",
          status: "pending",
          priority: 5,
          failureReason: `product:${targetProductId}`,
          workspaceId: resolvedWorkspaceId,
        })
        .onConflictDoNothing();
    } catch (queueErr) {
      console.warn(`[Product Ingest] Non-fatal queue insertion warning:`, queueErr);
    }

    // 3. Queue asynchronous background scraping (Non-blocking)
    if (process.env.DISABLE_CLOUD_SCRAPER === "true") {
      // Runner batch mode (e.g. GitHub Actions Step 1): Keep status as 'pending' for Step 2 follow-up
      return { productId: targetProductId, isNew: true };
    }

    if (isTriggerDevConfigured()) {
      // Offload to Trigger.dev medium-1x task in the cloud (~50ms non-blocking dispatch)
      tasks
        .trigger("extract-product", {
          url: normalizedUrl,
          productId: targetProductId,
          pageId: cleanPageId,
          adId,
          adCopy,
          workspaceId: resolvedWorkspaceId,
        })
        .catch((err) => {
          console.warn("[Product Ingest] Trigger.dev enqueue notice:", err?.message || err);
        });
    } else if (isQStashConfigured()) {
      // Offload to QStash serverless queue with max parallelism = 2 and automatic retries
      enqueueProductScrape({
        url: normalizedUrl,
        productId: targetProductId,
        pageId: cleanPageId,
        adId,
        workspaceId: resolvedWorkspaceId,
      }).catch((err) => {
        console.warn("[Product Ingest] QStash enqueue notice:", err?.message || err);
      });
    } else {
      // Fallback to in-process memory queue when QStash is not configured
      queueBackgroundScrape(async () => {
        // Check if already in-flight
        if (inFlightScrapes.has(normalizedUrl)) {
          await inFlightScrapes.get(normalizedUrl);
          return;
        }

        const scrapePromise = processProductExtraction(targetProductId, normalizedUrl, {
          workspaceId: resolvedWorkspaceId,
          pageId: cleanPageId,
          adCopy,
        }).finally(() => {
          inFlightScrapes.delete(normalizedUrl);
        });

        inFlightScrapes.set(normalizedUrl, scrapePromise);
        await scrapePromise;
      });
    }

    return { productId: targetProductId, isNew: true };
  } catch (err: any) {
    console.error(`[Product Ingest] Error linking product for URL "${normalizedUrl}":`, err?.message || err);
    return { productId: null, isNew: false };
  }
}

/**
 * Executes full product extraction, AI classification, price refereeing, and exact canonical ad linking.
 * Can be called immediately in background or by the worker durable queue.
 */
export async function processProductExtraction(
  productId: string,
  normalizedUrl: string,
  options?: {
    workspaceId?: string | null;
    adCopy?: string | null;
    pageId?: string | null;
    browserScraperFallback?: (url: string) => Promise<{
      success: boolean;
      data?: ExtractedProductData;
      rawHtml?: string;
      engine?: string;
    }>;
  }
): Promise<{ success: boolean; status: string; error?: string }> {
  try {
    // Never scrape category or collection listing pages
    if (isCategoryUrl(normalizedUrl)) {
      console.log(`[Auto-Scraper] Excluding category URL: ${normalizedUrl}`);
      await db
        .update(scrapedProducts)
        .set({
          scrapeStatus: "ignored",
          failureReason: "Category URL ignored - not a product page",
          lastScrapedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(scrapedProducts.id, productId));
      return { success: false, status: "ignored", error: "Category URL excluded" };
    }

    // 1. Atomic claim check: ensure another worker or process is not already extracting this product
    const claimed = await db
      .update(scrapedProducts)
      .set({ scrapeStatus: "scraping", updatedAt: new Date() })
      .where(
        and(
          eq(scrapedProducts.id, productId),
          sql`${scrapedProducts.scrapeStatus} NOT IN ('scraping', 'success', 'ignored')`
        )
      )
      .returning({ id: scrapedProducts.id });

    if (!claimed || claimed.length === 0) {
      console.log(`[Auto-Scraper] Product ${productId} is already scraping or completed. Skipping duplicate execution.`);
      return { success: true, status: "already_claimed" };
    }

    console.log(`[Auto-Scraper] Starting product extraction: ${normalizedUrl}`);

    // Resolve workspace default currency dynamically
    let fallbackCurrency = "TND";
    let fallbackCurrencySymbol = "DT";
    if (options?.workspaceId) {
      try {
        const ws = await db.query.workspaces.findFirst({
          where: eq(workspaces.id, options.workspaceId),
          columns: { currency: true, currencySymbol: true },
        });
        if (ws?.currency) fallbackCurrency = ws.currency;
        if (ws?.currencySymbol) fallbackCurrencySymbol = ws.currencySymbol;
      } catch { }
    }

    const extractionResult = await extractProductFromUrl(normalizedUrl, {
      defaultCurrency: fallbackCurrency,
      defaultCurrencySymbol: fallbackCurrencySymbol,
      browserScraperFallback: options?.browserScraperFallback,
    });

    if (!extractionResult.success || !extractionResult.data) {
      const isDead = extractionResult.error?.includes("[Dead link]") || extractionResult.error?.includes("404");
      const isGeo403 = isGeoBlockedOrForbiddenError(extractionResult.error);

      if (isGeo403) {
        const fallbackReason = `[Geo 403 Forbidden] ${extractionResult.error || "Blocked by cloud geo/firewall"} - Queued for local worker residential fallback`;
        console.warn(
          `[Auto-Scraper] 🛡️ Geo 403 / Forbidden detected for product ${productId} (${normalizedUrl}). Routing strictly to local worker fallback...`
        );

        await db
          .update(scrapedProducts)
          .set({
            rawExtract: null,
            scrapeStatus: "pending",
            failureReason: fallbackReason,
            lastScrapedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(scrapedProducts.id, productId));

        // Enqueue high-priority fallback task for local worker (priority 9)
        try {
          let targetTrackedPageUuid: string | null = null;
          if (isValidPageId(options?.pageId)) {
            const pageRec = await db.query.trackedPages.findFirst({
              where: eq(trackedPages.pageId, String(options!.pageId)),
              columns: { id: true },
            });
            if (pageRec) targetTrackedPageUuid = pageRec.id;
          }

          await db
            .insert(queue)
            .values({
              trackedPageId: targetTrackedPageUuid,
              jobType: "product_scrape",
              status: "pending",
              priority: 9,
              failureReason: `product:${productId}`,
              workspaceId: options?.workspaceId || null,
            })
            .onConflictDoNothing();
        } catch (queueErr) {
          console.warn("[Auto-Scraper] Failed to insert 403 fallback into queue:", queueErr);
        }

        return {
          success: false,
          status: "pending",
          error: fallbackReason,
        };
      }

      await db
        .update(scrapedProducts)
        .set({
          rawExtract: null,
          scrapeStatus: isDead ? "ignored" : "failed",
          failureReason: extractionResult.error || "Extraction failed",
          lastScrapedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(scrapedProducts.id, productId));
      return { success: false, status: isDead ? "ignored" : "failed", error: extractionResult.error };
    }

    const extracted = extractionResult.data;
    const rawHtml =
      extractionResult.raw?.html ||
      extractionResult.raw?.data?.html ||
      extractionResult.raw?.rawHtml ||
      "";

    const finalEffectiveUrl = extracted.resolved_url || normalizedUrl;
    const resolvedDomain = getCleanDomain(finalEffectiveUrl);

    // Hybrid 0-Credit Noise Gatekeeper: drop policy, cart, legal, or non-product pages
    const gateCheck = await validateAndGatekeepProduct({
      url: finalEffectiveUrl,
      title: extracted.title,
      rawPrice: extracted.current_price,
      mainImageUrl: extracted.main_image_url,
      html: rawHtml,
    });

    if (!gateCheck.isProduct) {
      console.log(
        `[Auto-Scraper Gatekeeper] Dropped non-product page: "${extracted.title || finalEffectiveUrl}" (${gateCheck.reason})`
      );
      await db
        .update(scrapedProducts)
        .set({
          rawExtract: null,
          domain: resolvedDomain || undefined,
          title: extracted.title || normalizedUrl,
          scrapeStatus: gateCheck.status,
          failureReason: gateCheck.reason || "Non-product item filtered by gatekeeper",
          lastScrapedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(scrapedProducts.id, productId));
      return { success: true, status: gateCheck.status };
    }

    const phoneNumbers = extractTunisianPhoneNumbers(rawHtml);
    const whatsappNumbers = extractWhatsAppNumbers(rawHtml);
    const metaPixelIds = extractMetaPixelIds(rawHtml);
    const storePlatform = detectStorePlatform(rawHtml, finalEffectiveUrl);
    const deliveryInfo = extractDeliveryInfo(
      rawHtml,
      extracted.delivery_cost,
      extracted.all_offers,
      fallbackCurrencySymbol
    );
    const deliveryCost = deliveryInfo?.label ? formatDelivery(deliveryInfo.label, fallbackCurrencySymbol) : null;

    // Enhance product with TypeSafe Jev Decision Engine (currency hygiene, price referee, slug recovery, niche)
    const enhanced = await enhanceProductWithJev({
      title: extracted.title,
      currentPrice: extracted.current_price,
      originalPrice: extracted.original_price,
      url: finalEffectiveUrl,
      domain: resolvedDomain,
      adText: options?.adCopy || null,
      html: rawHtml,
      markdown: extractionResult.raw?.markdown,
      fallbackCurrencySymbol,
    });

    const { status: effectiveStatus, reason: effectiveReason } = resolveEffectiveScrapeStatus(
      gateCheck,
      enhanced
    );

    const formattedOffers = (extracted.all_offers || []).map((offer) => ({
      tierName: offer.tier_name,
      price: offer.price ? formatPrice(offer.price, fallbackCurrencySymbol) : offer.price,
      savings: offer.savings,
    }));

    const effectiveCurrency = extracted.currency || fallbackCurrency;

    const isZeroPrice =
      !enhanced.currentPrice ||
      /^0(\.0+)?\s*(dt|dh|mad|tnd|usd|eur|dinar)?$/i.test(enhanced.currentPrice.trim()) ||
      enhanced.currentPrice.trim() === "0";

    const effectivePrice = !isZeroPrice ? enhanced.currentPrice : null;
    const effectiveOriginalPrice = enhanced.originalPrice;
    const effectiveTitle = enhanced.title || extracted.title;

    const isOutOfStock =
      /rupture\s*de\s*stock|out\s*of\s*stock|actuellement\s*en\s*rupture|غير\s*متوفر|نفذت\s*الكمية/i.test(
        rawHtml
      );
    const isForeignPrice = Boolean(
      effectivePrice && /(?:\$|€|£|¥|\b(?:USD|EUR|GBP)\b)/i.test(effectivePrice)
    );

    let finalScrapeStatus = isOutOfStock && !effectivePrice ? "failed" : effectiveStatus;
    let finalFailureReason = isOutOfStock && !effectivePrice
      ? "Produit en rupture de stock sur le site web"
      : effectiveReason;

    if (isForeignPrice) {
      finalScrapeStatus = "needs_review";
      finalFailureReason = `Foreign currency detected (${effectivePrice}) - Queued for local worker residential validation`;
    }

    // Resolve pageId and brandDomainId if not already set on product
    let resolvedPageId = isValidPageId(options?.pageId) ? (options!.pageId as string) : null;
    let resolvedBrandDomainId: string | null = null;

    if (!resolvedPageId && productId) {
      const existingProd = await db.query.scrapedProducts.findFirst({
        where: eq(scrapedProducts.id, productId),
        columns: { pageId: true, brandDomainId: true },
      });
      if (existingProd?.pageId && isValidPageId(existingProd.pageId)) {
        resolvedPageId = existingProd.pageId;
      }
      if (existingProd?.brandDomainId) {
        resolvedBrandDomainId = existingProd.brandDomainId;
      }
    }

    if (!resolvedPageId) {
      const cleanNorm = normalizedUrl.replace(/\/+$/, "");
      const matchingAd = await db.query.ads.findFirst({
        where: or(
          eq(ads.productId, productId),
          eq(ads.linkUrl, normalizedUrl),
          eq(ads.linkUrl, cleanNorm),
          sql`LOWER(TRIM(TRAILING '/' FROM SPLIT_PART(${ads.linkUrl}, '?', 1))) = LOWER(${cleanNorm})`
        ),
        columns: { pageId: true },
      });
      if (matchingAd?.pageId && isValidPageId(matchingAd.pageId)) {
        resolvedPageId = matchingAd.pageId;
      }
    }

    if (resolvedDomain) {
      if (!resolvedBrandDomainId) {
        const bd = await db.query.brandDomains.findFirst({
          where: sql`lower(${brandDomains.domain}) = ${resolvedDomain.toLowerCase()}`,
          columns: { id: true },
        });
        if (bd) resolvedBrandDomainId = bd.id;
      }

      if (!resolvedPageId) {
        const trackedByDomain = await db.query.trackedPages.findFirst({
          where: or(
            sql`lower(${trackedPages.canonicalDomain}) = ${resolvedDomain.toLowerCase()}`,
            sql`lower(${trackedPages.landingPage}) = ${resolvedDomain.toLowerCase()}`
          ),
          columns: { pageId: true, brandDomainId: true },
        });
        if (trackedByDomain?.pageId && isValidPageId(trackedByDomain.pageId)) {
          resolvedPageId = trackedByDomain.pageId;
          if (trackedByDomain.brandDomainId && !resolvedBrandDomainId) {
            resolvedBrandDomainId = trackedByDomain.brandDomainId;
          }
        }
      }
    }

    const updateTime = new Date();
    await db
      .update(scrapedProducts)
      .set({
        domain: resolvedDomain || undefined,
        ...(resolvedPageId ? { pageId: resolvedPageId } : {}),
        ...(resolvedBrandDomainId ? { brandDomainId: resolvedBrandDomainId } : {}),
        title: effectiveTitle,
        currentPrice: effectivePrice,
        originalPrice: effectiveOriginalPrice,
        currency: effectiveCurrency,
        discountOrOffer: extracted.discount_or_offer || null,
        mainImageUrl: extracted.main_image_url || null,
        galleryImages: extracted.gallery_images || [],
        allOffers: formattedOffers.length > 0 ? formattedOffers : null,
        phoneNumbers: phoneNumbers.length > 0 ? phoneNumbers : null,
        whatsappNumbers: whatsappNumbers.length > 0 ? whatsappNumbers : null,
        metaPixelIds: metaPixelIds.length > 0 ? metaPixelIds : null,
        storePlatform: storePlatform || "other",
        deliveryCost: deliveryCost || null,
        category: enhanced.category,
        subCategory: enhanced.subCategory,
        targetAudience: enhanced.targetAudience,
        rawExtract: extractionResult.raw || null,
        scrapeStatus: finalScrapeStatus,
        failureReason: finalFailureReason || null,
        lastScrapedAt: updateTime,
        updatedAt: updateTime,
      })
      .where(eq(scrapedProducts.id, productId));

    // Broadcast real-time catalog offer enrichment (Method A: zero DB query overhead)
    if (extracted.discount_or_offer) {
      broadcastCatalogInflow({
        workspaceId: options?.workspaceId || null,
        productId,
        hasOffer: true,
        domain: resolvedDomain || null,
        storePlatform: storePlatform || null,
        timestamp: Date.now(),
      }).catch(() => { });
    }

    // When foreign currency is captured in cloud, enqueue for local worker residential validation
    if (isForeignPrice) {
      try {
        await db
          .insert(queue)
          .values({
            jobType: "product_scrape",
            status: "pending",
            priority: 8,
            failureReason: `product:${productId}`,
            workspaceId: options?.workspaceId || null,
          })
          .onConflictDoNothing();
      } catch (queueErr) {
        console.warn("[Product Ingest] Non-fatal queue insertion warning:", queueErr);
      }
    }

    // Task 3.1: Canonical normalized URL linking (handles protocol, www, UTMs, & variants)
    const cleanNormUrl = normalizedUrl.replace(/\/+$/, "");
    const searchVariants = generateUrlSearchVariants(normalizedUrl);
    await db
      .update(ads)
      .set({ productId, updatedAt: updateTime })
      .where(and(isNull(ads.productId), buildProductAdLinkWhere(cleanNormUrl, searchVariants)));

    // Invalidate workspace/brand caches so UI sees freshly scraped product & newly linked ads immediately
    const cacheWorkspaceId = options?.workspaceId || null;
    if (cacheWorkspaceId) {
      await Promise.allSettled([
        invalidateWorkspaceEntities(cacheWorkspaceId, ["products", "spy_ads", "pages", "dashboard:overview"]),
        deleteByPrefix("cache:spy_ads:"),
        ...(resolvedPageId ? [deleteByPrefix(`cache:brand:${cacheWorkspaceId}:${resolvedPageId.toLowerCase()}:`)] : []),
        ...(resolvedDomain ? [deleteByPrefix(`cache:brand:${cacheWorkspaceId}:${resolvedDomain.toLowerCase()}:`)] : []),
      ]);
    } else {
      deleteByPrefix("cache:spy_ads:").catch(() => {});
    }

    // Persist official store logo to brand domains and tracked pages
    const storeLogoUrl = extracted.store_logo_url;
    if (storeLogoUrl && resolvedDomain) {
      try {
        await db
          .update(brandDomains)
          .set({ profilePicUrl: storeLogoUrl, updatedAt: updateTime })
          .where(
            and(
              eq(brandDomains.domain, resolvedDomain),
              or(
                isNull(brandDomains.profilePicUrl),
                eq(brandDomains.profilePicUrl, ""),
                sql`${brandDomains.profilePicUrl} LIKE '%fbcdn.net%'`,
                sql`${brandDomains.profilePicUrl} LIKE '%facebook.com%'`
              )
            )
          );
      } catch (logoErr) {
        console.warn("[Auto-Scraper] Non-fatal brandDomain logo update warning:", logoErr);
      }

      try {
        await db
          .update(trackedPages)
          .set({ profilePicUrl: storeLogoUrl, updatedAt: updateTime })
          .where(
            and(
              or(
                eq(trackedPages.canonicalDomain, resolvedDomain),
                sql`LOWER(${trackedPages.landingPage}) LIKE ${'%' + resolvedDomain.toLowerCase() + '%'}`
              ),
              or(
                isNull(trackedPages.profilePicUrl),
                eq(trackedPages.profilePicUrl, ""),
                sql`${trackedPages.profilePicUrl} LIKE '%fbcdn.net%'`,
                sql`${trackedPages.profilePicUrl} LIKE '%facebook.com%'`
              )
            )
          );
      } catch (logoErr) {
        console.warn("[Auto-Scraper] Non-fatal trackedPages logo update warning:", logoErr);
      }
    }

    // Complete any pending queue jobs for this product
    await db
      .update(queue)
      .set({ status: "completed", finishedAt: updateTime })
      .where(
        and(
          eq(queue.jobType, "product_scrape"),
          eq(queue.status, "pending"),
          eq(queue.failureReason, `product:${productId}`)
        )
      )
      .catch(() => { });

    console.log(`[Auto-Scraper] Successfully extracted: "${extracted.title || normalizedUrl}" (${extracted.current_price || "N/A"})`);
    return { success: true, status: "success" };
  } catch (scrapeErr: any) {
    console.error(`[Auto-Scraper] Failed to extract product ${normalizedUrl}:`, scrapeErr?.message || scrapeErr);
    await db
      .update(scrapedProducts)
      .set({
        rawExtract: null,
        scrapeStatus: "failed",
        failureReason: scrapeErr?.message || "Background extraction error",
        updatedAt: new Date(),
      })
      .where(eq(scrapedProducts.id, productId));
    return { success: false, status: "failed", error: scrapeErr?.message };
  }
}

/**
 * Batch processes an array of ads to extract, deduplicate, and auto-scrape all unique product landing pages.
 */
export async function bulkLinkAndAutoScrapeProducts(
  adsToProcess: Array<{
    id: string;
    linkUrl: string | null | undefined;
    pageId?: string | null;
    caption?: string | null;
    workspaceId?: string | null;
  }>,
  batchWorkspaceId?: string | null
) {
  if (!adsToProcess || adsToProcess.length === 0) return { linked: 0, newProducts: 0 };

  let linkedCount = 0;
  let newProductsCount = 0;

  for (const item of adsToProcess) {
    if (!item.linkUrl) continue;
    try {
      const res = await linkAndAutoScrapeProduct({
        adId: item.id,
        linkUrl: item.linkUrl,
        pageId: item.pageId,
        adCopy: item.caption,
        workspaceId: item.workspaceId || batchWorkspaceId || null,
      });
      if (res.productId) {
        linkedCount++;
        if (res.isNew) newProductsCount++;
      }
    } catch (e: any) {
      console.warn(`[Bulk Product Ingest] Error processing ad ${item.id}:`, e.message);
    }
  }

  return { linked: linkedCount, newProducts: newProductsCount };
}
