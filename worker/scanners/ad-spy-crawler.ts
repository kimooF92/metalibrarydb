import { Page, Response } from "playwright";
import { db } from "../../db";
import { ads, adObservations, trackedPages, scanHistory, brandDomains, scrapedProducts } from "../../db/schema";
import { eq, sql, and, desc, ne, isNull, or, inArray } from "drizzle-orm";
import { checkAndRecordBreakout } from "../../lib/breakout-detector";
import { extractAdsFromDOM, extractPageIdsFromPage } from "../dom-scanner";
import { extractMedia, extractPageInfo } from "../../lib/apify-ingest";
import { parseResultCountFromText } from "../scanner";
import { resolveDestinationUrl } from "../../lib/utils";
import { linkAndAutoScrapeProduct } from "../../lib/product-ingest";
import { generateUrlSearchVariants } from "../../lib/product-url-matcher";
import { selectBestProductCandidateUrl } from "../../lib/discovery-product-selector";
import { processAdMedia } from "./media-pipeline";
import { ExtractedAdData, SpyScanOutcome } from "./scanner-types";
import { attachMediaAbortRoute } from "./media-route-guard";
import {
  initScanCheckpoint,
  appendScanCheckpoint,
  readScanCheckpoint,
  cleanupScanCheckpoint,
} from "./checkpoint-service";
import { isQStashConfigured, isPublicQStashCallbackUrl, dispatchBatchToQStash } from "../../lib/qstash";
import { isB2Configured } from "../../lib/b2-storage";
import { isStrictPermanentMediaUrl, isVideoLikeUrl } from "../../lib/ad-upsert-utils";
import type { BatchIngestPayload } from "../../lib/qstash-types";

export type { ExtractedAdData, SpyScanOutcome };

// Configurable constants
const MAX_SCROLL_ATTEMPTS = parseInt(process.env.SPY_MAX_SCROLL_ATTEMPTS || "250", 10);
const MAX_INGEST_CAP = parseInt(process.env.SPY_MAX_INGEST_CAP || "2000", 10);
const CHECKPOINT_FLUSH_INTERVAL = 100;
const INGEST_CHUNK_SIZE = 100;
const NO_PROGRESS_CAP = parseInt(process.env.SPY_NO_PROGRESS_CAP || "6", 10);
const SCROLL_WAIT_MS = parseInt(process.env.SPY_SCROLL_WAIT_MS || "3000", 10);
const RESPONSE_TIMEOUT_MS = parseInt(process.env.PAGE_TIMEOUT || "30000", 10);

/**
 * Extract normalized ad attributes from Meta GraphQL payload node
 */
export function parseAdGraphQLNode(node: any): ExtractedAdData | null {
  try {
    const adArchiveId =
      node.adArchiveID || node.ad_archive_id || node.id || node.adArchiveId;
    if (!adArchiveId) return null;

    const pageInfo = extractPageInfo(node);
    const pageId = pageInfo.pageId || (node.pageID && String(node.pageID) !== "0" && !String(node.pageID).includes("-") ? String(node.pageID) : "");
    const pageName = pageInfo.pageName || node.publisherPlatformPageName || null;

    // Started running date parsing
    let startedRunningOn: Date | null = null;
    const startDateRaw = node.startDate || node.start_date || node.startDateFormatted;
    if (startDateRaw) {
      const parsed = new Date(typeof startDateRaw === "number" ? startDateRaw * 1000 : startDateRaw);
      if (!isNaN(parsed.getTime())) {
        startedRunningOn = parsed;
      }
    }

    // Creative body & copy
    const snapshot = node.snapshot || node;
    const caption =
      snapshot.body?.markup?.text ||
      snapshot.body?.text ||
      snapshot.ad_creative_body ||
      (Array.isArray(snapshot.cards) ? snapshot.cards[0]?.body : null) ||
      null;

    const title =
      snapshot.title ||
      snapshot.ad_creative_link_title ||
      (Array.isArray(snapshot.cards) ? snapshot.cards[0]?.title : null) ||
      null;

    const ctaText =
      snapshot.cta_type ||
      snapshot.cta_text ||
      snapshot.action_link_title ||
      null;

    const cards = Array.isArray(snapshot.cards) ? snapshot.cards : [];
    const primaryCardUrl = cards[0]?.link_url ? resolveDestinationUrl(cards[0].link_url) : null;
    const topLevelUrl = (snapshot.link_url || snapshot.ad_creative_link_url)
      ? resolveDestinationUrl(snapshot.link_url || snapshot.ad_creative_link_url)
      : null;

    // Prioritize deep product-page candidate across primary card and top-level URL
    let effectiveLinkUrl: string | null = null;
    const directCandidates = [primaryCardUrl, topLevelUrl].filter(Boolean) as string[];
    if (directCandidates.length > 0) {
      const bestCandidate = selectBestProductCandidateUrl(directCandidates);
      effectiveLinkUrl = bestCandidate?.url || topLevelUrl || primaryCardUrl;
    }

    const isSocialOrMissing =
      !effectiveLinkUrl ||
      effectiveLinkUrl.includes("wa.me") ||
      effectiveLinkUrl.includes("whatsapp.com") ||
      effectiveLinkUrl.includes("m.me") ||
      effectiveLinkUrl.includes("facebook.com");

    if (isSocialOrMissing && caption) {
      const rawMatches = caption.match(/https?:\/\/[^\s"'<>)\]]+/gi) || [];
      if (rawMatches.length > 0) {
        const candidate = selectBestProductCandidateUrl(rawMatches);
        if (candidate && candidate.source === "product_page") {
          effectiveLinkUrl = candidate.url;
        }
      }
    }

    const secondaryProductUrls: string[] = [];
    if (cards.length > 1) {
      for (let i = 1; i < cards.length; i++) {
        const secondaryRawUrl = cards[i]?.link_url;
        const secondaryResolved = resolveDestinationUrl(secondaryRawUrl);
        if (secondaryResolved) {
          const candidate = selectBestProductCandidateUrl([secondaryResolved]);
          if (candidate && candidate.source === "product_page") {
            secondaryProductUrls.push(candidate.url);
          }
        }
      }
    }

    // Extract comprehensive media (Images, Videos, Carousels, Thumbnails)
    const { mediaType, mediaUrls, thumbnailUrl } = extractMedia(node);

    // Duplication / collation count
    const collationCount =
      node.collationCount || node.collation_count || node.duplicateCount || 1;
    const collationId = node.collationID || node.collation_id || null;
    const isActive = node.isActive ?? node.is_active ?? true;

    return {
      adArchiveId: String(adArchiveId),
      pageId: String(pageId),
      pageName: pageName ? String(pageName) : null,
      startedRunningOn,
      caption: caption ? String(caption) : null,
      title: title ? String(title) : null,
      ctaText: ctaText ? String(ctaText) : null,
      linkUrl: effectiveLinkUrl ? String(effectiveLinkUrl) : null,
      mediaType,
      mediaUrls,
      thumbnailUrl: thumbnailUrl ? String(thumbnailUrl) : null,
      profilePicUrl: pageInfo.profilePicUrl || null,
      duplicationCount: typeof collationCount === "number" ? collationCount : 1,
      collationId: collationId ? String(collationId) : null,
      isActive: Boolean(isActive),
      secondaryProductUrls,
    };
  } catch {
    return null;
  }
}

function upsertExtractedAd(
  collectedMap: Map<string, ExtractedAdData>,
  parsed: ExtractedAdData,
  onNewAd?: (ad: ExtractedAdData) => void
) {
  const isNew = !collectedMap.has(parsed.adArchiveId);
  collectedMap.set(parsed.adArchiveId, parsed);
  if (isNew && onNewAd) {
    onNewAd(parsed);
  }
}

/**
 * Traverse JSON object recursively to find ad array nodes and direct snapshot nodes.
 */
function extractAdsFromJSON(
  obj: any,
  collectedMap: Map<string, ExtractedAdData>,
  onNewAd?: (ad: ExtractedAdData) => void
) {
  if (!obj || typeof obj !== "object") return;

  // Pattern A: AdArchiveSearchResults / ad_archive_nodes / results
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === "object" && (item.adArchiveID || item.ad_archive_id || item.snapshot)) {
        const parsed = parseAdGraphQLNode(item);
        if (parsed) upsertExtractedAd(collectedMap, parsed, onNewAd);
      } else {
        extractAdsFromJSON(item, collectedMap, onNewAd);
      }
    }
    return;
  }

  // Pattern B: Direct ad node object (common inside Relay SSR <script> payloads)
  if (
    (obj.adArchiveID || obj.ad_archive_id || obj.adArchiveId) &&
    obj.snapshot &&
    typeof obj.snapshot === "object"
  ) {
    const parsed = parseAdGraphQLNode(obj);
    if (parsed) upsertExtractedAd(collectedMap, parsed, onNewAd);
  }

  // Pattern C: Specific container array keys
  if (obj.ad_archive_nodes || obj.results || obj.edges || obj.ads || obj.collated_results) {
    const list = obj.ad_archive_nodes || obj.results || obj.edges || obj.ads || obj.collated_results;
    if (Array.isArray(list)) {
      for (const item of list) {
        const targetNode = item?.node || item;
        if (targetNode && typeof targetNode === "object" && Array.isArray(targetNode.collated_results)) {
          for (const subItem of targetNode.collated_results) {
            const parsed = parseAdGraphQLNode(subItem);
            if (parsed) upsertExtractedAd(collectedMap, parsed, onNewAd);
          }
        } else {
          const parsed = parseAdGraphQLNode(targetNode);
          if (parsed) upsertExtractedAd(collectedMap, parsed, onNewAd);
        }
      }
    }
  }

  // Recurse into object properties (allow full traversal)
  for (const key of Object.keys(obj)) {
    if (typeof obj[key] === "object") {
      extractAdsFromJSON(obj[key], collectedMap, onNewAd);
    }
  }
}

