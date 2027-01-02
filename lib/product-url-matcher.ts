import { db } from "@/db";
import { ads, adObservations, scrapedProducts } from "@/db/schema";
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { canonicalizeStoreUrl } from "@/lib/discovery-product-selector";
import { normalizeProductUrl as normalizeUrlParser } from "@/lib/url-parser";
import { isValidPageId } from "@/lib/utils";

const VARIANT_QUERY_PARAM_REGEX = /[?&](?:variant|variant_id|selected_variant|attribute_[^=]+)=/i;

function isVariantProductUrl(url: string | null | undefined): boolean {
  return Boolean(url && VARIANT_QUERY_PARAM_REGEX.test(url));
}

function compareCanonicalProductPriority<T extends { url: string | null; scrapeStatus?: string | null; createdAt?: Date | null }>(
  a: T,
  b: T
): number {
  const aIsVariant = isVariantProductUrl(a.url) ? 1 : 0;
  const bIsVariant = isVariantProductUrl(b.url) ? 1 : 0;
  if (aIsVariant !== bIsVariant) return aIsVariant - bIsVariant;

  const aSuccess = a.scrapeStatus === "success" ? 0 : 1;
  const bSuccess = b.scrapeStatus === "success" ? 0 : 1;
  if (aSuccess !== bSuccess) return aSuccess - bSuccess;

  const aTime = a.createdAt ? new Date(a.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
  const bTime = b.createdAt ? new Date(b.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
  return aTime - bTime;
}

/**
 * Normalizes a URL for product matching:
 * 1. Strips Facebook/Instagram redirect shims
 * 2. Lowercases protocol and host
 * 3. Strips advertising and tracking parameters
 * 4. Removes trailing slashes
 */
export function normalizeProductUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const parserNormalized = normalizeUrlParser(trimmed);
  if (parserNormalized) {
    return parserNormalized.replace(/\/+$/, "");
  }

  const canonical = canonicalizeStoreUrl(trimmed);
  if (canonical) {
    return canonical.replace(/\/+$/, "");
  }

  try {
    const url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    url.hostname = url.hostname.toLowerCase();
    url.hash = "";
    let str = url.toString();
    if (str.endsWith("/") && url.pathname !== "/") {
      str = str.slice(0, -1);
    }
    return str;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function addUrlVariants(variants: Set<string>, candidate?: string | null): void {
  if (!candidate || typeof candidate !== "string") return;
  const trimmed = candidate.trim();
  if (!trimmed) return;

  const pushWithSlashAndCase = (val: string) => {
    const noSlash = val.replace(/\/+$/, "");
    variants.add(val);
    variants.add(noSlash);
    variants.add(`${noSlash}/`);
    const lower = val.toLowerCase();
    if (lower !== val) {
      const lowerNoSlash = lower.replace(/\/+$/, "");
      variants.add(lower);
      variants.add(lowerNoSlash);
      variants.add(`${lowerNoSlash}/`);
    }
  };

  pushWithSlashAndCase(trimmed);

  try {
    const parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const altProtocol = parsed.protocol === "https:" ? "http:" : "https:";
    const hostNoWww = parsed.hostname.replace(/^www\./i, "");
    const hosts = Array.from(new Set([parsed.hostname, hostNoWww, `www.${hostNoWww}`]));
    for (const proto of [parsed.protocol, altProtocol]) {
      for (const host of hosts) {
        const rebuilt = `${proto}//${host}${parsed.pathname}${parsed.search}`;
        pushWithSlashAndCase(rebuilt);
      }
    }
  } catch {}
}

/**
 * Generates all search variants for a given URL so an SQL `IN (...)`
 * query will match whether the database row contains a trailing slash,
 * raw URL, www/non-www host, or canonicalized URL.
 */
export function generateUrlSearchVariants(rawUrl?: string | null): string[] {
  if (!rawUrl || typeof rawUrl !== "string") return [];
  const trimmed = rawUrl.trim();
  if (!trimmed) return [];

  const variants = new Set<string>();
  addUrlVariants(variants, trimmed);

  const normalized = normalizeProductUrl(trimmed);
  if (normalized) {
    addUrlVariants(variants, normalized);
  }

  const canonical = canonicalizeStoreUrl(trimmed);
  if (canonical) {
    addUrlVariants(variants, canonical);
  }

  // Safe decode for Arabic & percent-encoded slugs
  try {
    const decoded = decodeURI(trimmed);
    if (decoded !== trimmed) {
      addUrlVariants(variants, decoded);
      const normDecoded = normalizeProductUrl(decoded);
      if (normDecoded) {
        addUrlVariants(variants, normDecoded);
      }
    }
  } catch {}

  // Safe encode for raw Unicode / Arabic slugs
  try {
    const encoded = encodeURI(trimmed);
    if (encoded !== trimmed) {
      addUrlVariants(variants, encoded);
      const normEncoded = normalizeProductUrl(encoded);
      if (normEncoded) {
        addUrlVariants(variants, normEncoded);
      }
    }
  } catch {}

  return Array.from(variants);
}

function collectUrlVariants(urls: (string | null | undefined)[]): string[] {
  const allVariants = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    for (const v of generateUrlSearchVariants(u)) {
      allVariants.add(v);
    }
  }
  return Array.from(allVariants);
}

export interface ProductIdLookup {
  getProductId: (url?: string | null) => string | null;
  urlToProductIdMap: Map<string, string>;
}

/**
 * Efficiently matches a batch of candidate ad landing URLs to known active `scraped_products`
 * in a single indexed SQL query with zero external API calls.
 */
export async function batchFindProductIdsByUrls(
  urls: (string | null | undefined)[]
): Promise<ProductIdLookup> {
  const variantArray = collectUrlVariants(urls);
  const lookupMap = new Map<string, string>();

  const emptyResult: ProductIdLookup = {
    getProductId: () => null,
    urlToProductIdMap: lookupMap,
  };

  if (variantArray.length === 0) {
    return emptyResult;
  }

  try {
    // Explicit lean projection per AGENTS.md egress rules; exclude deleted/ignored products
    const matched = await db
      .select({
        id: scrapedProducts.id,
        url: scrapedProducts.url,
        scrapeStatus: scrapedProducts.scrapeStatus,
        createdAt: scrapedProducts.createdAt,
      })
      .from(scrapedProducts)
      .where(
        and(
          inArray(scrapedProducts.url, variantArray),
          notInArray(scrapedProducts.scrapeStatus, ["deleted", "ignored"])
        )
      )
      .orderBy(asc(scrapedProducts.createdAt));

    matched.sort(compareCanonicalProductPriority);

    for (const prod of matched) {
      if (!prod.url) continue;
      const baseNormalized = normalizeProductUrl(prod.url)?.toLowerCase();
      const effectiveId = (baseNormalized && lookupMap.get(baseNormalized)) || prod.id;
      const variants = generateUrlSearchVariants(prod.url);
      for (const v of variants) {
        const key = v.toLowerCase();
        if (!lookupMap.has(key)) {
          lookupMap.set(key, effectiveId);
        }
      }
    }

    return {
      getProductId: (rawUrl?: string | null): string | null => {
        if (!rawUrl) return null;
        const variants = generateUrlSearchVariants(rawUrl);
        for (const v of variants) {
          const matchedId = lookupMap.get(v.toLowerCase());
          if (matchedId) return matchedId;
        }
        return null;
      },
      urlToProductIdMap: lookupMap,
    };
  } catch (error) {
    console.warn("[Product URL Matcher] Failed to query product IDs by URL:", error);
    return emptyResult;
  }
}

export interface LeanProductFeedItem {
  id: string;
  url: string | null;
  domain: string | null;
  pageId: string | null;
  title: string | null;
  currentPrice: string | null;
  originalPrice: string | null;
  currency: string | null;
  discountOrOffer: string | null;
  mainImageUrl: string | null;
  storePlatform: string | null;
  deliveryCost: string | null;
  category: string | null;
  subCategory: string | null;
  targetAudience: string | null;
  isFavorite: boolean | null;
  scrapeStatus: string | null;
  failureReason: string | null;
  lastScrapedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface ProductFeedLookup {
  getProduct: (url?: string | null) => LeanProductFeedItem | null;
  matchedProducts: LeanProductFeedItem[];
}

/**
 * Batch resolves unlinked ad URLs to full lean product records for the Spy feed.
 */
export async function batchFindProductsByUrls(
  urls: (string | null | undefined)[]
): Promise<ProductFeedLookup> {
  const variantArray = collectUrlVariants(urls);
  const lookupMap = new Map<string, LeanProductFeedItem>();

  const emptyResult: ProductFeedLookup = {
    getProduct: () => null,
    matchedProducts: [],
  };

  if (variantArray.length === 0) {
    return emptyResult;
  }

  try {
    const fetched = await db
      .select({
        id: scrapedProducts.id,
        url: scrapedProducts.url,
        domain: scrapedProducts.domain,
        pageId: scrapedProducts.pageId,
        title: scrapedProducts.title,
        currentPrice: scrapedProducts.currentPrice,
        originalPrice: scrapedProducts.originalPrice,
        currency: scrapedProducts.currency,
        discountOrOffer: scrapedProducts.discountOrOffer,
        mainImageUrl: scrapedProducts.mainImageUrl,
        storePlatform: scrapedProducts.storePlatform,
        deliveryCost: scrapedProducts.deliveryCost,
        category: scrapedProducts.category,
        subCategory: scrapedProducts.subCategory,
        targetAudience: scrapedProducts.targetAudience,
        isFavorite: scrapedProducts.isFavorite,
        scrapeStatus: scrapedProducts.scrapeStatus,
        failureReason: scrapedProducts.failureReason,
        lastScrapedAt: scrapedProducts.lastScrapedAt,
        createdAt: scrapedProducts.createdAt,
        updatedAt: scrapedProducts.updatedAt,
      })
      .from(scrapedProducts)
      .where(
        and(
          inArray(scrapedProducts.url, variantArray),
          notInArray(scrapedProducts.scrapeStatus, ["deleted", "ignored"])
        )
      )
      .orderBy(asc(scrapedProducts.createdAt));

    fetched.sort(compareCanonicalProductPriority);

    for (const prod of fetched) {
      if (!prod.url) continue;
      const baseNormalized = normalizeProductUrl(prod.url)?.toLowerCase();
      const effectiveProd = (baseNormalized && lookupMap.get(baseNormalized)) || prod;
      const variants = generateUrlSearchVariants(prod.url);
      for (const v of variants) {
        const key = v.toLowerCase();
        if (!lookupMap.has(key)) {
          lookupMap.set(key, effectiveProd);
        }
      }
    }

    return {
      getProduct: (rawUrl?: string | null): LeanProductFeedItem | null => {
        if (!rawUrl) return null;
        const variants = generateUrlSearchVariants(rawUrl);
        for (const v of variants) {
          const matchedProd = lookupMap.get(v.toLowerCase());
          if (matchedProd) return matchedProd;
        }
        return null;
      },
      matchedProducts: fetched,
    };
  } catch (error) {
    console.warn("[Product URL Matcher] Failed to query product records by URL:", error);
    return emptyResult;
  }
}

/**
 * Links any unlinked page ads (`ads.productId IS NULL`) whose `linkUrl` matches
 * an active `scraped_products` entry, and refreshes metadata/updatedAt for all
 * products that received newly linked or updated ads in the scan.
 */
export async function syncMatchedProductsAndBackfillPageAds(params: {
  trackedPageId: string;
  pageId?: string | null;
  workspaceId?: string | null;
  brandDomainId?: string | null;
  matchedProductIds?: Iterable<string>;
  now?: Date;
}): Promise<{ backfilledAdsCount: number; touchedProductsCount: number }> {
  const { trackedPageId, pageId, workspaceId, brandDomainId, matchedProductIds } = params;
  const now = params.now ?? new Date();
  const validPageId = isValidPageId(pageId) ? pageId! : null;

  const allProductIds = new Set<string>(matchedProductIds || []);
  let backfilledAdsCount = 0;

  try {
    const pageAdFilters = [
      exists(
        db.select({ one: sql`1` })
          .from(adObservations)
          .where(and(eq(adObservations.adId, ads.id), eq(adObservations.trackedPageId, trackedPageId))),
      ),
    ];
    if (validPageId) {
      pageAdFilters.push(eq(ads.pageId, validPageId));
    }

    // Lean projection for unlinked ads belonging to this tracked page (newest first; skip social URLs)
    const unlinkedAds = await db
      .select({
        id: ads.id,
        linkUrl: ads.linkUrl,
      })
      .from(ads)
      .where(
        and(
          isNull(ads.productId),
          isNotNull(ads.linkUrl),
          sql`${ads.linkUrl} != ''`,
          sql`${ads.linkUrl} !~* '(facebook\\.com|fb\\.me|wa\\.me|whatsapp\\.com|m\\.me|instagram\\.com)'`,
          or(...pageAdFilters)
        )
      )
      .orderBy(desc(ads.createdAt), desc(ads.updatedAt))
      .limit(500);

    if (unlinkedAds.length > 0) {
      const lookup = await batchFindProductIdsByUrls(unlinkedAds.map((a) => a.linkUrl));
      const adIdsByProduct = new Map<string, string[]>();

      for (const ad of unlinkedAds) {
        const prodId = lookup.getProductId(ad.linkUrl);
        if (!prodId) continue;
        allProductIds.add(prodId);
        const list = adIdsByProduct.get(prodId) || [];
        list.push(ad.id);
        adIdsByProduct.set(prodId, list);
      }

      for (const [prodId, adIds] of adIdsByProduct.entries()) {
        for (let i = 0; i < adIds.length; i += 200) {
          const slice = adIds.slice(i, i + 200);
          await db
            .update(ads)
            .set({ productId: prodId, updatedAt: now })
            .where(and(inArray(ads.id, slice), isNull(ads.productId)));
        }
        backfilledAdsCount += adIds.length;
      }
    }

    // Re-link any page ads currently pointing to a ?variant= duplicate product onto an existing canonical product
    const variantLinkedAds = await db
      .select({
        id: ads.id,
        linkUrl: ads.linkUrl,
        productId: ads.productId,
        productUrl: scrapedProducts.url,
      })
      .from(ads)
      .innerJoin(scrapedProducts, eq(ads.productId, scrapedProducts.id))
      .where(
        and(
          isNotNull(ads.linkUrl),
          sql`${scrapedProducts.url} ~* '[?&](variant|variant_id|selected_variant|attribute_[^=]+)='`,
          or(...pageAdFilters)
        )
      )
      .limit(500);

    if (variantLinkedAds.length > 0) {
      const canonicalLookup = await batchFindProductIdsByUrls(
        variantLinkedAds.map((a) => a.linkUrl)
      );
      const canonicalRelinks = new Map<string, string[]>();
      for (const ad of variantLinkedAds) {
        const canonicalId = canonicalLookup.getProductId(ad.linkUrl);
        if (canonicalId && canonicalId !== ad.productId) {
          allProductIds.add(canonicalId);
          const list = canonicalRelinks.get(canonicalId) || [];
          list.push(ad.id);
          canonicalRelinks.set(canonicalId, list);
        }
      }
      for (const [canonicalId, adIds] of canonicalRelinks.entries()) {
        for (let i = 0; i < adIds.length; i += 200) {
          const slice = adIds.slice(i, i + 200);
          await db
            .update(ads)
            .set({ productId: canonicalId, updatedAt: now })
            .where(inArray(ads.id, slice));
        }
        backfilledAdsCount += adIds.length;
      }
    }

    const productIdList = Array.from(allProductIds);
    if (productIdList.length > 0) {
      for (let i = 0; i < productIdList.length; i += 200) {
        const slice = productIdList.slice(i, i + 200);
        await db
          .update(scrapedProducts)
          .set({
            updatedAt: now,
            ...(validPageId
              ? {
                  pageId: sql`COALESCE(NULLIF(NULLIF(${scrapedProducts.pageId}, ''), '0'), ${validPageId})`,
                }
              : {}),
            ...(workspaceId
              ? {
                  workspaceId: sql`COALESCE(${scrapedProducts.workspaceId}, ${workspaceId}::uuid)`,
                }
              : {}),
            ...(brandDomainId
              ? {
                  brandDomainId: sql`COALESCE(${scrapedProducts.brandDomainId}, ${brandDomainId}::uuid)`,
                }
              : {}),
          })
          .where(inArray(scrapedProducts.id, slice));
      }
    }

    return {
      backfilledAdsCount,
      touchedProductsCount: productIdList.length,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[Product Link Sync] Non-fatal backfill error:", message);
    return {
      backfilledAdsCount,
      touchedProductsCount: allProductIds.size,
    };
  }
}
