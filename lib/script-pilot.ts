import { and, desc, eq, exists, gte, inArray, not, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, type DB } from "@/db";
import { ads, adObservations, adScripts, adTranscripts, scrapedProducts, scriptTranscriptionAdmissions, trackedPages } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { isPublicQStashCallbackUrl, isQStashConfigured } from "@/lib/qstash";
import { registerCompletedScript } from "@/lib/script-classification";
import { refreshScriptMetrics, scriptMetrics, workspaceAdMetrics } from "@/lib/script-metrics";
import { isScriptPilotWorkspace, pilotVideoUrl, qualifiesForScriptPilot, scriptVideoIdentity } from "@/lib/script-pilot-policy";
import { enqueueAdTranscription, TRANSCRIPTION_MODEL_VERSION } from "@/lib/transcription-pipeline";
import { FRESH_WINNER_DEFAULTS } from "@/lib/fresh-winner-defaults";

type Scope = { scanId: string } | { productId: string };
const admissions = scriptTranscriptionAdmissions;
const model = TRANSCRIPTION_MODEL_VERSION;

function hasProductScript(workspaceId: string, productId: SQLWrapper) {
  const scriptedAd = alias(ads, "scripted_ad");
  return exists(db.select({ one: sql`1` }).from(scriptedAd)
    .innerJoin(adScripts, and(eq(adScripts.adId, scriptedAd.id), eq(adScripts.workspaceId, workspaceId)))
    .where(and(eq(scriptedAd.productId, productId), observedInWorkspace(scriptedAd.id, workspaceId))));
}

async function unrepresentedWinnerProducts(workspaceId: string, productIds: string[]) {
  if (!productIds.length) return new Set<string>();
  const latest = db.select({
    active: adObservations.isActive,
    copies: adObservations.duplicationCount,
  }).from(adObservations)
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(and(eq(adObservations.adId, ads.id), eq(trackedPages.workspaceId, workspaceId)))
    .orderBy(desc(adObservations.observedAt), desc(adObservations.id)).limit(1).as("latest_product_ad_observation");
  const cutoff = new Date(Date.now() - FRESH_WINNER_DEFAULTS.windowDays * 86_400_000);
  const winners = db.select({ id: ads.productId }).from(ads)
    .innerJoinLateral(latest, sql`true`)
    .where(and(
      inArray(ads.productId, productIds), sql`${ads.isArchived} is not true`,
      eq(latest.active, true),
    ))
    .groupBy(ads.productId)
    .having(sql`sum(${latest.copies}) >= ${FRESH_WINNER_DEFAULTS.minCopies}
      and max(coalesce(${ads.startedRunningOn}, ${ads.firstSeenAt})) >= ${cutoff.toISOString()}::timestamptz`)
    .as("fresh_products");
  const rows = await db.select({ id: winners.id }).from(winners)
    .where(not(hasProductScript(workspaceId, winners.id)));
  return new Set(rows.flatMap(({ id }) => id ? [id] : []));
}

async function pilotCandidates(workspaceId: string, scope: Scope) {
  const recent = sql`now() - interval '30 days'`;
  const match = "scanId" in scope ? inArray(ads.id, db.select({ id: adObservations.adId }).from(adObservations)
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(and(eq(adObservations.creativeScanId, scope.scanId), eq(trackedPages.workspaceId, workspaceId)))) : and(
    eq(ads.productId, scope.productId), eq(scrapedProducts.isFavorite, true),
    gte(ads.lastSeenAt, recent), observedInWorkspace(ads.id, workspaceId),
  );

  const candidates = await db.select({
    adId: ads.id, mediaUrls: ads.mediaUrls, mediaHash: ads.mediaHash,
    productId: scrapedProducts.id, isFavorite: scrapedProducts.isFavorite,
  }).from(ads).leftJoin(scrapedProducts, and(eq(ads.productId, scrapedProducts.id), eq(scrapedProducts.workspaceId, workspaceId)))
    .where(and(
      eq(ads.mediaType, "video"), sql`${ads.isArchived} is not true`,
      match,
    )).orderBy(desc(ads.lastSeenAt), desc(ads.id)).limit(50);
  if (!candidates.length) return [];
  const [observations, winnerProducts] = await Promise.all([
    workspaceAdMetrics(workspaceId, candidates.map((row) => row.adId)),
    unrepresentedWinnerProducts(workspaceId, [...new Set(candidates.flatMap(({ productId }) => productId ? [productId] : []))]),
  ]);
  const metricsByAd = new Map(observations.filter((row) => row.isActive && !row.isArchived)
    .map((row) => [row.adId, scriptMetrics(row)]));
  return candidates.flatMap((row) => {
    const metrics = metricsByAd.get(row.adId);
    const mediaUrl = pilotVideoUrl(row.mediaUrls);
    if (!metrics || !mediaUrl) return [];
    const qualifiesIndependently = qualifiesForScriptPilot(metrics, row.isFavorite === true);
    const representsWinner = row.productId !== null && winnerProducts.has(row.productId);
    if (!qualifiesIndependently && !representsWinner) return [];
    return [{
      adId: row.adId, mediaUrl, mediaHash: scriptVideoIdentity(row.adId, mediaUrl, row.mediaHash),
      productId: row.productId, representsWinner, qualifiesIndependently,
      copies: metrics.copies, score: metrics.winnerScore,
    }];
  }).sort((a, b) => Number(b.representsWinner) - Number(a.representsWinner)
    || (a.representsWinner && b.representsWinner ? b.copies - a.copies : 0)
    || b.score - a.score);
}