function extractFilterPagesFromJson(
  o: any,
  canonicalPageIdsFromFilter: Map<string, string>,
  queryDomainSegments: string[]
): void {
  if (!o || typeof o !== "object") return;
  if (o.dynamic_filter_options?.pages && Array.isArray(o.dynamic_filter_options.pages)) {
    const allCandidates: Array<{ pageId: string; displayName: string; count: number }> = [];

    for (const pOpt of o.dynamic_filter_options.pages) {
      const pageId = String(pOpt.key || pOpt.page_id || "");
      const displayName = String(pOpt.display_name || pOpt.name || "");
      const count = typeof pOpt.count === "number" ? pOpt.count : 0;
      if (pageId && pageId !== "0") {
        allCandidates.push({ pageId, displayName, count });
      }
    }

    let matched = allCandidates;
    if (queryDomainSegments.length > 0) {
      const domainBase = queryDomainSegments[0];

      const brandMatches = allCandidates.filter(({ displayName }) => {
        const norm = displayName.toLowerCase().replace(/[^a-z0-9]/g, "");
        return (
          norm.includes(domainBase) ||
          domainBase.includes(norm) ||
          (norm.length >= 3 && domainBase.length >= 3 && norm.slice(0, 3) === domainBase.slice(0, 3))
        );
      });

      if (brandMatches.length > 0) {
        brandMatches.sort((a, b) => {
          const aNorm = a.displayName.toLowerCase().replace(/[^a-z0-9]/g, "");
          const bNorm = b.displayName.toLowerCase().replace(/[^a-z0-9]/g, "");
          const aExact = aNorm === domainBase || aNorm.startsWith(domainBase) ? 2 : 1;
          const bExact = bNorm === domainBase || bNorm.startsWith(domainBase) ? 2 : 1;
          if (aExact !== bExact) return bExact - aExact;
          return b.count - a.count;
        });
        matched = [brandMatches[0]];
      }
    }

    for (const { pageId, displayName } of matched) {
      canonicalPageIdsFromFilter.set(pageId, displayName || pageId);
    }
  }
  for (const key of Object.keys(o)) {
    if (typeof o[key] === "object") {
      extractFilterPagesFromJson(o[key], canonicalPageIdsFromFilter, queryDomainSegments);
    }
  }
}

/**
 * Parses a raw Meta GraphQL or inline SSR JSON payload string and extracts all
 * embedded ad nodes and dynamic page filter options.
 */
export function parseAdJsonPayloadText(params: {
  rawText: string;
  collectedAds: Map<string, ExtractedAdData>;
  canonicalPageIdsFromFilter?: Map<string, string>;
  queryDomainSegments?: string[];
  onNewAd?: (ad: ExtractedAdData) => void;
}): { parsedAny: boolean; hasSecurityBlock: boolean } {
  const {
    rawText,
    collectedAds,
    canonicalPageIdsFromFilter,
    queryDomainSegments = [],
    onNewAd,
  } = params;

  const text = rawText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/i, "").trim();
  if (!text) return { parsedAny: false, hasSecurityBlock: false };

  let parsedAny = false;
  let hasSecurityBlock = false;

  const processObj = (jsonObj: any) => {
    if (!jsonObj || typeof jsonObj !== "object") return;
    parsedAny = true;
    if (jsonObj.errors && Array.isArray(jsonObj.errors)) {
      const hasSecurityErr = jsonObj.errors.some((e: any) =>
        /captcha|security check|unusual activity/i.test(e.message || "")
      );
      if (hasSecurityErr) {
        hasSecurityBlock = true;
        return;
      }
    }
    extractAdsFromJSON(jsonObj, collectedAds, onNewAd);
    if (canonicalPageIdsFromFilter) {
      extractFilterPagesFromJson(jsonObj, canonicalPageIdsFromFilter, queryDomainSegments);
    }
  };

  try {
    processObj(JSON.parse(text));
  } catch {
    const lines = text.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        processObj(JSON.parse(trimmed));
      } catch {
        // ignore non-JSON chunk
      }
    }
  }

  return { parsedAny, hasSecurityBlock };
}

/**
 * Extracts ads from inline SSR `<script type="application/json">` payloads embedded
 * in Meta Ad Library HTML (used for the initial ~20-30 ads rendered without XHR pagination).
 */
