import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { db, type DB } from "@/db";
import { ads, adObservations, adScripts, adTranscripts, productTranscriptionQueue, scrapedProducts, scriptTranscriptionAdmissions, trackedPages, workspaces } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { getCached } from "@/lib/cache-service";
import { discoverTranscriptionProducts } from "@/lib/product-transcription-discovery";
import { recoverProductTranscriptionMedia } from "@/lib/product-transcription-media";
import { isPublicQStashCallbackUrl, isQStashConfigured } from "@/lib/qstash";
import { registerCompletedScript } from "@/lib/script-registration";
import { refreshScriptMetrics } from "@/lib/script-metrics";
import { getScriptPilotWorkspaceId, isScriptPilotWorkspace, pilotVideoUrl, scriptVideoIdentity } from "@/lib/script-pilot-policy";
import { enqueueAdTranscription, INSTABOX_COOLDOWN_KEY, TRANSCRIPTION_MODEL_VERSION } from "@/lib/transcription-pipeline";

type Scope = { scanId: string } | { productId: string };
type PilotTransaction = Parameters<Parameters<DB["transaction"]>[0]>[0];
const admissions = scriptTranscriptionAdmissions;
const products = productTranscriptionQueue;
const model = TRANSCRIPTION_MODEL_VERSION;
const AD_PAGE_SIZE = 40;
const DAILY_PRODUCT_TARGET = 10;
const dayStart = sql`date_trunc('day', now() at time zone 'Africa/Tunis') at time zone 'Africa/Tunis'`;

function transcriptionReady() {
  return isQStashConfigured() && isPublicQStashCallbackUrl()
    && Boolean(process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY
      && process.env.INSTABOX_TRANSCRIPTION_URL && process.env.INSTABOX_TRANSCRIPTION_KEY);
}

function dailyAttemptLimit() {
  const limit = Number(process.env.SCRIPT_AUTO_TRANSCRIBE_DAILY_ATTEMPTS);
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 250) : 120;
}

function dailyProductCoverage(database: DB | PilotTransaction, workspaceId: string | undefined) {
  return database.select({
    completedToday: sql<number>`count(*)::int`,
    withSpeechToday: sql<number>`count(*) filter (where exists (
      select 1 from ads a join ad_transcripts t on t.ad_id = a.id
      where a.product_id = ${products.productId} and a.media_type = 'video'
        and t.model_version = ${model} and t.status = 'completed' and nullif(t.full_text, '') is not null
        and ${observedInWorkspace(sql`a.id`, products.workspaceId)}
    ))::int`,
  }).from(products).where(and(
    workspaceId ? eq(products.workspaceId, workspaceId) : undefined,
    sql`${products.firstCompletedAt} >= ${dayStart}`,
  ));
}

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

type Product = Pick<typeof products.$inferSelect,
  "productId" | "workspaceId" | "afterAdId" | "hasVideo" | "hasUnfinishedVideo" | "latestTranscriptAt">;
type Outcome =
  | { kind: "admitted"; workspaceId: string; transcriptId: string; admissionId: string; adId: string; mediaUrl: string; mediaHash: string }
  | { kind: "reused"; workspaceId: string; rows: { id: string; ad_id: string; status: string }[] }
  | { kind: "advanced" | "idle" | "busy" | "budget" };

