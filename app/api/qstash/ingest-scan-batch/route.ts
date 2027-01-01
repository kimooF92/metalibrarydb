import { NextRequest, NextResponse } from "next/server";
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { db } from "@/db";
import { ads, adObservations, creativeScans, trackedPages, scanHistory } from "@/db/schema";
import { eq, and, sql, inArray, desc, isNull, or } from "drizzle-orm";
import { BatchIngestPayloadSchema, type RawAdItem } from "@/lib/qstash-types";
import { linkAndAutoScrapeProduct } from "@/lib/product-ingest";
import { reconcileArchivedAds } from "@/lib/ad-reconciliation";
import { deleteByPrefix, invalidateWorkspaceEntities } from "@/lib/cache-service";
import { checkAndRecordBreakout } from "@/lib/breakout-detector";
import { timingSafeEqual } from "@/lib/auth";
import {
  batchFindProductIdsByUrls,
  normalizeProductUrl,
  syncMatchedProductsAndBackfillPageAds,
} from "@/lib/product-url-matcher";
import { buildAdConflictUpdateSet, isProductAutoScrapeCandidate } from "@/lib/ad-upsert-utils";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // 60s execution budget on Vercel

export async function handleBatchIngest(req: Request | NextRequest) {
  try {
    const rawBody = await req.json();
    const parseResult = BatchIngestPayloadSchema.safeParse(rawBody);

    if (!parseResult.success) {
      // 400 Bad Request is non-retryable by QStash, preventing poison pill retry loops
      return NextResponse.json(
        { error: "Invalid payload structure", details: parseResult.error.format() },
        { status: 400 }
      );
    }

    const {
      creativeScanId,
      trackedPageId,
      pageId,
      scanQuality,
      ads: batchAds,
      observedAt,
      metaReportedCount,
      totalExtractedCount,
      totalBatches,
      isFinalBatch,
    } = parseResult.data;

    // 1. Authorize Scan & Page Relation (Derive workspaceId from DB to guarantee tenant isolation)
    const [pageRecord] = await db
      .select({
        id: trackedPages.id,
        pageId: trackedPages.pageId,
        workspaceId: trackedPages.workspaceId,
        displayName: trackedPages.displayName,
        brandDomainId: trackedPages.brandDomainId,
      })
      .from(trackedPages)
      .where(eq(trackedPages.id, trackedPageId))
      .limit(1);

    if (!pageRecord) {
      return NextResponse.json({ error: "Tracked page not found" }, { status: 400 });
    }

    const [scanRecord] = await db
      .select({ id: creativeScans.id })
      .from(creativeScans)
      .where(
        and(
          eq(creativeScans.id, creativeScanId),
          eq(creativeScans.trackedPageId, trackedPageId)
        )
      )
      .limit(1);

    if (!scanRecord) {
      return NextResponse.json({ error: "Creative scan does not belong to page" }, { status: 400 });
    }

    // 2. De-duplicate ads in memory by adArchiveId before bulk inserting
    const adMap = new Map<string, RawAdItem>();
    for (const ad of batchAds) {
      const existing = adMap.get(ad.adArchiveId);
      if (!existing) {
        adMap.set(ad.adArchiveId, { ...ad });
      } else {
        existing.duplicationCount = Math.max(existing.duplicationCount, ad.duplicationCount);
        existing.isActive = existing.isActive || ad.isActive;
        if (!existing.caption && ad.caption) existing.caption = ad.caption;
        if (!existing.title && ad.title) existing.title = ad.title;
        if (!existing.ctaText && ad.ctaText) existing.ctaText = ad.ctaText;
        if (!existing.linkUrl && ad.linkUrl) existing.linkUrl = ad.linkUrl;
        if (!existing.thumbnailUrl && ad.thumbnailUrl) existing.thumbnailUrl = ad.thumbnailUrl;
        if (existing.mediaUrls.length === 0 && ad.mediaUrls.length > 0) existing.mediaUrls = ad.mediaUrls;
        if (ad.secondaryProductUrls?.length) {
          existing.secondaryProductUrls = Array.from(
            new Set([...(existing.secondaryProductUrls || []), ...ad.secondaryProductUrls])
          );
        }
      }
    }
    const uniqueAds = Array.from(adMap.values());

    const archiveIdToUuid = new Map<string, string>();
    const adArchiveToProductId = new Map<string, string>();
    const matchedProductIds = new Set<string>();
    const CHUNK_SIZE = 50;

    // 3. Fast Bulk Upsert into `ads` table in chunks of 50
    if (uniqueAds.length > 0) {
      // Auto-link incoming ads with existing scraped_products matching landing URLs ($0 API tokens)
      const batchUrls: string[] = [];
      for (const a of uniqueAds) {
        if (a.linkUrl && a.linkUrl.trim()) batchUrls.push(a.linkUrl);
        if (a.secondaryProductUrls?.length) {
          for (const sec of a.secondaryProductUrls) {
            if (sec && sec.trim()) batchUrls.push(sec);
          }
        }
      }
      const urlMatcher = await batchFindProductIdsByUrls(batchUrls);
      const observedDate = new Date(observedAt);

      for (let i = 0; i < uniqueAds.length; i += CHUNK_SIZE) {
        const chunk = uniqueAds.slice(i, i + CHUNK_SIZE);
        const adInsertValues = chunk.map((a) => {
          let prodId = urlMatcher.getProductId(a.linkUrl);
          if (!prodId && a.secondaryProductUrls?.length) {
            for (const secUrl of a.secondaryProductUrls) {
              const hit = urlMatcher.getProductId(secUrl);
              if (hit) {
                prodId = hit;
                break;
              }
            }
          }
          if (prodId) {
            matchedProductIds.add(prodId);
          }

          return {
            adArchiveId: a.adArchiveId,
            pageId: a.pageId || pageId,
            pageName: a.pageName || pageRecord.displayName,
            startedRunningOn: a.startedRunningOn ? new Date(a.startedRunningOn) : null,
            caption: a.caption,
            title: a.title,
            ctaText: a.ctaText,
            linkUrl: a.linkUrl,
            productId: prodId,
            mediaType: a.mediaType,
            mediaUrls: a.mediaUrls,
            thumbnailUrl: a.thumbnailUrl,
            firstSeenAt: observedDate,
            lastSeenAt: observedDate,
            updatedAt: new Date(),
            isArchived: false,
            archivedAt: null,
          };
        });

        const upsertedChunk = await db
          .insert(ads)
          .values(adInsertValues)
          .onConflictDoUpdate({
            target: ads.adArchiveId,
            set: buildAdConflictUpdateSet(observedDate),
          })
          .returning({ id: ads.id, adArchiveId: ads.adArchiveId, productId: ads.productId });

        for (const row of upsertedChunk) {
          archiveIdToUuid.set(row.adArchiveId, row.id);
          if (row.productId) {
            adArchiveToProductId.set(row.adArchiveId, row.productId);
            matchedProductIds.add(row.productId);
          }
        }
      }

      // 4. Bulk Insert & Update `ad_observations` table
      const existingObs = await db
        .select({
          id: adObservations.id,
          adId: adObservations.adId,
          duplicationCount: adObservations.duplicationCount,
          isActive: adObservations.isActive,
        })
        .from(adObservations)
        .where(eq(adObservations.creativeScanId, creativeScanId));

      const existingMap = new Map(existingObs.map((o) => [o.adId, o]));
      const newObservations: Array<typeof adObservations.$inferInsert> = [];

      for (const ad of uniqueAds) {
        const adUuid = archiveIdToUuid.get(ad.adArchiveId);
        if (!adUuid) continue;

        const existing = existingMap.get(adUuid);
        if (existing) {
          await db
            .update(adObservations)
            .set({
              duplicationCount: Math.max(ad.duplicationCount, existing.duplicationCount),
              isActive: ad.isActive,
              observedAt: observedDate,
            })
            .where(eq(adObservations.id, existing.id));
        } else {
          newObservations.push({
            creativeScanId,
            adId: adUuid,
            trackedPageId,
            isActive: ad.isActive,
            duplicationCount: ad.duplicationCount,
            collationId: ad.collationId || null,
            observedAt: observedDate,
          });
        }
      }

      if (newObservations.length > 0) {
        for (let i = 0; i < newObservations.length; i += CHUNK_SIZE) {
          await db.insert(adObservations).values(newObservations.slice(i, i + CHUNK_SIZE));
        }
      }

      // Reactivate any prior inactive observations for these canonical ads
      const canonicalAdIds = Array.from(archiveIdToUuid.values());
      if (canonicalAdIds.length > 0) {
        await db
          .update(adObservations)
          .set({ isActive: true })
          .where(
            and(
              inArray(adObservations.adId, canonicalAdIds),
              eq(adObservations.isActive, false)
            )
          );
      }

      // 5. Breakout Detection & Chained E-Commerce Product Linking/Scraping
      const resolvedUnmatchedUrls = new Map<string, string | null>();
      for (const ad of uniqueAds) {
        const adUuid = archiveIdToUuid.get(ad.adArchiveId);
        if (adUuid && ad.duplicationCount >= 3) {
          checkAndRecordBreakout({
            adId: adUuid,
            adArchiveId: ad.adArchiveId,
            pageId: ad.pageId || pageId,
            brandName: ad.pageName || pageRecord.displayName || "Brand",
            trackedPageId,
            currentDuplication: ad.duplicationCount,
            startedRunningOn: ad.startedRunningOn ? new Date(ad.startedRunningOn) : null,
            firstSeenAt: observedDate,
            lastSeenAt: observedDate,
            mediaType: ad.mediaType,
            linkUrl: ad.linkUrl || null,
            isActive: ad.isActive,
          }).catch((err) =>
            console.warn("[QStash Batch Ingest] Breakout check notice:", err?.message || err)
          );
        }

        const alreadyLinkedProductId =
          adArchiveToProductId.get(ad.adArchiveId) ||
          urlMatcher.getProductId(ad.linkUrl) ||
          (ad.secondaryProductUrls?.map((u) => urlMatcher.getProductId(u)).find(Boolean) ?? null);
        const candidateProductUrl =
          ad.linkUrl && isProductAutoScrapeCandidate(ad.linkUrl, ad.ctaText)
            ? ad.linkUrl
            : ad.secondaryProductUrls?.find((u) => isProductAutoScrapeCandidate(u, ad.ctaText)) || null;
        if (adUuid && !alreadyLinkedProductId && candidateProductUrl) {
          const normKey = normalizeProductUrl(candidateProductUrl) || candidateProductUrl;
          if (resolvedUnmatchedUrls.has(normKey)) {
            const cachedProdId = resolvedUnmatchedUrls.get(normKey);
            if (cachedProdId) {
              await db
                .update(ads)
                .set({ productId: cachedProdId, updatedAt: new Date() })
                .where(and(eq(ads.id, adUuid), isNull(ads.productId)));
              matchedProductIds.add(cachedProdId);
            }
          } else {
            try {
              const prodRes = await linkAndAutoScrapeProduct({
                adId: adUuid,
                linkUrl: candidateProductUrl,
                pageId: ad.pageId || pageId,
                adCopy: ad.caption,
                workspaceId: pageRecord.workspaceId,
              });
              resolvedUnmatchedUrls.set(normKey, prodRes?.productId || null);
              if (prodRes?.productId) {
                matchedProductIds.add(prodRes.productId);
              }
            } catch (prodErr: any) {
              console.warn("[QStash Batch Ingest] Auto-scrape product notice:", prodErr?.message || prodErr);
            }
          }
        }
      }
    }

    const isAuthoritativeComplete = scanQuality === "complete";
    const resolvedExtractedCount =
      totalExtractedCount > 0 ? totalExtractedCount : uniqueAds.length;
    const effectiveIsFinalBatch = isFinalBatch ?? true;

    // 6. Update Scan Status (Keep 'running' on intermediate chunks; finalize only on final batch)
    if (!effectiveIsFinalBatch) {
      await db
        .update(creativeScans)
        .set({
          extractedCount: resolvedExtractedCount,
          outcomeDetails: `Ingesting batch chunk (${uniqueAds.length} ads in chunk, ${resolvedExtractedCount} total)`,
        })
        .where(eq(creativeScans.id, creativeScanId));

      return NextResponse.json({
        success: true,
        creativeScanId,
        ingestedCount: uniqueAds.length,
        isFinalBatch: false,
      });
    }

    await db
      .update(creativeScans)
      .set({
        status: isAuthoritativeComplete ? "completed" : "partial",
        extractedCount: resolvedExtractedCount,
        failureReason: null,
        outcomeDetails: isAuthoritativeComplete
          ? `Scan completed with ${resolvedExtractedCount} ads ingested`
          : `Partial scan batch ingested with ${resolvedExtractedCount} ads`,
        finishedAt: new Date(),
      })
      .where(eq(creativeScans.id, creativeScanId));

    // 7. Delayed Archive Reconciliation (Safely runs ONLY on final authoritative complete scans)
    if (isAuthoritativeComplete) {
      const activeArchiveIds = new Set(
        uniqueAds.filter((a) => a.isActive).map((a) => a.adArchiveId)
      );
      if ((totalBatches ?? 1) > 1) {
        const allObservedRows = await db
          .select({ adArchiveId: ads.adArchiveId })
          .from(adObservations)
          .innerJoin(ads, eq(adObservations.adId, ads.id))
          .where(
            and(
              eq(adObservations.creativeScanId, creativeScanId),
              eq(adObservations.isActive, true)
            )
          );
        for (const row of allObservedRows) {
          if (row.adArchiveId) activeArchiveIds.add(row.adArchiveId);
        }
      }

      await reconcileArchivedAds(
        trackedPageId,
        creativeScanId,
        activeArchiveIds,
        new Date(observedAt),
        { isFullScan: true }
      ).catch((err) =>
        console.warn("[QStash Batch Ingest] Archive reconciliation notice:", err?.message || err)
      );
    } else {
      console.warn(`[QStash Batch Ingest] ⚠️ Skipping archival reconciliation: scanQuality is '${scanQuality}' (partial/unclear).`);
    }

    // 8. Synchronize Tracked Page Counts & History (Both Meta Live Volume & Stored Creatives)
    const targetPageId = pageRecord.pageId || pageId;
    let activeCreativeCount = uniqueAds.filter((a) => a.isActive).length;
    try {
      const [activeCreativesRes] = await db
        .select({ count: sql<number>`count(distinct ${ads.id})` })
        .from(ads)
        .where(
          and(
            eq(ads.pageId, targetPageId),
            eq(ads.isArchived, false)
          )
        );
      if (activeCreativesRes?.count !== undefined) {
        activeCreativeCount = Number(activeCreativesRes.count);
      }
    } catch (countErr) {
      console.warn("[QStash Batch Ingest] Non-fatal error counting active creatives:", countErr);
    }

    const nowTimestamp = new Date(observedAt);
    const trackedPageUpdates: Record<string, any> = {
      status: "success",
      adCount: activeCreativeCount,
      lastCreativeScan: nowTimestamp,
      lastSuccessAt: nowTimestamp,
      updatedAt: new Date(),
    };

    const currentDisplayName = pageRecord.displayName?.trim() || "";
    const isPlaceholderDisplayName =
      !currentDisplayName ||
      currentDisplayName.startsWith("http") ||
      /^\d+$/.test(currentDisplayName) ||
      /^page\s+\d+$/i.test(currentDisplayName) ||
      Boolean(pageRecord.pageId && currentDisplayName === pageRecord.pageId);

    const candidatePageName =
      parseResult.data.pageName?.trim() ||
      uniqueAds.find(
        (a) =>
          a.pageName &&
          a.pageName.trim() &&
          !a.pageName.startsWith("http") &&
          !/^\d+$/.test(a.pageName.trim()) &&
          !/^page\s+\d+$/i.test(a.pageName.trim())
      )?.pageName?.trim();

    if (candidatePageName && isPlaceholderDisplayName) {
      trackedPageUpdates.displayName = candidatePageName;
    }

    if (typeof metaReportedCount === "number" && metaReportedCount >= 0) {
      trackedPageUpdates.currentResults = metaReportedCount;
      trackedPageUpdates.lastChecked = nowTimestamp;
    }

    await db
      .update(trackedPages)
      .set(trackedPageUpdates)
      .where(eq(trackedPages.id, trackedPageId));

    if (trackedPageUpdates.displayName && pageRecord.brandDomainId) {
      try {
        const { brandDomains } = await import("@/db/schema");
        await db
          .update(brandDomains)
          .set({ displayName: trackedPageUpdates.displayName, updatedAt: new Date() })
          .where(
            and(
              eq(brandDomains.id, pageRecord.brandDomainId),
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
        console.warn("[QStash Batch Ingest] Non-fatal error updating brandDomain displayName:", bdErr);
      }
    }

    if (typeof metaReportedCount === "number" && metaReportedCount >= 0) {
      try {
        const [latestScan] = await db
          .select({
            id: scanHistory.id,
            results: scanHistory.results,
            checkedAt: scanHistory.checkedAt,
          })
          .from(scanHistory)
          .where(eq(scanHistory.trackedPageId, trackedPageId))
          .orderBy(desc(scanHistory.checkedAt))
          .limit(1);

        const isRecent = latestScan?.checkedAt && (Date.now() - new Date(latestScan.checkedAt).getTime()) < 15 * 60 * 1000;
        if (latestScan && (isRecent || latestScan.results === null)) {
          await db
            .update(scanHistory)
            .set({
              creativeScannedAt: nowTimestamp,
              ...(latestScan.results === null ? { results: metaReportedCount } : {}),
            })
            .where(eq(scanHistory.id, latestScan.id));
        } else if (!latestScan || latestScan.results !== metaReportedCount) {
          await db.insert(scanHistory).values({
            trackedPageId,
            results: metaReportedCount,
            status: "success",
            checkedAt: nowTimestamp,
            creativeScannedAt: nowTimestamp,
          });
        }
      } catch (historyErr) {
        console.warn("[QStash Batch Ingest] Non-fatal error recording scan_history:", historyErr);
      }
    }

    // 8b. Backfill any unlinked page ads to matching products & refresh matched products
    await syncMatchedProductsAndBackfillPageAds({
      trackedPageId,
      pageId: targetPageId,
      workspaceId: pageRecord.workspaceId,
      brandDomainId: pageRecord.brandDomainId,
      matchedProductIds,
      now: nowTimestamp,
    });

    const { processScriptScan } = await import("@/lib/script-pilot");
    await processScriptScan(pageRecord.workspaceId, creativeScanId, isAuthoritativeComplete);

    // 9. Invalidate Workspace, Brand & Product Caches
    if (pageRecord.workspaceId) {
      const wsId = pageRecord.workspaceId;
      const targetPageKey = (pageRecord.pageId || pageId || "").toLowerCase();
      const brandPrefixes = Array.from(
        new Set([targetPageKey, trackedPageId.toLowerCase()].filter(Boolean))
      );
      await Promise.allSettled([
        invalidateWorkspaceEntities(wsId),
        ...brandPrefixes.map((key) => deleteByPrefix(`cache:brand:${wsId}:${key}:`)),
      ]);
    }

    return NextResponse.json({
      success: true,
      creativeScanId,
      ingestedCount: uniqueAds.length,
    });
  } catch (error: any) {
    console.error("[QStash Batch Ingest Error]:", error);
    // 500 triggers QStash automatic retry with exponential backoff
    return NextResponse.json(
      { error: "Internal processing error", message: error?.message },
      { status: 500 }
    );
  }
}

// Fail-Closed Signature Verification Wrapper
export async function POST(req: Request | NextRequest) {
  // 1. Fast-path authorization: If caller provides valid internal API secret or APP_PASSWORD
  const apiSecretHeader = req.headers.get("x-api-secret");
  const authHeader = req.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.substring(7) : null;
  const configuredApiSecret = process.env.API_SECRET || process.env.APP_PASSWORD;

  const isAuthorizedSecret =
    Boolean(configuredApiSecret) &&
    ((apiSecretHeader && timingSafeEqual(apiSecretHeader, configuredApiSecret!)) ||
      (bearerToken && timingSafeEqual(bearerToken, configuredApiSecret!)));

  if (isAuthorizedSecret) {
    return handleBatchIngest(req);
  }

  // 2. Cryptographic signature verification via Upstash QStash
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;

  if (!currentSigningKey || !nextSigningKey) {
    // Only permit unauthenticated bypass strictly during local development
    if (process.env.NODE_ENV === "development") {
      return handleBatchIngest(req);
    }
    console.error("[QStash Error] Missing QSTASH_CURRENT_SIGNING_KEY or QSTASH_NEXT_SIGNING_KEY in environment");
    return NextResponse.json(
      { error: "Server configuration missing: QStash signing keys are required." },
      { status: 500 }
    );
  }

  const verified = verifySignatureAppRouter(handleBatchIngest, {
    currentSigningKey,
    nextSigningKey,
    clockTolerance: 60,
  });

  return verified(req);
}