type Candidate = Awaited<ReturnType<typeof pilotCandidates>>[number];
type PilotTransaction = Parameters<Parameters<DB["transaction"]>[0]>[0];

async function copyPilotResult(tx: PilotTransaction, workspaceId: string, mediaHash: string, adIds: string[]) {
  if (!adIds.length || !mediaHash.startsWith("video_sha256_")) return [];
  const targets = sql.join(adIds.map((id) => sql`${id}::uuid`), sql`, `);
  return tx.execute<{ id: string; ad_id: string; status: string }>(sql`
    with source as (
      select media_hash, model_version, status, language, language_confidence, full_text,
        hook_text, words, segments, duration_seconds, is_truncated
      from ad_transcripts
      where media_hash = ${mediaHash} and model_version = ${model} and status in ('completed', 'no_speech')
      order by updated_at desc, id desc limit 1
    )
    insert into ad_transcripts (ad_id, media_hash, model_version, status, language,
      language_confidence, full_text, hook_text, words, segments, duration_seconds, is_truncated)
    select target.ad_id, source.media_hash, source.model_version, source.status, source.language,
      source.language_confidence, source.full_text, source.hook_text, source.words, source.segments,
      source.duration_seconds, source.is_truncated
    from unnest(array[${targets}]) as target(ad_id) cross join source
    where ${observedInWorkspace(sql`target.ad_id`, workspaceId)}
    on conflict (ad_id, media_hash, model_version) do update set
      status = excluded.status, language = excluded.language,
      language_confidence = excluded.language_confidence, full_text = excluded.full_text,
      hook_text = excluded.hook_text, words = excluded.words, segments = excluded.segments,
      duration_seconds = excluded.duration_seconds, is_truncated = excluded.is_truncated,
      error_code = null, error_message = null, updated_at = now()
    where ad_transcripts.status in ('failed', 'pending')
    returning id, ad_id, status
  `);
}