async function advanceProduct(tx: PilotTransaction, product: Product): Promise<Outcome> {
  const { workspaceId, productId } = product;
  const videos = await tx.select({ id: ads.id, mediaUrls: ads.mediaUrls, mediaHash: ads.mediaHash })
    .from(ads).where(and(eq(ads.productId, productId), eq(ads.mediaType, "video"),
      observedInWorkspace(ads.id, workspaceId), product.afterAdId ? gt(ads.id, product.afterAdId) : undefined))
    .orderBy(asc(ads.id)).limit(AD_PAGE_SIZE);
  const rows = videos.length ? await tx.select({
    id: adTranscripts.id, adId: adTranscripts.adId, mediaHash: adTranscripts.mediaHash,
    status: adTranscripts.status, attempts: adTranscripts.attemptCount, updatedAt: adTranscripts.updatedAt,
    errorCode: adTranscripts.errorCode,
  }).from(adTranscripts).where(and(eq(adTranscripts.modelVersion, model),
    inArray(adTranscripts.adId, videos.map(({ id }) => id)))) : [];
  const transcriptsByAd = Map.groupBy(rows, (row) => row.adId);
  let afterAdId = product.afterAdId;
  let hasUnfinishedVideo = product.hasUnfinishedVideo;
  let latestTranscriptAt = product.latestTranscriptAt;
  for (const video of videos) {
    const mediaUrl = pilotVideoUrl(video.mediaUrls);
    const mediaHash = mediaUrl ? scriptVideoIdentity(video.id, mediaUrl, video.mediaHash) : null;
    const revisions = transcriptsByAd.get(video.id) ?? [];
    const revision = revisions.find((row) => row.mediaHash === mediaHash);
    const legacyHash = video.mediaHash || `hash_${video.id.slice(0, 8)}`;
    const done = revisions.find((row) => (row.status === "completed" || row.status === "no_speech")
      && (row.mediaHash === mediaHash || row.mediaHash === legacyHash ||
        (!mediaUrl && (row.mediaHash === `ad_${video.id}` || row.mediaHash === `video_sha256_${video.mediaHash}`))));
    if (done) {
      afterAdId = video.id;
      if (!latestTranscriptAt || done.updatedAt > latestTranscriptAt) latestTranscriptAt = done.updatedAt;
      continue;
    }

    const hasRecentJob = revisions.some((row) => ["pending", "processing"].includes(row.status)
      && Date.now() - row.updatedAt.getTime() < 15 * 60_000);
    const retryable = revision?.errorCode === "AUTO_DEFERRED" || revision?.errorCode === "AUTO_EXPIRED"
      || revision?.errorCode === "AUTO_EXECUTION" || /^INSTABOX_(?:ERR_|HTTP_)(?:408|425|429|5\d\d)$/.test(revision?.errorCode ?? "");
    const retryWait = 60_000 * 2 ** Math.min(revision?.attempts ?? 0, 3);
    const failedAndWaiting = revision?.status === "failed"
      && (!retryable || revision.attempts >= 3 || Date.now() - revision.updatedAt.getTime() < retryWait);
    if (!mediaUrl || !mediaHash || hasRecentJob) {
      hasUnfinishedVideo = true;
      afterAdId = video.id;
      continue;
    }

    const reused = await copyPilotResult(tx, workspaceId, mediaHash, [video.id]);
    if (reused.length) {
      await tx.update(products).set({ afterAdId: video.id, hasVideo: true, hasUnfinishedVideo, latestTranscriptAt: new Date() })
        .where(eq(products.productId, productId));
      return { kind: "reused", workspaceId, rows: [...reused] };
    }
    if (failedAndWaiting) {
      hasUnfinishedVideo = true;
      afterAdId = video.id;
      continue;
    }

    const [job] = await tx.insert(adTranscripts)
      .values({ adId: video.id, mediaHash, modelVersion: model, status: "pending", attemptCount: 1 })
      .onConflictDoUpdate({
        target: [adTranscripts.adId, adTranscripts.mediaHash, adTranscripts.modelVersion],
        set: { status: "pending", errorCode: null, errorMessage: null, updatedAt: new Date(),
          attemptCount: sql`${adTranscripts.attemptCount} + 1` },
        setWhere: sql`${adTranscripts.status} = 'failed' or
          (${adTranscripts.status} in ('pending', 'processing') and ${adTranscripts.updatedAt} < now() - interval '15 minutes')`,
      }).returning({ id: adTranscripts.id });
    if (!job) return { kind: "busy" };

    const [admission] = await tx.insert(admissions).values({
      workspaceId, mediaKey: `${model}:auto-language:${mediaHash}`, transcriptId: job.id,
    }).returning({ id: admissions.id });
    // Revisit this ad after delivery. A product is only completed after a full pass.
    await tx.update(products).set({ afterAdId, hasVideo: true, hasUnfinishedVideo, latestTranscriptAt }).where(eq(products.productId, productId));
    return { kind: "admitted", workspaceId, transcriptId: job.id, admissionId: admission.id, adId: video.id, mediaUrl, mediaHash };
  }

  const hasVideo = product.hasVideo || videos.length > 0;
  if (videos.length === AD_PAGE_SIZE) {
    await tx.update(products).set({ afterAdId, hasVideo, hasUnfinishedVideo, latestTranscriptAt }).where(eq(products.productId, productId));
  } else {
    const complete = hasVideo && !hasUnfinishedVideo;
    await tx.update(products).set({
      afterAdId: null, hasVideo: false, hasUnfinishedVideo: false, latestTranscriptAt: null,
      firstCompletedAt: complete && latestTranscriptAt
        ? sql`coalesce(${products.firstCompletedAt}, ${latestTranscriptAt.toISOString()}::timestamptz)` : undefined,
      nextCheckAt: complete || !hasVideo ? sql`now() + interval '24 hours'` : sql`now() + interval '1 hour'`,
    }).where(eq(products.productId, productId));
  }
  return { kind: "advanced" };
}

