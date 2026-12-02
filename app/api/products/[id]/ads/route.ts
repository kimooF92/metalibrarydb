import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { ads, adObservations, creativeScans, scrapedProducts, trackedPages } from "@/db/schema";
import { eq, and, desc } from "drizzle-orm";
import { isUuid } from "@/lib/utils";
import { deleteByPrefix, invalidateWorkspaceEntities } from "@/lib/cache-service";
import { tasks } from "@trigger.dev/sdk";

async function invalidateProductAdCaches(
  workspaceId: string | null | undefined,
  pageId: string | null | undefined
) {
  await Promise.allSettled([
    deleteByPrefix("cache:spy_ads:"),
    ...(workspaceId
      ? [
          invalidateWorkspaceEntities(workspaceId, [
            "products",
            "spy_ads",
            "pages",
            "dashboard:overview",
          ]),
          ...(pageId && pageId !== "manual"
            ? [deleteByPrefix(`cache:brand:${workspaceId}:${pageId.toLowerCase()}:`)]
            : []),
        ]
      : []),
  ]);
}

function extractAdArchiveId(input?: string | null): string | null {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Pure digits (adArchiveId)
  if (/^[0-9]+$/.test(trimmed)) {
    return trimmed;
  }

  // Meta Ad Library URL containing id=(\d+)
  const match = trimmed.match(/[?&]id=([0-9]+)/i);
  if (match && match[1]) {
    return match[1];
  }

  return trimmed;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: productId } = await params;
    if (!productId || !isUuid(productId)) {
      return NextResponse.json({ error: "Valid Product UUID is required" }, { status: 400 });
    }

    const body = await req.json();
    const { adArchiveId: rawInput, adUrl } = body;
    const adArchiveId = extractAdArchiveId(rawInput || adUrl);

    if (!adArchiveId) {
      return NextResponse.json(
        { error: "Invalid Ad ID or Meta Ad Library URL. Could not extract Ad ID." },
        { status: 400 }
      );
    }

    // Verify product exists
    const [product] = await db
      .select({
        id: scrapedProducts.id,
        pageId: scrapedProducts.pageId,
        url: scrapedProducts.url,
        workspaceId: scrapedProducts.workspaceId,
      })
      .from(scrapedProducts)
      .where(eq(scrapedProducts.id, productId));

    if (!product) {
      return NextResponse.json({ error: "Product not found" }, { status: 404 });
    }

    // Check if ad exists in DB
    const [existingAd] = await db
      .select()
      .from(ads)
      .where(eq(ads.adArchiveId, adArchiveId));

    if (existingAd) {
      // Link existing ad to this product
      const [updated] = await db
        .update(ads)
        .set({
          productId: product.id,
          pageId: existingAd.pageId || product.pageId || "manual",
          updatedAt: new Date(),
        })
        .where(eq(ads.id, existingAd.id))
        .returning();

      await invalidateProductAdCaches(product.workspaceId, updated?.pageId || product.pageId);

      return NextResponse.json({
        success: true,
        message: "Ad linked to product successfully.",
        ad: updated,
        created: false,
      });
    }

    const now = new Date();
    // Insert new ad record linked to this product
    const [newAd] = await db
      .insert(ads)
      .values({
        adArchiveId,
        pageId: product.pageId || "manual",
        productId: product.id,
        linkUrl: product.url,
        isArchived: false,
        firstSeenAt: now,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    // Ensure an observation record exists if product belongs to a tracked page in the workspace
    if (newAd && product.pageId && product.pageId !== "manual") {
      try {
        const trackedPage = await db.query.trackedPages.findFirst({
          where: product.workspaceId
            ? and(eq(trackedPages.pageId, product.pageId), eq(trackedPages.workspaceId, product.workspaceId))
            : eq(trackedPages.pageId, product.pageId),
          columns: { id: true },
        });
        if (trackedPage) {
          let [latestScan] = await db
            .select({ id: creativeScans.id })
            .from(creativeScans)
            .where(eq(creativeScans.trackedPageId, trackedPage.id))
            .orderBy(desc(creativeScans.createdAt))
            .limit(1);

          if (!latestScan) {
            [latestScan] = await db
              .insert(creativeScans)
              .values({
                trackedPageId: trackedPage.id,
                status: "completed",
                outcomeDetails: "Manual product ad link",
                extractedCount: 1,
                startedAt: now,
                finishedAt: now,
              })
              .returning({ id: creativeScans.id });
          }

          if (latestScan) {
            await db.insert(adObservations).values({
              creativeScanId: latestScan.id,
              adId: newAd.id,
              trackedPageId: trackedPage.id,
              isActive: true,
              duplicationCount: 1,
              observedAt: now,
            });
          }
        }
      } catch {}
    }

    // Dispatch one non-forced background refresh to populate media & start date if Trigger.dev is configured
    if (newAd && process.env.TRIGGER_SECRET_KEY) {
      tasks
        .trigger("refresh-ad-media", {
          adId: newAd.id,
          adArchiveId,
          force: false,
        })
        .catch(() => {});
    }

    await invalidateProductAdCaches(product.workspaceId, product.pageId);

    return NextResponse.json({
      success: true,
      message: "New ad creative created and linked to product.",
      ad: newAd,
      created: true,
    });
  } catch (err: any) {
    console.error("[Link Ad API Error]:", err);
    return NextResponse.json(
      { error: err.message || "Failed to link ad creative" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: productId } = await params;
    const body = await req.json();
    const { adId, adArchiveId } = body;

    if (!adId && !adArchiveId) {
      return NextResponse.json(
        { error: "adId or adArchiveId is required to unlink." },
        { status: 400 }
      );
    }

    const condition = adId
      ? and(eq(ads.id, adId), eq(ads.productId, productId))
      : and(eq(ads.adArchiveId, adArchiveId), eq(ads.productId, productId));

    await db
      .update(ads)
      .set({
        productId: null,
        updatedAt: new Date(),
      })
      .where(condition!);

    const [product] = await db
      .select({ workspaceId: scrapedProducts.workspaceId, pageId: scrapedProducts.pageId })
      .from(scrapedProducts)
      .where(eq(scrapedProducts.id, productId))
      .limit(1);

    await invalidateProductAdCaches(product?.workspaceId, product?.pageId);

    return NextResponse.json({
      success: true,
      message: "Ad unlinked from product successfully.",
    });
  } catch (err: any) {
    console.error("[Unlink Ad API Error]:", err);
    return NextResponse.json(
      { error: err.message || "Failed to unlink ad creative" },
      { status: 500 }
    );
  }
}