export function extractAdsFromScriptTexts(params: {
  scriptTexts: string[];
  collectedAds: Map<string, ExtractedAdData>;
  canonicalPageIdsFromFilter?: Map<string, string>;
  queryDomainSegments?: string[];
  onNewAd?: (ad: ExtractedAdData) => void;
}): number {
  const {
    scriptTexts,
    collectedAds,
    canonicalPageIdsFromFilter,
    queryDomainSegments = [],
    onNewAd,
  } = params;

  const beforeSize = collectedAds.size;
  for (const rawText of scriptTexts) {
    if (
      !rawText ||
      (!rawText.includes("ad_archive_id") &&
        !rawText.includes("adArchiveID") &&
        !rawText.includes("ad_archive_nodes") &&
        !rawText.includes("collated_results") &&
        !rawText.includes("dynamic_filter_options"))
    ) {
      continue;
    }
    parseAdJsonPayloadText({
      rawText,
      collectedAds,
      canonicalPageIdsFromFilter,
      queryDomainSegments,
      onNewAd,
    });
  }
  return collectedAds.size - beforeSize;
}

function serializeStartDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value.toISOString();
  }
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Returns true only when QStash dispatch is explicitly opted in for the local worker
 * AND QStash credentials + a public callback URL are configured.
 * By default, the local worker ingests all batches directly in-process to preserve
 * commit reliability, avoid stale Vercel deployments, and prevent quota/webhook loss.
 */
export function shouldUseQStashForWorkerIngestion(options?: {
  envFlag?: string;
  qstashConfigured?: boolean;
  publicCallbackUrl?: boolean;
}): boolean {
  const flag = options?.envFlag ?? process.env.WORKER_USE_QSTASH;
  if (flag !== "true") return false;
  const configured = options?.qstashConfigured ?? isQStashConfigured();
  const publicUrl = options?.publicCallbackUrl ?? isPublicQStashCallbackUrl();
  return Boolean(configured && publicUrl);
}

/**
 * Dispatches extracted ads directly to in-process `handleBatchIngest` chunks with retries
 * by default (zero QStash hop loss). Uses a single atomic QStash message for <=100 ads only
 * when `WORKER_USE_QSTASH=true` and a public callback URL is configured.
 */
export async function dispatchIngestBatches(params: {
  creativeScanId: string;
  trackedPageId: string;
  resolvedPageId: string | null;
  resolvedPageName: string | null;
  fallbackDisplayName: string | null;
  extractedPageIds: string[];
  metaReportedCount: number | null;
  observedAtIso: string;
  scanQuality: "complete" | "partial";
  adsList: ExtractedAdData[];
}): Promise<{ dispatchedViaQStash: boolean }> {
  const {
    creativeScanId,
    trackedPageId,
    resolvedPageId,
    resolvedPageName,
    fallbackDisplayName,
    extractedPageIds,
    metaReportedCount,
    observedAtIso,
    scanQuality,
    adsList,
  } = params;

  const cappedAds = adsList.slice(0, MAX_INGEST_CAP);
  const mappedAds = cappedAds.map((a) => ({
    adArchiveId: a.adArchiveId,
    pageId: a.pageId && !a.pageId.includes("-") ? a.pageId : resolvedPageId || extractedPageIds[0] || "0",
    pageName: a.pageName || resolvedPageName || fallbackDisplayName || null,
    startedRunningOn: serializeStartDate(a.startedRunningOn),
    caption: a.caption || null,
    title: a.title || null,
    ctaText: a.ctaText || null,
    linkUrl: a.linkUrl || null,
    mediaType: (a.mediaType as any) || "unknown",
    mediaUrls: a.mediaUrls || [],
    thumbnailUrl: a.thumbnailUrl || null,
    duplicationCount: a.duplicationCount || 1,
    collationId: a.collationId || null,
    isActive: a.isActive ?? true,
    secondaryProductUrls: a.secondaryProductUrls && a.secondaryProductUrls.length > 0 ? a.secondaryProductUrls : undefined,
  }));

  // Persist permanent Backblaze B2 thumbnails/images when configured, skipping already-backed-up ads
  if (isB2Configured() && mappedAds.length > 0) {
    try {
      const archiveIds = mappedAds.map((a) => a.adArchiveId);
      const existingMediaMap = new Map<
        string,
        { thumbnailUrl: string | null; mediaUrls: string[] | null; isFavoriteProduct: boolean }
      >();

      for (let i = 0; i < archiveIds.length; i += 200) {
        const chunkIds = archiveIds.slice(i, i + 200);
        const existingRows = await db
          .select({
            adArchiveId: ads.adArchiveId,
            thumbnailUrl: ads.thumbnailUrl,
            mediaUrls: ads.mediaUrls,
            isFavoriteProduct: sql<boolean>`COALESCE(${scrapedProducts.isFavorite}, false) OR COALESCE(${scrapedProducts.isFavoriteStaff}, false)`,
          })
          .from(ads)
          .leftJoin(scrapedProducts, eq(ads.productId, scrapedProducts.id))
          .where(inArray(ads.adArchiveId, chunkIds));
        for (const row of existingRows) {
          existingMediaMap.set(row.adArchiveId, {
            thumbnailUrl: row.thumbnailUrl,
            mediaUrls: row.mediaUrls,
            isFavoriteProduct: Boolean(row.isFavoriteProduct),
          });
        }
      }

      // Resolve favorite product URLs so newly launched video ads on favorited products also persist to B2
      const favoriteUrlVariantSet = new Set<string>();
      const candidateProductVariants = Array.from(
        new Set(
          mappedAds.flatMap((a) => {
            const urls = [a.linkUrl, ...(a.secondaryProductUrls || [])].filter(
              (u): u is string => Boolean(u && u.trim())
            );
            return urls.flatMap((u) => generateUrlSearchVariants(u));
          })
        )
      );

      for (let i = 0; i < candidateProductVariants.length; i += 300) {
        const urlChunk = candidateProductVariants.slice(i, i + 300);
        const favRows = await db
          .select({ url: scrapedProducts.url })
          .from(scrapedProducts)
          .where(
            and(
              inArray(scrapedProducts.url, urlChunk),
              or(eq(scrapedProducts.isFavorite, true), eq(scrapedProducts.isFavoriteStaff, true))
            )
          );
        for (const fav of favRows) {
          if (!fav.url) continue;
          for (const v of generateUrlSearchVariants(fav.url)) {
            favoriteUrlVariantSet.add(v.toLowerCase());
          }
        }
      }

      const isFavoriteAdVideoTarget = (a: (typeof mappedAds)[number]): boolean => {
        if (existingMediaMap.get(a.adArchiveId)?.isFavoriteProduct) return true;
        const urls = [a.linkUrl, ...(a.secondaryProductUrls || [])].filter(
          (u): u is string => Boolean(u && u.trim())
        );
        return urls.some((u) =>
          generateUrlSearchVariants(u).some((v) => favoriteUrlVariantSet.has(v.toLowerCase()))
        );
      };

      const adsNeedingMediaBackup = mappedAds.filter((a) => {
        const existing = existingMediaMap.get(a.adArchiveId);
        const existingUrls = existing?.mediaUrls || [];
        const thumbPermanent = isStrictPermanentMediaUrl(existing?.thumbnailUrl);
        const existingPermImagesCount = existingUrls.filter(
          (u) => isStrictPermanentMediaUrl(u) && !isVideoLikeUrl(u)
        ).length;
        const incomingImages = a.mediaUrls.filter((u) => !isVideoLikeUrl(u));
        const hasMissingImageBackup =
          incomingImages.some((u) => !isStrictPermanentMediaUrl(u)) &&
          existingPermImagesCount < incomingImages.length;

        const isFav = isFavoriteAdVideoTarget(a);
        const hasPermanentVideo = existingUrls.some(
          (u) => isStrictPermanentMediaUrl(u) && isVideoLikeUrl(u)
        );
        const hasVideoToUpload =
          isFav &&
          a.mediaUrls.some((u) => isVideoLikeUrl(u) && !isStrictPermanentMediaUrl(u));
        const hasThumbToUpload = Boolean(
          a.thumbnailUrl && !isStrictPermanentMediaUrl(a.thumbnailUrl)
        );

        return (
          (!thumbPermanent && hasThumbToUpload) ||
          hasMissingImageBackup ||
          (!hasPermanentVideo && hasVideoToUpload)
        );
      });

      if (adsNeedingMediaBackup.length > 0) {
        const CONCURRENCY = 4;
        let cursor = 0;
        const workerCount = Math.min(CONCURRENCY, adsNeedingMediaBackup.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (cursor < adsNeedingMediaBackup.length) {
              const target = adsNeedingMediaBackup[cursor++];
              if (!target) break;
              try {
                const processed = await processAdMedia({
                  adArchiveId: target.adArchiveId,
                  mediaUrls: target.mediaUrls,
                  thumbnailUrl: target.thumbnailUrl,
                  mediaType: target.mediaType,
                  uploadVideosToB2: isFavoriteAdVideoTarget(target),
                });
                if (processed.finalMediaUrls.length > 0) {
                  target.mediaUrls = processed.finalMediaUrls;
                }
                if (processed.finalThumbnailUrl) {
                  target.thumbnailUrl = processed.finalThumbnailUrl;
                }
              } catch {}
            }
          })
        );
      }
    } catch (b2PrepErr: any) {
      console.warn("[Spy Scanner] Non-fatal B2 media pre-upload notice:", b2PrepErr?.message || b2PrepErr);
    }
  }

  const totalBatches = Math.max(1, Math.ceil(mappedAds.length / INGEST_CHUNK_SIZE));
  const fallbackPageId = resolvedPageId || (extractedPageIds[0] ?? "0");
  const fallbackPageName = resolvedPageName || fallbackDisplayName || null;

  if (totalBatches === 1 && shouldUseQStashForWorkerIngestion()) {
    const singlePayload: BatchIngestPayload = {
      creativeScanId,
      trackedPageId,
      pageId: fallbackPageId,
      pageName: fallbackPageName,
      totalExtractedCount: mappedAds.length,
      metaReportedCount,
      ads: mappedAds,
      observedAt: observedAtIso,
      scanQuality,
      batchIndex: 0,
      totalBatches: 1,
      isFinalBatch: true,
    };

    console.log(`[Spy Scanner] 🚀 Dispatching batch of ${singlePayload.ads.length} ads to QStash for decoupled ingestion...`);
    const dispatchRes = await dispatchBatchToQStash(singlePayload);
    if (dispatchRes.success) {
      console.log(`[Spy Scanner] ✅ QStash batch message enqueued (Message ID: ${dispatchRes.messageId})`);
      return { dispatchedViaQStash: true };
    }
    console.warn(`[Spy Scanner] ⚠️ QStash dispatch error (${dispatchRes.error}); falling back to direct batch handler...`);
  }

  console.log(
    `[Spy Scanner] 🔄 Direct local ingestion: processing ${mappedAds.length} ad(s) in ${totalBatches} sequential chunk(s) of <= ${INGEST_CHUNK_SIZE}...`
  );
  const { handleBatchIngest } = await import("../../app/api/qstash/ingest-scan-batch/route");

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    const chunk = mappedAds.slice(
      batchIndex * INGEST_CHUNK_SIZE,
      (batchIndex + 1) * INGEST_CHUNK_SIZE
    );
    const isFinalBatch = batchIndex === totalBatches - 1;
    const chunkPayload: BatchIngestPayload = {
      creativeScanId,
      trackedPageId,
      pageId: fallbackPageId,
      pageName: fallbackPageName,
      totalExtractedCount: mappedAds.length,
      metaReportedCount,
      ads: chunk,
      observedAt: observedAtIso,
      scanQuality,
      batchIndex,
      totalBatches,
      isFinalBatch,
    };

    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const localReq = new Request("http://localhost:3000/api/qstash/ingest-scan-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chunkPayload),
        });
        const res = await handleBatchIngest(localReq);
        if (res.ok) {
          lastErr = null;
          break;
        }
        const errBody = await res.text().catch(() => "");
        const err = new Error(`Chunk ${batchIndex + 1}/${totalBatches} failed (HTTP ${res.status}): ${errBody}`);
        if (res.status < 500) {
          throw err;
        }
        lastErr = err;
      } catch (err: unknown) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }

      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }

    if (lastErr) {
      throw lastErr;
    }
  }

  return { dispatchedViaQStash: false };
}