export async function finishScriptPilotAdmission(admissionId: string, workspaceId: string, mediaHash: string, status: string) {
  const reused = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(718452401)`);
    const [row] = await tx.update(admissions).set({ status })
      .where(and(eq(admissions.id, admissionId), eq(admissions.status, "running")))
      .returning({ waitingAdIds: admissions.waitingAdIds });
    return row && (status === "completed" || status === "no_speech")
      ? copyPilotResult(tx, workspaceId, mediaHash, row.waitingAdIds) : [];
  });
  if (reused.length) console.info("[Script Pilot] Reused in-flight result", { admissionId, count: reused.length });
  for (let offset = 0; offset < reused.length; offset += 4) {
    await Promise.all(reused.slice(offset, offset + 4).map((row) =>
      row.status === "completed" ? registerCompletedScript(workspaceId, row.ad_id, row.id) : undefined));
  }
}

async function admitCandidate(workspaceId: string, candidate: Candidate, candidates: Candidate[]) {
  const { adId, mediaHash } = candidate;
  const mediaKey = `${model}:auto-language:${mediaHash}`;
  const verified = mediaHash.startsWith("video_sha256_");
  return db.transaction(async (tx) => {
    // Serialize budget, reuse and queue admission across processes and scan triggers.
    await tx.execute(sql`select pg_advisory_xact_lock(718452401)`);
    await tx.execute(sql`
      with expired as (
        update script_transcription_admissions set status = 'expired'
        where ((status = 'queued' and admitted_at < now() - interval '15 minutes')
          or (status = 'running' and started_at < now() - interval '5 minutes'))
        returning transcript_id
      )
      update ad_transcripts set status = 'failed', error_code = 'AUTO_EXPIRED', updated_at = now()
      where id in (select transcript_id from expired) and status in ('pending', 'processing')
    `);
    const [own] = await tx.select({ id: adTranscripts.id, status: adTranscripts.status })
      .from(adTranscripts).where(and(
        eq(adTranscripts.adId, adId), eq(adTranscripts.modelVersion, model),
        or(eq(adTranscripts.mediaHash, mediaHash), verified
          ? eq(adTranscripts.mediaHash, mediaHash.slice("video_sha256_".length))
          : sql`${adTranscripts.mediaHash} not like 'video_sha256_%'`),
        or(inArray(adTranscripts.status, ["completed", "no_speech"]),
          and(eq(adTranscripts.status, "processing"), gte(adTranscripts.updatedAt, sql`now() - interval '15 minutes'`))),
      )).orderBy(desc(adTranscripts.updatedAt), desc(adTranscripts.id)).limit(1);
    if (own) return { kind: "existing" as const, ...own };

    const [reused] = await copyPilotResult(tx, workspaceId, mediaHash, [adId]);
    if (reused) return { kind: "reused" as const, ...reused };

    if (!candidate.qualifiesIndependently && candidate.productId) {
      const [coverage] = await tx.select({ id: scrapedProducts.id }).from(scrapedProducts)
        .where(and(eq(scrapedProducts.id, candidate.productId), eq(scrapedProducts.workspaceId, workspaceId),
          hasProductScript(workspaceId, scrapedProducts.id))).limit(1);
      if (coverage) return { kind: "represented" as const };
    }

    const [active] = await tx.select({ id: admissions.id, mediaKey: admissions.mediaKey }).from(admissions)
      .where(inArray(admissions.status, ["queued", "running"])).limit(1);
    if (active) {
      if (active.mediaKey !== mediaKey) return { kind: "busy" as const };
      await tx.update(admissions).set({
        waitingAdIds: sql`array_append(${admissions.waitingAdIds}, ${adId}::uuid)`,
      }).where(and(eq(admissions.id, active.id), eq(admissions.workspaceId, workspaceId),
        sql`cardinality(${admissions.waitingAdIds}) < 25 and not (${adId}::uuid = any(${admissions.waitingAdIds}))`));
      return { kind: "duplicate_in_flight" as const };
    }

    const [budget] = await tx.select({ used: sql<number>`count(*)::int` }).from(admissions)
      .where(and(eq(admissions.workspaceId, workspaceId), gte(admissions.admittedAt,
        sql`date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`)));
    if (budget.used >= 10) return { kind: "daily_cap" as const };

    const [job] = await tx.insert(adTranscripts).values({ adId, mediaHash, modelVersion: model, status: "pending" })
      .onConflictDoUpdate({
        target: [adTranscripts.adId, adTranscripts.mediaHash, adTranscripts.modelVersion],
        set: { status: "pending", errorCode: null, errorMessage: null, updatedAt: new Date() },
        setWhere: inArray(adTranscripts.status, ["failed", "pending"]),
      }).returning({ id: adTranscripts.id });
    if (!job) return { kind: "busy" as const };
    const waitingAdIds = candidates.filter((row) => row.mediaHash === mediaHash && row.adId !== adId)
      .slice(0, 25).map((row) => row.adId);
    const [admission] = await tx.insert(admissions).values({ workspaceId, mediaKey, transcriptId: job.id, waitingAdIds })
      .returning({ id: admissions.id });
    return { kind: "admitted" as const, admissionId: admission.id, transcriptId: job.id };
  });
}

export async function runScriptPilot(workspaceId: string | null | undefined, scope: Scope) {
  if (!workspaceId || !isScriptPilotWorkspace(workspaceId) || !isQStashConfigured() || !isPublicQStashCallbackUrl()
    || !process.env.QSTASH_CURRENT_SIGNING_KEY || !process.env.QSTASH_NEXT_SIGNING_KEY) return;
  try {
    const candidates = await pilotCandidates(workspaceId, scope);
    // One provider admission per trigger. Bound repeated reuse checks on large scans.
    for (const candidate of candidates.slice(0, 10)) {
      const result = await admitCandidate(workspaceId, candidate, candidates);
      if (result.kind === "represented") continue;
      if (result.kind === "existing" || result.kind === "reused") {
        if (result.status === "completed") await registerCompletedScript(workspaceId, candidate.adId, result.id);
        if (result.kind === "reused") console.info("[Script Pilot] Reused transcript", { workspaceId, adId: candidate.adId });
        continue;
      }
      if (result.kind === "admitted") {
        const queued = await enqueueAdTranscription({
          adId: candidate.adId, mediaUrl: candidate.mediaUrl, mediaHash: candidate.mediaHash,
          workspaceId, transcriptId: result.transcriptId, admissionId: result.admissionId,
        });
        // A publish error may be ambiguous. Keep the admission until delivery or expiry.
        console.info("[Script Pilot] Dispatch", { workspaceId, adId: candidate.adId, admissionId: result.admissionId, queued: queued.success });
      } else {
        console.info("[Script Pilot] Candidate deferred", { workspaceId, adId: candidate.adId, reason: result.kind });
        if (result.kind === "duplicate_in_flight") continue;
      }
      break;
    }
  } catch (error) {
    console.error("[Script Pilot] Evaluation failed", error);
  }
}

export async function processScriptScan(workspaceId: string | null | undefined, scanId: string, reconciled: boolean) {
  if (!workspaceId) return;
  try {
    const rows = await db.selectDistinct({ adId: adObservations.adId }).from(adObservations)
      .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
      .innerJoin(adScripts, and(eq(adScripts.adId, adObservations.adId), eq(adScripts.workspaceId, workspaceId)))
      .where(and(eq(adObservations.creativeScanId, scanId), eq(trackedPages.workspaceId, workspaceId)))
      .limit(500);
    await refreshScriptMetrics(workspaceId, rows.map(({ adId }) => adId));
    if (reconciled) await runScriptPilot(workspaceId, { scanId });
  } catch (error) {
    console.error("[Script Library] Scan refresh failed", scanId, error);
  }
}
