import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { ads, adScripts, adTranscripts, scrapedProducts } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { isGenuineVideoUrl } from "@/lib/fb-cdn";
import { hookTypes, scriptAngles, scriptFormats, winnerTiers } from "@/lib/script-taxonomy";

const cursorSchema = z.object({ score: z.number().int().min(0).max(100), id: z.uuid() });
export const scriptFilters = z.object({
  q: z.string().trim().min(3).max(120).optional(),
  cursor: z.string().max(180).optional(),
  limit: z.coerce.number().int().min(1).max(48).default(24),
  winnerTier: z.enum(winnerTiers).optional(),
  hookType: z.enum(hookTypes).optional(),
  format: z.enum(scriptFormats).optional(),
  angle: z.enum(scriptAngles).optional(),
  language: z.string().trim().min(1).max(10).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  classificationStatus: z.enum(["pending", "processing", "completed", "failed"]).optional(),
  saved: z.enum(["true", "false"]).optional(),
  breakout: z.enum(["true", "false"]).optional(),
  lean: z.enum(["true", "false"]).optional(),
});

export function parseScriptCursor(value: string | undefined) {
  if (!value) return undefined;
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

const card = {
  id: adScripts.id, hook: adScripts.hook, summary: adScripts.summary,
  hookType: adScripts.hookType, format: adScripts.format, angle: adScripts.angle,
  language: adScripts.language, saved: adScripts.saved, tags: adScripts.tags,
  classificationStatus: adScripts.classificationStatus, winnerScore: adScripts.winnerScore,
  winnerTier: adScripts.winnerTier, copies: adScripts.copies, isBreakout: adScripts.isBreakout,
  daysRunning: adScripts.daysRunning, metricsAt: adScripts.metricsAt,
  brand: ads.pageName, title: ads.title, thumbnailUrl: ads.thumbnailUrl,
};

function scriptScope(workspaceId: string) {
  return and(eq(adScripts.workspaceId, workspaceId), observedInWorkspace(adScripts.adId, workspaceId));
}

export async function listScripts(
  workspaceId: string, filters: z.infer<typeof scriptFilters>, cursor: ReturnType<typeof parseScriptCursor>,
) {
  const pattern = filters.q ? `%${filters.q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const productJoin = and(eq(scrapedProducts.id, ads.productId), eq(scrapedProducts.workspaceId, workspaceId));
  const rows = await db.select({
    ...card,
    productCategory: filters.lean === "true" && !filters.category ? sql<null>`null` : scrapedProducts.category,
  }).from(adScripts).innerJoin(ads, eq(ads.id, adScripts.adId))
    .leftJoin(scrapedProducts, filters.lean === "true" && !filters.category ? sql`false` : productJoin)
    .where(and(
      scriptScope(workspaceId),
      pattern ? or(ilike(adScripts.hook, pattern), ilike(adScripts.summary, pattern)) : undefined,
      cursor ? sql`(${adScripts.winnerScore}, ${adScripts.id}) < (${cursor.score}, ${cursor.id}::uuid)` : undefined,
      filters.winnerTier ? eq(adScripts.winnerTier, filters.winnerTier) : undefined,
      filters.hookType ? eq(adScripts.hookType, filters.hookType) : undefined,
      filters.format ? eq(adScripts.format, filters.format) : undefined,
      filters.angle ? eq(adScripts.angle, filters.angle) : undefined,
      filters.language ? eq(adScripts.language, filters.language) : undefined,
      filters.category ? eq(scrapedProducts.category, filters.category) : undefined,
      filters.classificationStatus ? eq(adScripts.classificationStatus, filters.classificationStatus) : undefined,
      filters.tag ? sql`${filters.tag} = any(${adScripts.tags})` : undefined,
      filters.saved ? eq(adScripts.saved, filters.saved === "true") : undefined,
      filters.breakout ? eq(adScripts.isBreakout, filters.breakout === "true") : undefined,
    )).orderBy(desc(adScripts.winnerScore), desc(adScripts.id)).limit(filters.limit + 1);
  const items = rows.slice(0, filters.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > filters.limit && last
      ? Buffer.from(JSON.stringify({ score: last.winnerScore, id: last.id })).toString("base64url")
      : null,
  };
}

export async function getScript(workspaceId: string, id: string) {
  const [row] = await db.select({
    ...card,
    adId: adScripts.adId,
    mediaUrls: ads.mediaUrls,
    notes: adScripts.notes,
    breakdown: adScripts.breakdown,
    transcript: {
      status: adTranscripts.status,
      language: adTranscripts.language,
      fullText: adTranscripts.fullText,
      hookText: adTranscripts.hookText,
      segments: adTranscripts.segments,
      durationSeconds: adTranscripts.durationSeconds,
      isTruncated: adTranscripts.isTruncated,
    },
  }).from(adScripts).innerJoin(ads, eq(ads.id, adScripts.adId))
    .innerJoin(adTranscripts, and(eq(adTranscripts.id, adScripts.transcriptId), eq(adTranscripts.adId, adScripts.adId)))
    .where(and(eq(adScripts.id, id), scriptScope(workspaceId))).limit(1);
  if (!row) return null;
  const { mediaUrls, transcript, ...script } = row;
  return {
    ...script,
    videoUrl: mediaUrls?.find(isGenuineVideoUrl) ?? null,
    transcript: {
      ...transcript,
      durationSeconds: transcript.durationSeconds == null ? undefined : Number(transcript.durationSeconds),
    },
  };
}

export async function updateScriptCuration(
  workspaceId: string, id: string, changes: { saved?: boolean; notes?: string; tags?: string[] },
) {
  const [row] = await db.update(adScripts).set(changes)
    .where(and(eq(adScripts.id, id), scriptScope(workspaceId)))
    .returning({ id: adScripts.id, saved: adScripts.saved, tags: adScripts.tags, notes: adScripts.notes });
  return row ?? null;
}

export type ScriptCard = Awaited<ReturnType<typeof listScripts>>["items"][number];
export type ScriptDetail = NonNullable<Awaited<ReturnType<typeof getScript>>>;
