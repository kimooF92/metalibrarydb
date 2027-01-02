import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { ads, scrapedProducts } from "@/db/schema";
import { count, sql, and, eq, exists } from "drizzle-orm";
import { validateApiSecret, getRoleFromRequest } from "@/lib/api-guard";
import { PRIVATE_AUTH_VARY, PRIVATE_READ_CACHE_CONTROL } from "@/lib/http-cache";
import { getActiveWorkspace } from "@/lib/workspace-server";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

// In-memory cache for product stats (60s TTL) keyed by workspaceId
interface CachedStats {
  data: {
    totalProducts: number;
    successfulProducts: number;
    pendingProducts: number;
    withOffersCount: number;
    favoritesCount: number;
    newThisWeekCount: number;
    evergreenCount: number;
    activeCount: number;
    inactiveCount: number;
    platforms: {
      shopify: number;
      youcan: number;
      woocommerce: number;
    };
    nicheCounts: {
      category: string;
      subCategory: string | null;
      count: number;
    }[];
  };
  timestamp: number;
}

const cachedStatsMap = new Map<string, CachedStats>();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds

export async function GET(req: NextRequest) {
  const authError = await validateApiSecret(req);
  if (authError) return authError;

  try {
    const activeWorkspace = await getActiveWorkspace(req);
    const { searchParams } = new URL(req.url);
    const forceRefresh = searchParams.get("refresh") === "true";

    const role = (await getRoleFromRequest(req)) || "admin";
    const cacheKey = `${activeWorkspace.id}:${role}`;
    const now = Date.now();
    const cachedStats = cachedStatsMap.get(cacheKey);
    if (!forceRefresh && cachedStats && now - cachedStats.timestamp < CACHE_TTL_MS) {
      return NextResponse.json(
        {
          success: true,
          stats: cachedStats.data,
          cached: true,
        },
        {
          headers: {
            "Cache-Control": PRIVATE_READ_CACHE_CONTROL,
            Vary: PRIVATE_AUTH_VARY,
          },
        }
      );
    }

    const favColumn = role === "staff" ? scrapedProducts.isFavoriteStaff : scrapedProducts.isFavorite;
    const hasOlderAd = exists(
      db
        .select({ one: sql`1` })
        .from(ads)
        .where(
          and(
            eq(ads.productId, scrapedProducts.id),
            sql`COALESCE(${ads.startedRunningOn}, ${ads.firstSeenAt}) <= NOW() - INTERVAL '30 days'`,
          ),
        ),
    );

    // Execute summary queries in parallel scoped to active workspace
    const [productStatsRows, activeAdsStatsRows, nicheCountRows] = await Promise.all([
      db
        .select({
          total: count(),
          withOffers: sql<number>`COUNT(CASE WHEN ${scrapedProducts.discountOrOffer} IS NOT NULL AND ${scrapedProducts.discountOrOffer} != '' THEN 1 END)`.mapWith(Number),
          favoritesCount: sql<number>`COUNT(CASE WHEN ${favColumn} = true THEN 1 END)`.mapWith(Number),
          successful: sql<number>`COUNT(CASE WHEN ${scrapedProducts.scrapeStatus} = 'success' THEN 1 END)`.mapWith(Number),
          pending: sql<number>`COUNT(CASE WHEN ${scrapedProducts.scrapeStatus} NOT IN ('success', 'deleted', 'ignored') OR ${scrapedProducts.currentPrice} IS NULL THEN 1 END)`.mapWith(Number),
          newThisWeek: sql<number>`COUNT(CASE WHEN ${scrapedProducts.createdAt} >= NOW() - INTERVAL '7 days' THEN 1 END)`.mapWith(Number),
          evergreenCount: sql<number>`COUNT(CASE WHEN ${scrapedProducts.createdAt} <= NOW() - INTERVAL '30 days' OR ${hasOlderAd} THEN 1 END)`.mapWith(Number),
          shopifyCount: sql<number>`COUNT(CASE WHEN LOWER(${scrapedProducts.storePlatform}) LIKE '%shopify%' THEN 1 END)`.mapWith(Number),
          youcanCount: sql<number>`COUNT(CASE WHEN LOWER(${scrapedProducts.storePlatform}) LIKE '%youcan%' THEN 1 END)`.mapWith(Number),
          woocommerceCount: sql<number>`COUNT(CASE WHEN LOWER(${scrapedProducts.storePlatform}) LIKE '%woocommerce%' THEN 1 END)`.mapWith(Number),
        })
        .from(scrapedProducts)
        .where(
          and(
            sql`${scrapedProducts.scrapeStatus} NOT IN ('deleted', 'ignored')`,
            eq(scrapedProducts.workspaceId, activeWorkspace.id)
          )
        ),

      db
        .select({
          activeDistinctCount: sql<number>`COUNT(DISTINCT ${ads.productId})`.mapWith(Number),
        })
        .from(ads)
        .innerJoin(scrapedProducts, eq(ads.productId, scrapedProducts.id))
        .where(
          and(
            sql`${ads.productId} IS NOT NULL AND (${ads.isArchived} = false OR ${ads.isArchived} IS NULL)`,
            eq(scrapedProducts.workspaceId, activeWorkspace.id)
          )
        ),

      db
        .select({
          category: scrapedProducts.category,
          subCategory: scrapedProducts.subCategory,
          count: count(),
        })
        .from(scrapedProducts)
        .where(
          and(
            sql`${scrapedProducts.scrapeStatus} NOT IN ('deleted', 'ignored')`,
            eq(scrapedProducts.workspaceId, activeWorkspace.id),
            sql`${scrapedProducts.category} IS NOT NULL AND ${scrapedProducts.category} != ''`
          )
        )
        .groupBy(scrapedProducts.category, scrapedProducts.subCategory),
    ]);

    const baseStats = productStatsRows[0] || ({} as any);
    const activeCount = Number(activeAdsStatsRows[0]?.activeDistinctCount) || 0;
    const total = Number(baseStats.total) || 0;
    const inactiveCount = Math.max(0, total - activeCount);

    const statsData = {
      totalProducts: total,
      successfulProducts: Number(baseStats.successful) || 0,
      pendingProducts: Number(baseStats.pending) || 0,
      withOffersCount: Number(baseStats.withOffers) || 0,
      favoritesCount: Number(baseStats.favoritesCount) || 0,
      newThisWeekCount: Number(baseStats.newThisWeek) || 0,
      evergreenCount: Number(baseStats.evergreenCount) || 0,
      activeCount,
      inactiveCount,
      platforms: {
        shopify: Number(baseStats.shopifyCount) || 0,
        youcan: Number(baseStats.youcanCount) || 0,
        woocommerce: Number(baseStats.woocommerceCount) || 0,
      },
      nicheCounts: (nicheCountRows || []).map((r) => ({
        category: r.category || "General & Other",
        subCategory: r.subCategory || null,
        count: Number(r.count) || 0,
      })),
    };

    cachedStatsMap.set(cacheKey, {
      data: statsData,
      timestamp: now,
    });

    return NextResponse.json(
      {
        success: true,
        stats: statsData,
        cached: false,
      },
      {
        headers: {
          "Cache-Control": PRIVATE_READ_CACHE_CONTROL,
          Vary: PRIVATE_AUTH_VARY,
        },
      }
    );
  } catch (err: any) {
    console.error("[Products Stats API Error]:", err);
    return NextResponse.json(
      { success: false, error: err.message || "Failed to load product stats" },
      { status: 500 }
    );
  }
}