async function claimNext(workspaceId: string | undefined): Promise<Outcome> {
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(718452401) as acquired`);
    if (!lock.acquired) return { kind: "busy" };
    await tx.execute(sql`
      with expired as (
        update script_transcription_admissions set status = 'expired'
        where (status = 'queued' and admitted_at < now() - interval '15 minutes')
          or (status = 'running' and started_at < now() - interval '5 minutes')
        returning transcript_id
      )
      update ad_transcripts set status = 'failed', error_code = 'AUTO_EXPIRED', updated_at = now()
      where id in (select transcript_id from expired) and status in ('pending', 'processing')
    `);
    const [active] = await tx.select({ id: admissions.id }).from(admissions)
      .where(inArray(admissions.status, ["queued", "running"])).limit(1);
    if (active) return { kind: "busy" };

    const [budget] = await tx.select({ used: sql<number>`count(*)::int` }).from(admissions)
      .where(sql`${admissions.admittedAt} >= ${dayStart}`);
    if (budget.used >= dailyAttemptLimit()) return { kind: "budget" };
    const workspaceFilter = workspaceId ? eq(products.workspaceId, workspaceId) : undefined;
    const [coverage] = await dailyProductCoverage(tx, workspaceId);
    // Spend every fifth dispatch on the oldest work even while pursuing the daily product target.
    const preferShortProducts = coverage.withSpeechToday < DAILY_PRODUCT_TARGET && budget.used % 5 !== 4;
    const [product] = await tx.select({
      productId: products.productId, workspaceId: products.workspaceId, afterAdId: products.afterAdId,
      hasVideo: products.hasVideo, hasUnfinishedVideo: products.hasUnfinishedVideo,
      latestTranscriptAt: products.latestTranscriptAt,
    }).from(products).innerJoin(scrapedProducts, and(eq(scrapedProducts.id, products.productId),
      eq(scrapedProducts.workspaceId, products.workspaceId)))
      .where(and(workspaceFilter, lte(products.nextCheckAt, sql`now()`)))
      .orderBy(preferShortProducts ? asc(products.videoCount) : asc(products.nextCheckAt),
        asc(products.nextCheckAt), asc(products.productId)).limit(1).for("update", { of: products });
    return product ? advanceProduct(tx, product) : { kind: "idle" };
  });
}

export async function drainProductTranscriptionQueue() {
  if (process.env.SCRIPT_AUTO_TRANSCRIBE_ENABLED === "false" || !transcriptionReady()) return "disabled";
  const cooldownUntil = await getCached<number>(INSTABOX_COOLDOWN_KEY);
  if (cooldownUntil && cooldownUntil > Date.now()) return "cooldown";
  for (let page = 0; page < 8; page++) {
    const result = await claimNext(getScriptPilotWorkspaceId());
    if (result.kind === "advanced") continue;
    if (result.kind === "reused") {
      for (const row of result.rows) {
        if (row.status === "completed") await registerCompletedScript(result.workspaceId, row.ad_id, row.id);
      }
      continue;
    }
    if (result.kind === "admitted") {
      const delivery = await enqueueAdTranscription({
        workspaceId: result.workspaceId, adId: result.adId, mediaUrl: result.mediaUrl, mediaHash: result.mediaHash,
        transcriptId: result.transcriptId, admissionId: result.admissionId,
      });
      // Delivery may have been accepted even if the response was lost. Recovery expires unclaimed jobs.
      return delivery.success ? "queued" : "publish_unconfirmed";
    }
    return result.kind;
  }
  return "more_pending";
}

export async function runProductTranscriptionSchedule() {
  const workspaceId = getScriptPilotWorkspaceId();
  if (process.env.SCRIPT_AUTO_TRANSCRIBE_ENABLED === "false" || !transcriptionReady()) return { status: "disabled" };
  const scopes = await db.select({ id: workspaces.id }).from(workspaces)
    .where(workspaceId ? eq(workspaces.id, workspaceId) : undefined);
  for (const scope of scopes) await discoverTranscriptionProducts(scope.id);
  const status = await drainProductTranscriptionQueue();
  const mediaRecovery = await recoverProductTranscriptionMedia(workspaceId).catch(() => "unavailable");
  const [coverage] = await dailyProductCoverage(db, workspaceId);
  return { status, mediaRecovery, ...coverage, target: DAILY_PRODUCT_TARGET };
}

export async function runScriptPilot(workspaceId: string | null | undefined, scope: Scope) {
  if (!workspaceId || !isScriptPilotWorkspace(workspaceId) || !transcriptionReady()) return;
  try {
    await discoverTranscriptionProducts(workspaceId, scope);
    await drainProductTranscriptionQueue();
  } catch (error) {
    console.error("[Product Transcription] Discovery or dispatch failed", error);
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
  } catch (error) {
    console.error("[Script Library] Scan refresh failed", scanId, error);
  }
  if (reconciled) await runScriptPilot(workspaceId, { scanId });
}