/**
 * Main function: Run an Ad Spy Extraction Scan using GraphQL Response Interception
 */
export async function scanAdCreatives(
  page: Page,
  trackedPageId: string,
  targetUrl: string,
  creativeScanId: string,
  country: string = "ALL"
): Promise<SpyScanOutcome> {
  const pageRecord = await db.query.trackedPages.findFirst({
    where: eq(trackedPages.id, trackedPageId),
  });
  const collectedAds = new Map<string, ExtractedAdData>();
  const canonicalPageIdsFromFilter = new Map<string, string>(); // pageId -> displayName
  const checkpointedIds = new Set<string>();
  let pendingCheckpointBatch: ExtractedAdData[] = [];
  let hasCaptchaOrBlock = false;
  let isRateLimited = false;
  let graphqlResponseReceived = false;
  let detachRoute: (() => Promise<void>) | null = null;

  initScanCheckpoint(creativeScanId);

  const flushPendingCheckpoint = () => {
    if (pendingCheckpointBatch.length === 0) return;
    appendScanCheckpoint(creativeScanId, pendingCheckpointBatch);
    pendingCheckpointBatch = [];
  };

  const onNewAdCaptured = (ad: ExtractedAdData) => {
    if (checkpointedIds.has(ad.adArchiveId)) return;
    checkpointedIds.add(ad.adArchiveId);
    pendingCheckpointBatch.push(ad);
    if (pendingCheckpointBatch.length >= CHECKPOINT_FLUSH_INTERVAL) {
      flushPendingCheckpoint();
    }
  };

  // Derive normalized domain segments from the search query
  let queryDomainSegments: string[] = [];
  try {
    const parsedTargetUrl = new URL(targetUrl.match(/^https?:\/\//i) ? targetUrl : `https://${targetUrl}`);
    const rawQ = parsedTargetUrl.searchParams.get("q") || "";
    const cleanQ = rawQ.replace(/^"|"$/g, "").trim().toLowerCase();
    if (cleanQ) {
      const STOP_WORDS = new Set(["shop", "store", "converty", "com", "tn", "net", "org", "online", "site", "page", "official", "buy", "deal", "deals"]);
      queryDomainSegments = cleanQ.split(/[.\-_]/).filter((s) => s.length > 2 && !STOP_WORDS.has(s));
    }
  } catch {
    // ignore URL parse errors
  }

  // 1. Response Listener for Meta GraphQL responses
  const handleResponse = async (response: Response) => {
    try {
      const url = response.url();
      if (!url.includes("/api/graphql/") && !url.includes("graphql")) return;

      const status = response.status();
      if (status === 429) {
        isRateLimited = true;
        return;
      }

      if (status !== 200) return;

      const text = await response.text();
      const { parsedAny, hasSecurityBlock } = parseAdJsonPayloadText({
        rawText: text,
        collectedAds,
        canonicalPageIdsFromFilter,
        queryDomainSegments,
        onNewAd: onNewAdCaptured,
      });
      if (parsedAny) graphqlResponseReceived = true;
      if (hasSecurityBlock) hasCaptchaOrBlock = true;
    } catch {
      // response text read error
    }
  };

  const extractFromPageScripts = async (): Promise<number> => {
    try {
      const scriptTexts = await page.evaluate(() => {
        const scripts = Array.from(
          document.querySelectorAll<HTMLScriptElement>(
            'script[type="application/json"], script[data-sjs], script:not([src])'
          )
        );
        const out: string[] = [];
        for (const s of scripts) {
          const content = s.textContent || "";
          if (
            content.length > 100 &&
            (content.includes("ad_archive_id") ||
              content.includes("adArchiveID") ||
              content.includes("ad_archive_nodes") ||
              content.includes("collated_results") ||
              content.includes("dynamic_filter_options"))
          ) {
            out.push(content);
          }
        }
        return out;
      });
      return extractAdsFromScriptTexts({
        scriptTexts,
        collectedAds,
        canonicalPageIdsFromFilter,
        queryDomainSegments,
        onNewAd: onNewAdCaptured,
      });
    } catch {
      return 0;
    }
  };

  page.on("response", handleResponse);

  try {
    detachRoute = await attachMediaAbortRoute(page);

    console.log(`[Spy Scanner] Navigating to: ${targetUrl}`);
    const navStartTime = Date.now();
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: RESPONSE_TIMEOUT_MS,
    });

    const isDirectPageSearch = targetUrl.includes("view_all_page_id=") || targetUrl.includes("search_type=page");
    const initialWaitTime = isDirectPageSearch ? 3500 : 7000;
    await page.waitForTimeout(initialWaitTime);

    // Check page state for authentic CAPTCHA / Security Check challenges
    const isRealCaptcha = await page.evaluate(() => {
      const bodyText = document.body?.innerText || "";
      const hasCaptchaIframe = !!document.querySelector(
        'iframe[src*="captcha"], iframe[src*="recaptcha"], #captcha_dialog'
      );
      const hasChallengeHeading =
        /security check|confirm it'?s you|unusual activity/i.test(document.title || "") ||
        (/security check|confirm it'?s you/i.test(bodyText) && !bodyText.includes("Ad Library"));

      return hasCaptchaIframe || hasChallengeHeading;
    });

    if (isRealCaptcha) {
      return {
        status: "failed",
        extractedCount: 0,
        failureReason: "captcha",
        outcomeDetails: "Meta Ad Library presented a security CAPTCHA block during navigation",
      };
    }

    if (isRateLimited) {
      return {
        status: "failed",
        extractedCount: 0,
        failureReason: "rate_limited",
        outcomeDetails: "HTTP 429 Rate Limit returned by Meta GraphQL endpoint",
      };
    }

    // Attempt to extract result count header from DOM
    let totalTargetAds: number | null = null;
    try {
      const bodyText = await page.innerText("body");
      const parsedCount = parseResultCountFromText(bodyText);
      if (parsedCount.results !== null && parsedCount.results > 0) {
        totalTargetAds = parsedCount.results;
        console.log(`[Spy Scanner] 🎯 Target total ad count from DOM: ~${totalTargetAds} ads`);
      } else if (parsedCount.results === 0) {
        totalTargetAds = 0;
        console.log(`[Spy Scanner] 🎯 Target total ad count from DOM: 0 ads (verified dark/inactive)`);
      }
    } catch {
      // non-fatal count read error
    }

    // 1b. Extract initial SSR ads embedded in <script type="application/json"> tags
    // (Meta renders the first ~20-30 ads in SSR HTML without firing /api/graphql/ pagination XHRs)
    const ssrInitialCount = await extractFromPageScripts();
    if (ssrInitialCount > 0) {
      console.log(`[Spy Scanner] 📦 Extracted ${ssrInitialCount} initial SSR ad(s) from embedded JSON scripts.`);
    }

    // 2. Scroll Loop to trigger GraphQL pagination
    let scrollAttempts = 0;
    let noProgressCount = 0;
    let lastCollectedCount = collectedAds.size;
    const cappedTarget = totalTargetAds !== null ? Math.min(totalTargetAds, MAX_INGEST_CAP) : null;
    const scrollCap = cappedTarget !== null ? Math.min(MAX_SCROLL_ATTEMPTS, Math.max(5, Math.ceil(cappedTarget / 12) + 5)) : MAX_SCROLL_ATTEMPTS;

    console.log(`[Spy Scanner] Beginning scroll loop (max ${scrollCap} attempts, ingest cap: ${MAX_INGEST_CAP}, no progress limit: ${NO_PROGRESS_CAP})...`);

    while (
      scrollAttempts < scrollCap &&
      noProgressCount < NO_PROGRESS_CAP &&
      !(totalTargetAds !== null && collectedAds.size >= totalTargetAds)
    ) {
      if (collectedAds.size >= MAX_INGEST_CAP) {
        console.log(`[Spy Scanner] Reached MAX_INGEST_CAP (${collectedAds.size}/${MAX_INGEST_CAP}). Stopping scroll.`);
        break;
      }

      scrollAttempts++;

      await page.evaluate(() => {
        window.scrollBy({
          top: window.innerHeight * 1.8,
          behavior: "smooth",
        });
      });

      await page.waitForTimeout(SCROLL_WAIT_MS);

      const currentCount = collectedAds.size;
      if (currentCount > lastCollectedCount) {
        const added = currentCount - lastCollectedCount;
        console.log(`[Spy Scanner] Scroll #${scrollAttempts}: +${added} ad(s) captured (total: ${currentCount})`);
        lastCollectedCount = currentCount;
        noProgressCount = 0;
      } else {
        noProgressCount++;
      }

      if (currentCount >= MAX_INGEST_CAP) {
        console.log(`[Spy Scanner] Reached MAX_INGEST_CAP (${currentCount}/${MAX_INGEST_CAP}). Stopping scroll.`);
        break;
      }

      if (totalTargetAds !== null && currentCount >= totalTargetAds) {
        console.log(`[Spy Scanner] Reached target ad count (${currentCount}/${totalTargetAds}). Stopping scroll.`);
        break;
      }
    }

    flushPendingCheckpoint();
    console.log(`[Spy Scanner] Scroll loop completed: ${collectedAds.size} ad creatives captured in ${scrollAttempts} scrolls.`);

    // 3. Fallback: If no GraphQL ads were captured, scrape from DOM elements
    const trackedPageRecord = await db.query.trackedPages.findFirst({
      where: eq(trackedPages.id, trackedPageId),
      columns: { pageId: true, displayName: true, searchType: true, landingPage: true, country: true, workspaceId: true, profilePicUrl: true, brandDomainId: true },
    });
    const fallbackNumericPageId = (trackedPageRecord?.pageId && trackedPageRecord.pageId !== "0" && !trackedPageRecord.pageId.includes("-"))
      ? trackedPageRecord.pageId
      : "0";

    if (collectedAds.size === 0) {
      const lateSsrCount = await extractFromPageScripts();
      if (lateSsrCount > 0) {
        console.log(`[Spy Scanner] 📦 Recovered ${lateSsrCount} ad(s) from embedded JSON scripts.`);
      }
    }

    if (collectedAds.size === 0) {
      console.log("[Spy Scanner] No GraphQL ad payloads captured. Attempting DOM element extraction fallback...");
      const domAds = await extractAdsFromDOM(page, fallbackNumericPageId);
      for (const domAd of domAds) {
        upsertExtractedAd(collectedAds, domAd, onNewAdCaptured);
      }
      flushPendingCheckpoint();
      console.log(`[Spy Scanner] DOM extraction recovered ${domAds.length} ad(s).`);
    }

    const extractedPageIdsSet = new Set<string>();
    for (const adData of collectedAds.values()) {
      if (adData.pageId && adData.pageId !== "0" && adData.pageId.trim() !== "") {
        extractedPageIdsSet.add(adData.pageId.trim());
      }
    }

    const pageInfos = await extractPageIdsFromPage(page).catch(() => []);
    for (const pInfo of pageInfos) {
      if (pInfo.pageId && pInfo.pageId !== "0") {
        extractedPageIdsSet.add(pInfo.pageId.trim());
      }
    }

    for (const pageId of canonicalPageIdsFromFilter.keys()) {
      extractedPageIdsSet.add(pageId);
    }

    const extractedPageIds: string[] = Array.from(extractedPageIdsSet);

    const now = new Date();

    if (collectedAds.size === 0) {
      if (totalTargetAds === 0) {
        console.log(`[Spy Scanner] ℹ️ Verified 0 active ads on Meta for this page. Gracefully concluding scan.`);
        await page.close().catch(() => {});
        await db
          .update(trackedPages)
          .set({
            currentResults: 0,
            adCount: 0,
            lastCreativeScan: now,
            lastSuccessAt: now,
            status: "success",
            updatedAt: now,
          })
          .where(eq(trackedPages.id, trackedPageId));

        return {
          status: "completed",
          extractedCount: 0,
          extractedPageIds,
          outcomeDetails: "Verified 0 active ads running on Meta for this page.",
        };
      }

      return {
        status: "failed",
        extractedCount: 0,
        extractedPageIds,
        failureReason: "payload_not_found",
        outcomeDetails: "No GraphQL ad payloads or DOM ad cards captured during scan",
      };
    }

    // Close heavy browser tab to release RAM immediately
    console.log(`[Spy Scanner] 🧹 Closing heavy Facebook browser tab to free RAM before batch dispatch...`);
    await page.close().catch(() => {});

    // 4. Resolve canonical Page ID and Page Name from extracted metadata
    let resolvedPageId = (trackedPageRecord?.pageId && /^\d{6,25}$/.test(trackedPageRecord.pageId.trim()))
      ? trackedPageRecord.pageId.trim()
      : null;

    let resolvedPageName: string | null = null;

    if (!resolvedPageId) {
      for (const [pId, pName] of canonicalPageIdsFromFilter.entries()) {
        if (/^\d{6,25}$/.test(pId.trim())) {
          resolvedPageId = pId.trim();
          resolvedPageName = pName;
          break;
        }
      }

      if (!resolvedPageId) {
        for (const pId of extractedPageIds) {
          if (/^\d{6,25}$/.test(pId.trim())) {
            resolvedPageId = pId.trim();
            break;
          }
        }
      }

      if (!resolvedPageId) {
        for (const ad of collectedAds.values()) {
          if (ad.pageId && /^\d{6,25}$/.test(ad.pageId.trim())) {
            resolvedPageId = ad.pageId.trim();
            resolvedPageName = ad.pageName;
            break;
          }
        }
      }
    }

    // Always resolve canonical Page Name if still missing
    if (!resolvedPageName) {
      if (resolvedPageId && canonicalPageIdsFromFilter.has(resolvedPageId)) {
        resolvedPageName = canonicalPageIdsFromFilter.get(resolvedPageId) || null;
      } else if (canonicalPageIdsFromFilter.size === 1) {
        resolvedPageName = Array.from(canonicalPageIdsFromFilter.values())[0] || null;
      }

      if (!resolvedPageName) {
        for (const ad of collectedAds.values()) {
          if (ad.pageName && ad.pageName.trim() && (!resolvedPageId || ad.pageId === resolvedPageId || ad.pageId === "0")) {
            resolvedPageName = ad.pageName.trim();
            break;
          }
        }
      }

      if (!resolvedPageName) {
        for (const ad of collectedAds.values()) {
          if (ad.pageName && ad.pageName.trim()) {
            resolvedPageName = ad.pageName.trim();
            break;
          }
        }
      }
    }

    const expectedCount =
      totalTargetAds !== null && totalTargetAds > 0
        ? totalTargetAds
        : typeof (trackedPageRecord as any)?.currentResults === "number" && (trackedPageRecord as any).currentResults > 0
          ? (trackedPageRecord as any).currentResults
          : null;

    const capturedCount = Math.min(collectedAds.size, MAX_INGEST_CAP);
    let finalStatus: "completed" | "partial" = "partial";
    if (expectedCount !== null) {
      // Authoritative complete ONLY if we captured >= 80% of expected active ads (bounded by MAX_INGEST_CAP)
      const threshold = Math.min(expectedCount, MAX_INGEST_CAP) * 0.8;
      finalStatus = capturedCount >= threshold ? "completed" : "partial";
    } else {
      // When no prior or DOM count was available, treat clean natural scroll completion as complete
      // so small catalogs (< 15 ads) also reconcile archived ads.
      finalStatus = noProgressCount >= NO_PROGRESS_CAP && capturedCount > 0 ? "completed" : "partial";
    }

    // 5. Decoupled Page-Batch Ingestion (1 atomic QStash message for <=100 ads; sequential chunked ingest for larger crawls)
    const { dispatchedViaQStash } = await dispatchIngestBatches({
      creativeScanId,
      trackedPageId,
      resolvedPageId,
      resolvedPageName,
      fallbackDisplayName: trackedPageRecord?.displayName || null,
      extractedPageIds,
      metaReportedCount: totalTargetAds,
      observedAtIso: now.toISOString(),
      scanQuality: finalStatus === "completed" ? "complete" : "partial",
      adsList: Array.from(collectedAds.values()),
    });

    cleanupScanCheckpoint(creativeScanId);

    let resolvedProfilePicUrl: string | null = null;
    for (const ad of collectedAds.values()) {
      if (ad.profilePicUrl) {
        resolvedProfilePicUrl = ad.profilePicUrl;
        break;
      }
    }

    const pageCountry = (trackedPageRecord as any)?.country || country || "ALL";
    const shouldUpdateProfilePic =
      Boolean(resolvedProfilePicUrl) &&
      resolvedProfilePicUrl !== trackedPageRecord?.profilePicUrl &&
      (!trackedPageRecord?.profilePicUrl ||
        trackedPageRecord.profilePicUrl.includes("fbcdn.net") ||
        trackedPageRecord.profilePicUrl.includes("facebook.com"));

    const currentDisplayName = trackedPageRecord?.displayName?.trim() || "";
    const isPlaceholderDisplayName =
      !currentDisplayName ||
      currentDisplayName.startsWith("http") ||
      /^\d+$/.test(currentDisplayName) ||
      /^page\s+\d+$/i.test(currentDisplayName) ||
      Boolean(resolvedPageId && currentDisplayName === resolvedPageId);

    const isResolvedNameMeaningful =
      Boolean(resolvedPageName) &&
      !resolvedPageName!.startsWith("http") &&
      !/^\d+$/.test(resolvedPageName!.trim()) &&
      !/^page\s+\d+$/i.test(resolvedPageName!.trim());

    const pageUpdates: any = {
      status: "success",
      ...(dispatchedViaQStash ? {} : { lastCreativeScan: now }),
      lastSuccessAt: now,
      ...(totalTargetAds !== null && totalTargetAds > 0 ? { currentResults: totalTargetAds } : {}),
      ...(shouldUpdateProfilePic ? { profilePicUrl: resolvedProfilePicUrl } : {}),
      ...(isResolvedNameMeaningful && isPlaceholderDisplayName ? { displayName: resolvedPageName } : {}),
      updatedAt: now,
    };

    if (pageUpdates.displayName && trackedPageRecord?.brandDomainId) {
      try {
        await db
          .update(brandDomains)
          .set({ displayName: pageUpdates.displayName, updatedAt: now })
          .where(
            and(
              eq(brandDomains.id, trackedPageRecord.brandDomainId),
              or(
                isNull(brandDomains.displayName),
                eq(brandDomains.displayName, ""),
                eq(brandDomains.displayName, brandDomains.domain),
                sql`${brandDomains.displayName} ~ '^\\d+$'`,
                sql`${brandDomains.displayName} ILIKE 'page %'`
              )
            )
          );
      } catch (bdErr) {
        console.warn("[Spy Scanner] Non-fatal error updating brandDomain displayName:", bdErr);
      }
    }

    if (shouldUpdateProfilePic && trackedPageRecord?.brandDomainId) {
      try {
        await db
          .update(brandDomains)
          .set({ profilePicUrl: resolvedProfilePicUrl, updatedAt: now })
          .where(
            and(
              eq(brandDomains.id, trackedPageRecord.brandDomainId),
              or(
                isNull(brandDomains.profilePicUrl),
                eq(brandDomains.profilePicUrl, ""),
                sql`${brandDomains.profilePicUrl} LIKE '%fbcdn.net%'`,
                sql`${brandDomains.profilePicUrl} LIKE '%facebook.com%'`
              )
            )
          );
      } catch {}
    }

    if (resolvedPageId && resolvedPageId !== "0") {
      let targetDomain: string | null = null;
      const rawCandidates = [
        (trackedPageRecord as any)?.landingPage,
        trackedPageRecord?.displayName,
        (trackedPageRecord as any)?.url,
      ].filter(Boolean);

      const { extractStoreDomain } = await import("../../lib/url-parser");
      for (const candidate of rawCandidates) {
        const extracted = extractStoreDomain(candidate);
        if (extracted) {
          targetDomain = extracted;
          break;
        }
      }

      if (!targetDomain && collectedAds.size > 0) {
        const domainCounts = new Map<string, number>();
        for (const ad of collectedAds.values()) {
          const urlsToCheck = [ad.linkUrl, ...(ad.secondaryProductUrls || [])].filter(Boolean) as string[];
          for (const u of urlsToCheck) {
            const extracted = extractStoreDomain(u);
            if (extracted) {
              domainCounts.set(extracted, (domainCounts.get(extracted) || 0) + 1);
            }
          }
        }
        if (domainCounts.size > 0) {
          let bestDomain: string | null = null;
          let maxCount = 0;
          for (const [dom, count] of domainCounts.entries()) {
            if (count > maxCount) {
              maxCount = count;
              bestDomain = dom;
            }
          }
          if (bestDomain) {
            targetDomain = bestDomain;
          }
        }
      }

      if (targetDomain) {
        try {
          const { getOrCreateBrandDomain, linkPageToDomain } = await import("../../lib/domain-portfolio");
          const effectiveDisplayName = pageUpdates.displayName || trackedPageRecord?.displayName;
          const bDomain = await getOrCreateBrandDomain(targetDomain, effectiveDisplayName, trackedPageRecord?.workspaceId);

          if (trackedPageRecord?.searchType !== "page") {
            pageUpdates.pageRole = "satellite";
            pageUpdates.brandDomainId = bDomain.id;
            pageUpdates.canonicalDomain = bDomain.domain;

            const existingSister = await db.query.trackedPages.findFirst({
              where: eq(trackedPages.pageId, resolvedPageId),
            });

            if (!existingSister) {
              const newPageUrl = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=${resolvedPageId}&search_type=page&media_type=all`;
              await db.insert(trackedPages).values({
                url: newPageUrl,
                pageId: resolvedPageId,
                displayName: resolvedPageName || `Page ${resolvedPageId}`,
                searchType: "page",
                country: pageCountry,
                brandDomainId: bDomain.id,
                workspaceId: bDomain.workspaceId ?? trackedPageRecord?.workspaceId,
                pageRole: "primary",
                canonicalDomain: bDomain.domain,
                status: "success",
                currentResults: collectedAds.size,
                lastChecked: now,
                lastSuccessAt: now,
                lastCreativeScan: now,
              });
            } else {
              await linkPageToDomain(existingSister.id, bDomain.id, "primary", { forceReassign: false });
            }
          } else {
            pageUpdates.brandDomainId = bDomain.id;
            pageUpdates.canonicalDomain = bDomain.domain;
            if (!trackedPageRecord?.landingPage) {
              pageUpdates.landingPage = bDomain.domain;
            }
            await linkPageToDomain(trackedPageId, bDomain.id, "primary", { forceReassign: false });
          }

          // Backfill any products of this domain that were missing page_id
          try {
            await db
              .update(scrapedProducts)
              .set({
                pageId: resolvedPageId,
                brandDomainId: bDomain.id,
                workspaceId: bDomain.workspaceId ?? trackedPageRecord?.workspaceId,
                updatedAt: now,
              })
              .where(
                and(
                  eq(scrapedProducts.domain, targetDomain),
                  or(isNull(scrapedProducts.pageId), eq(scrapedProducts.pageId, "0"))
                )
              );
          } catch (prodErr) {
            console.warn("[Spy Scanner] Non-fatal error backfilling scraped_products by domain:", prodErr);
          }
        } catch (domainErr) {
          console.warn("[Spy Scanner] Non-fatal error managing brand domain portfolio:", domainErr);
        }
      } else if (!trackedPageRecord?.pageId || trackedPageRecord.pageId === "0") {
        pageUpdates.pageId = resolvedPageId;
        pageUpdates.searchType = "page";
        pageUpdates.url = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=${resolvedPageId}&search_type=page&media_type=all`;
        if (isResolvedNameMeaningful && isPlaceholderDisplayName) {
          pageUpdates.displayName = resolvedPageName;
        }
      }

      if (collectedAds.size > 0 && resolvedPageId) {
        try {
          const allArchiveIds = Array.from(collectedAds.keys()).slice(0, MAX_INGEST_CAP);
          for (let i = 0; i < allArchiveIds.length; i += 500) {
            const idSlice = allArchiveIds.slice(i, i + 500);
            await db.execute(sql`
              UPDATE ads
              SET page_id = ${resolvedPageId},
                  page_name = COALESCE(NULLIF(${resolvedPageName || null}, ''), page_name),
                  updated_at = NOW()
              WHERE (page_id = '0' OR page_id IS NULL OR page_id = '')
                AND ad_archive_id IN (${sql.join(idSlice.map((id) => sql`${id}`), sql`, `)})
            `);
          }
        } catch (adErr) {
          console.warn("[Spy Scanner] Non-fatal error backfilling ads with resolvedPageId:", adErr);
        }
      }

      if (targetDomain && targetDomain.includes(".")) {
        try {
          await db.execute(sql`
            UPDATE scraped_products
            SET page_id = COALESCE(page_id, ${resolvedPageId}),
                workspace_id = COALESCE(${pageRecord?.workspaceId || null}, workspace_id),
                brand_domain_id = COALESCE(${pageRecord?.brandDomainId || null}, brand_domain_id),
                updated_at = NOW()
            WHERE (lower(domain) = ${targetDomain.toLowerCase().trim()} OR url ILIKE ${`%${targetDomain.trim()}%`})
              AND (page_id IS NULL OR page_id = '0' OR workspace_id IS NULL OR workspace_id != ${pageRecord?.workspaceId || null})
          `);
        } catch (prodErr) {
          console.warn("[Spy Scanner] Non-fatal error backfilling scraped_products:", prodErr);
        }
      }

      if (pageRecord?.workspaceId && resolvedPageId) {
        try {
          await db.execute(sql`
            UPDATE scraped_products
            SET workspace_id = ${pageRecord.workspaceId},
                brand_domain_id = COALESCE(${pageRecord.brandDomainId || null}, brand_domain_id),
                updated_at = NOW()
            WHERE page_id = ${resolvedPageId}
              AND (workspace_id IS NULL OR workspace_id != ${pageRecord.workspaceId})
          `);
        } catch (prodErr) {
          console.warn("[Spy Scanner] Non-fatal error syncing scraped_products workspace_id by resolvedPageId:", prodErr);
        }
      }
    }

    await db
      .update(trackedPages)
      .set(pageUpdates)
      .where(eq(trackedPages.id, trackedPageId));

    return {
      status: finalStatus,
      extractedCount: capturedCount,
      newProductsCount: 0,
      extractedPageIds,
      deferredIngestion: dispatchedViaQStash,
      outcomeDetails: `Successfully extracted and dispatched ${capturedCount} ad creatives (decoupled page-batch ingestion).`,
    };
  } catch (err: any) {
    const isTimeout =
      err?.name === "TimeoutError" ||
      /timeout|timed\s*out/i.test(err?.message || "");
    const failureReason = isTimeout ? "timeout" : "parse_error";

    // Attempt partial checkpoint recovery so deep crawls are not lost on tab crash/timeout
    flushPendingCheckpoint();
    const { ads: diskAds, skippedCorruptLines } = readScanCheckpoint(creativeScanId);
    if (skippedCorruptLines > 0) {
      console.warn(`[Spy Scanner] ⚠️ Skipped ${skippedCorruptLines} corrupt checkpoint line(s) during recovery.`);
    }

    const mergedRecovered = new Map<string, ExtractedAdData>();
    for (const ad of diskAds) {
      mergedRecovered.set(ad.adArchiveId, ad);
    }
    for (const [id, ad] of collectedAds.entries()) {
      mergedRecovered.set(id, ad);
    }

    const recoveredList = Array.from(mergedRecovered.values()).slice(0, MAX_INGEST_CAP);
    if (recoveredList.length > 0) {
      console.warn(
        `[Spy Scanner] 🛡️ Recovering ${recoveredList.length} checkpointed ad(s) after error (${err?.message || failureReason})...`
      );
      try {
        if (!page.isClosed()) {
          await page.close().catch(() => {});
        }

        const recoveredPageIdsSet = new Set<string>();
        for (const pId of canonicalPageIdsFromFilter.keys()) {
          recoveredPageIdsSet.add(pId);
        }
        for (const ad of recoveredList) {
          if (ad.pageId && ad.pageId !== "0" && ad.pageId.trim() !== "") {
            recoveredPageIdsSet.add(ad.pageId.trim());
          }
        }
        const recoveredPageIds = Array.from(recoveredPageIdsSet);

        let recoveredResolvedPageId =
          pageRecord?.pageId && /^\d{6,25}$/.test(pageRecord.pageId.trim())
            ? pageRecord.pageId.trim()
            : null;
        let recoveredResolvedPageName: string | null = null;

        if (!recoveredResolvedPageId) {
          for (const [pId, pName] of canonicalPageIdsFromFilter.entries()) {
            if (/^\d{6,25}$/.test(pId.trim())) {
              recoveredResolvedPageId = pId.trim();
              recoveredResolvedPageName = pName;
              break;
            }
          }
        }
        if (!recoveredResolvedPageId) {
          for (const ad of recoveredList) {
            if (ad.pageId && /^\d{6,25}$/.test(ad.pageId.trim())) {
              recoveredResolvedPageId = ad.pageId.trim();
              recoveredResolvedPageName = ad.pageName;
              break;
            }
          }
        }

        const { dispatchedViaQStash: recoveredDeferred } = await dispatchIngestBatches({
          creativeScanId,
          trackedPageId,
          resolvedPageId: recoveredResolvedPageId,
          resolvedPageName: recoveredResolvedPageName,
          fallbackDisplayName: pageRecord?.displayName || null,
          extractedPageIds: recoveredPageIds,
          metaReportedCount: null,
          observedAtIso: new Date().toISOString(),
          scanQuality: "partial",
          adsList: recoveredList,
        });

        cleanupScanCheckpoint(creativeScanId);
        return {
          status: "partial",
          extractedCount: recoveredList.length,
          newProductsCount: 0,
          extractedPageIds: recoveredPageIds,
          deferredIngestion: recoveredDeferred,
          outcomeDetails: `Recovered and ingested ${recoveredList.length} partial ad creatives after interruption: ${err?.message || failureReason}`,
        };
      } catch (recoveryErr: any) {
        console.error(
          `[Spy Scanner] ❌ Partial checkpoint recovery dispatch failed (keeping checkpoint on disk):`,
          recoveryErr?.message || recoveryErr
        );
      }
    }

    return {
      status: "failed",
      extractedCount: recoveredList.length,
      newProductsCount: 0,
      failureReason,
      outcomeDetails: err.message || "Creative scan failed",
    };
  } finally {
    page.off("response", handleResponse);
    if (detachRoute) {
      await detachRoute();
    }
  }
}
