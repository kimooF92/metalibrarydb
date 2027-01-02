import { and, asc, desc, eq, gte, ilike, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { ads, adScripts, adTranscripts, scrapedProducts } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { selectPlayableAdVideo } from "@/lib/fb-cdn";
import { scriptFilterFields, scriptFilters } from "@/lib/script-library-filters";
import { resolveDestinationUrl } from "@/lib/utils";

export { scriptFilters };

const cursorSchema = z.object({
  id: z.uuid(),
  value: z.union([z.number().int().min(-2147483648).max(2147483647), z.string().regex(/^-?\d{1,12}(?:\.\d{1,6})?$/)]),
  sortBy: scriptFilterFields.sortBy,
  sortDir: scriptFilterFields.sortDir,
  edge: z.enum(["next", "previous"]),
}).refine(({ sortBy, value }) => (sortBy === "transcribedAt") === (typeof value === "string"));
const legacyCursor = z.object({ score: z.number().int().min(0).max(100), id: z.uuid() })
  .transform(({ id, score }): z.infer<typeof cursorSchema> => ({
    id, value: score, sortBy: "winnerScore", sortDir: "desc", edge: "next",
  }));

export function parseScriptCursor(value: string | undefined, sort: Pick<z.infer<typeof scriptFilters>, "sortBy" | "sortDir">) {
  if (!value) return undefined;
  try {
    const cursor = z.union([cursorSchema, legacyCursor]).parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    return cursor.sortBy === sort.sortBy && cursor.sortDir === sort.sortDir ? cursor : null;
  } catch {
    return null;
  }
}

const card = {
  id: adScripts.id, hook: adScripts.hook, saved: adScripts.saved, tags: adScripts.tags,
  winnerScore: adScripts.winnerScore,
  winnerTier: adScripts.winnerTier, copies: adScripts.copies, isBreakout: adScripts.isBreakout,
  daysRunning: adScripts.daysRunning, metricsAt: adScripts.metricsAt,
  brand: ads.pageName, title: ads.title, thumbnailUrl: ads.thumbnailUrl,
};

const scriptSortColumns = {
  winnerScore: adScripts.winnerScore,
  copies: adScripts.copies,
  daysRunning: adScripts.daysRunning,
  transcribedAt: adScripts.transcriptRevision,
};

function scriptScope(workspaceId: string) {
  return and(eq(adScripts.workspaceId, workspaceId), observedInWorkspace(adScripts.adId, workspaceId));
}

const scriptTranscriptJoin = and(eq(adTranscripts.id, adScripts.transcriptId), eq(adTranscripts.adId, adScripts.adId));

function scriptProductJoin(workspaceId: string) {
  return and(eq(scrapedProducts.id, ads.productId), eq(scrapedProducts.workspaceId, workspaceId));
}

const scriptPreview = sql<string | null>`(
  select nullif(regexp_replace(
    btrim(regexp_replace(left(${adTranscripts.fullText}, 600), '[[:space:]]+', ' ', 'g')),
    '^((?:[^ ]+ ){9}[^ ]+) .+$', ${"\\1…"}
  ), '')
  from ${adTranscripts}
  where ${scriptTranscriptJoin}
)`;

function indexedTextPattern(value: string) {
  const literal = value.replace(/[\\%_]/g, "\\$&");
  // Trigram indexes can narrow substring matches when the search contains a trigram.
  return /[\p{L}\p{N}]{3}/u.test(value) ? `%${literal}%` : literal;
}

export async function listScripts(
  workspaceId: string, filters: z.infer<typeof scriptFilters>, cursor: ReturnType<typeof parseScriptCursor>,
) {
  const lean = filters.lean === "true";
  const sortColumn = scriptSortColumns[filters.sortBy];
  const backwards = cursor?.edge === "previous";
  const descending = (filters.sortDir === "desc") !== backwards;
  const order = descending ? desc : asc;
  const comparison = descending ? sql`<` : sql`>`;
  const rows = await db.select({
    ...card,
    // The revision records the completion timestamp as epoch seconds with microsecond precision.
    transcriptRevision: adScripts.transcriptRevision,
    scriptPreview: lean ? sql<null>`null` : scriptPreview,
    productTitle: lean ? sql<null>`null` : sql<string | null>`LEFT(${scrapedProducts.title}, 180)`,
    productImageUrl: lean ? sql<null>`null` : scrapedProducts.mainImageUrl,
  }).from(adScripts).innerJoin(ads, eq(ads.id, adScripts.adId))
    .leftJoin(scrapedProducts, lean && !filters.product ? sql`false` : scriptProductJoin(workspaceId))
    .where(and(
      scriptScope(workspaceId),
      filters.q ? ilike(adScripts.hook, indexedTextPattern(filters.q)) : undefined,
      cursor ? sql`(${sortColumn}, ${adScripts.id}) ${comparison} (${cursor.value}, ${cursor.id}::uuid)` : undefined,
      filters.winnerTier ? eq(adScripts.winnerTier, filters.winnerTier) : undefined,
      filters.brand ? ilike(ads.pageName, indexedTextPattern(filters.brand)) : undefined,
      filters.product ? ilike(scrapedProducts.title, indexedTextPattern(filters.product)) : undefined,
      filters.tag ? sql`${filters.tag} = any(${adScripts.tags})` : undefined,
      filters.saved ? eq(adScripts.saved, filters.saved === "true") : undefined,
      filters.breakout ? eq(adScripts.isBreakout, filters.breakout === "true") : undefined,
      filters.minScore === undefined ? undefined : gte(adScripts.winnerScore, filters.minScore),
      filters.minCopies === undefined ? undefined : gte(adScripts.copies, filters.minCopies),
    )).orderBy(order(sortColumn), order(adScripts.id)).limit(filters.limit + 1);
  const page = rows.slice(0, filters.limit);
  if (backwards) page.reverse();
  const first = page[0];
  const last = page.at(-1);
  const extra = rows.length > filters.limit;
  function encode(row: typeof rows[number], edge: "next" | "previous") {
    const { sortBy, sortDir } = filters;
    const value = sortBy === "transcribedAt" ? row.transcriptRevision : row[sortBy];
    return Buffer.from(JSON.stringify({ id: row.id, value, sortBy, sortDir, edge })).toString("base64url");
  }
  return {
    items: page.map(({ transcriptRevision, ...item }) => ({
      ...item,
      transcribedAt: new Date(Number(transcriptRevision) * 1000).toISOString(),
    })),
    previousCursor: first && (backwards ? extra : cursor) ? encode(first, "previous") : null,
    nextCursor: last && (backwards || extra) ? encode(last, "next") : null,
  };
}

export async function getScript(workspaceId: string, id: string) {
  const [row] = await db.select({
    ...card,
    adId: adScripts.adId,
    adArchiveId: ads.adArchiveId,
    adLinkUrl: ads.linkUrl,
    mediaUrls: ads.mediaUrls,
    notes: adScripts.notes,
    product: { id: scrapedProducts.id, url: scrapedProducts.url },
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
    .innerJoin(adTranscripts, scriptTranscriptJoin)
    .leftJoin(scrapedProducts, scriptProductJoin(workspaceId))
    .where(and(eq(adScripts.id, id), scriptScope(workspaceId))).limit(1);
  if (!row) return null;
  const { mediaUrls, adLinkUrl, product, transcript, ...script } = row;
  const destination = [product?.url, adLinkUrl].map((url) => resolveDestinationUrl(url)).find((url) => {
    const parsed = url ? URL.parse(url) : null;
    return parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
  });
  return {
    ...script,
    productId: product?.id ?? null,
    productUrl: destination ?? null,
    videoUrl: selectPlayableAdVideo(mediaUrls),
    transcript: {
      ...transcript,
      durationSeconds: transcript.durationSeconds == null ? undefined : Number(transcript.durationSeconds),
    },
  };
}

export async function getScriptTranscript(workspaceId: string, id: string) {
  const [transcript] = await db.select({ fullText: adTranscripts.fullText, isTruncated: adTranscripts.isTruncated })
    .from(adScripts).innerJoin(adTranscripts, scriptTranscriptJoin)
    .where(and(eq(adScripts.id, id), scriptScope(workspaceId))).limit(1);
  return transcript ?? null;
}

export const scriptExportLimits = { saved: 200, selected: 50, bytes: 2 * 1024 * 1024 } as const;

export async function getScriptExport(workspaceId: string, selectedIds?: string[]) {
  const ids = selectedIds && [...new Set(selectedIds)];
  const limit = ids ? scriptExportLimits.selected : scriptExportLimits.saved;
  const scope = and(scriptScope(workspaceId), ids ? inArray(adScripts.id, ids) : eq(adScripts.saved, true));

  return db.transaction(async (tx) => {
    // Check the size before transferring transcript text, using the same snapshot for both reads.
    const candidates = await tx.select({
      id: adScripts.id,
      bytes: sql<number>`coalesce(octet_length(${adTranscripts.fullText}), 0)`,
    }).from(adScripts).innerJoin(adTranscripts, scriptTranscriptJoin)
      .where(scope).orderBy(desc(adScripts.winnerScore), desc(adScripts.id)).limit(limit + 1);

    if (ids && candidates.length !== ids.length) return { status: "missing" } as const;
    if (candidates.length > limit || candidates.reduce((total, row) => total + row.bytes, 0) > scriptExportLimits.bytes) {
      return { status: "too-large" } as const;
    }
    const exportIds = candidates.filter(({ bytes }) => bytes > 0).map(({ id }) => id);
    if (!exportIds.length) return { status: "ok", items: [], skipped: candidates.length } as const;

    const rows = await tx.select({
      id: adScripts.id,
      name: sql<string>`left(coalesce(nullif(btrim(${scrapedProducts.title}), ''), nullif(btrim(${ads.title}), ''), 'Untitled product'), 180)`,
      text: adTranscripts.fullText,
    }).from(adScripts)
      .innerJoin(adTranscripts, scriptTranscriptJoin)
      .innerJoin(ads, eq(ads.id, adScripts.adId))
      .leftJoin(scrapedProducts, scriptProductJoin(workspaceId))
      .where(inArray(adScripts.id, exportIds));

    const byId = new Map(rows.map((row) => [row.id, row]));
    const items = (ids ?? exportIds).flatMap((id) => {
      const row = byId.get(id);
      const text = row?.text?.trim();
      return row && text ? [{ name: row.name, text }] : [];
    });
    return { status: "ok", items, skipped: candidates.length - items.length } as const;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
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
export type ScriptTranscript = NonNullable<Awaited<ReturnType<typeof getScriptTranscript>>>;
