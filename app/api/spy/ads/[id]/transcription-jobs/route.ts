import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { ads, adTranscripts, adObservations, trackedPages } from "@/db/schema";
import { eq, and, desc, gte, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { validateApiSecret } from "@/lib/api-guard";
import { getActiveWorkspace } from "@/lib/workspace-server";
import { getCached, setCached, acquireLockDetailed, forceReleaseLock } from "@/lib/cache-service";
import { isGenuineVideoUrl } from "@/lib/fb-cdn";
import { isQStashConfigured } from "@/lib/qstash";
import { enqueueAdTranscription, runSerializedInstaBoxTranscription, TRANSCRIPTION_MODEL_VERSION } from "@/lib/transcription-pipeline";
import { canAccessObservedAd } from "@/lib/ad-workspace-access";
import { registerCompletedScript } from "@/lib/script-registration";
import { scriptVideoIdentity } from "@/lib/script-pilot-policy";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * GET /api/spy/ads/[id]/transcription-jobs
 * Fetches the transcript status and result for a specific ad.
 * Verifies workspace access before reading the shared transcript cache.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await validateApiSecret(req);
  if (authError) return authError;

  const { id: adId } = await params;
  if (!z.uuid().safeParse(adId).success) {
    return NextResponse.json({ error: "Invalid ad id" }, { status: 400 });
  }

  const activeWorkspace = await getActiveWorkspace(req);
  if (!(await canAccessObservedAd(adId, activeWorkspace.id))) {
    return NextResponse.json({ error: "Ad not found in this workspace" }, { status: 404 });
  }
  const cacheKey = `cache:transcript:${adId}`;

  // Read cached transcript data only after the projected authorization query.
  const cached = await getCached<any>(cacheKey);
  if (cached) {
    return NextResponse.json({
      status: cached.status || "completed",
      source: "cache",
      transcript: cached,
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // 2. Query DB with strict lean projection (never SELECT *)
  const [record] = await db
    .select({
      id: adTranscripts.id,
      adId: adTranscripts.adId,
      status: adTranscripts.status,
      language: adTranscripts.language,
      languageConfidence: adTranscripts.languageConfidence,
      fullText: adTranscripts.fullText,
      hookText: adTranscripts.hookText,
      words: adTranscripts.words,
      segments: adTranscripts.segments,
      durationSeconds: adTranscripts.durationSeconds,
      isTruncated: adTranscripts.isTruncated,
      errorCode: adTranscripts.errorCode,
      errorMessage: adTranscripts.errorMessage,
      createdAt: adTranscripts.createdAt,
      updatedAt: adTranscripts.updatedAt,
    })
    .from(adTranscripts)
    .where(eq(adTranscripts.adId, adId))
    .orderBy(desc(adTranscripts.updatedAt), desc(adTranscripts.id))
    .limit(1);

  if (!record) {
    return NextResponse.json({ status: "none", message: "No transcription found" }, { status: 404 });
  }

  // If completed, cache in Redis for 7 days
  if (record.status === "completed" && record.fullText) {
    await setCached(cacheKey, record, 7 * 86400).catch(() => { });
  }

  return NextResponse.json({
    status: record.status,
    source: "db",
    transcript: record,
  }, { headers: { "Cache-Control": "private, no-store" } });
}

/**
 * POST /api/spy/ads/[id]/transcription-jobs
 * Enqueues or starts an on-demand transcription for a video ad.
 * Protects against race conditions with distributed Redis locks.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await validateApiSecret(req);
  if (authError) return authError;

  const { id: adId } = await params;
  if (!z.uuid().safeParse(adId).success) {
    return NextResponse.json({ error: "Invalid ad id" }, { status: 400 });
  }

  const activeWorkspace = await getActiveWorkspace(req);

  // 1. Verify workspace authorization and resolve video ad details
  const [adRecord] = await db
    .select({
      id: ads.id,
      mediaType: ads.mediaType,
      mediaHash: ads.mediaHash,
      mediaUrls: ads.mediaUrls,
    })
    .from(ads)
    .innerJoin(adObservations, eq(adObservations.adId, ads.id))
    .innerJoin(trackedPages, eq(trackedPages.id, adObservations.trackedPageId))
    .where(
      and(
        eq(ads.id, adId),
        eq(trackedPages.workspaceId, activeWorkspace.id)
      )
    )
    .limit(1);

  if (!adRecord) {
    return NextResponse.json({ error: "Ad not found or unauthorized in this workspace" }, { status: 404 });
  }

  if (adRecord.mediaType !== "video" && (!adRecord.mediaUrls || adRecord.mediaUrls.length === 0)) {
    return NextResponse.json({ error: "Ad creative is not a video or has no media URLs" }, { status: 400 });
  }

  const videoUrl =
    adRecord.mediaUrls?.find(isGenuineVideoUrl) || adRecord.mediaUrls?.[0];
  if (!videoUrl) {
    return NextResponse.json({ error: "Video URL not found on ad record" }, { status: 400 });
  }

  const mediaHash = scriptVideoIdentity(adId, videoUrl, adRecord.mediaHash);
  const legacyHash = adRecord.mediaHash || `hash_${adId.slice(0, 8)}`;
  const modelVersion = TRANSCRIPTION_MODEL_VERSION;
  const lockKey = `lock:transcribe:${adId}`;
  const activeWindow = sql`now() - interval '15 minutes'`;

  // 2. Check if already completed in DB or Redis
  const [existing] = await db
    .select({ id: adTranscripts.id, status: adTranscripts.status })
    .from(adTranscripts)
    .where(
      and(
        eq(adTranscripts.adId, adId),
        inArray(adTranscripts.mediaHash, [mediaHash, legacyHash]),
        or(inArray(adTranscripts.status, ["completed", "no_speech"]),
          and(inArray(adTranscripts.status, ["pending", "processing"]), gte(adTranscripts.updatedAt, activeWindow))),
        eq(adTranscripts.modelVersion, modelVersion)
      )
    )
    .orderBy(desc(sql`${adTranscripts.mediaHash} = ${mediaHash}`), desc(adTranscripts.updatedAt))
    .limit(1);

  if (existing) {
    if (existing.status === "completed") await registerCompletedScript(activeWorkspace.id, adId, existing.id);
    if (existing.status === "completed" || existing.status === "no_speech") {
      const cached = await getCached<{ id: string; status: string }>(`cache:transcript:${adId}`);
      if (cached?.id === existing.id && cached.status === existing.status) {
        return NextResponse.json({ jobId: existing.id, status: existing.status, source: "cache", transcript: cached });
      }
    }
    return NextResponse.json({ jobId: existing.id, status: existing.status }, { status: 200 });
  }

  // 3. Acquire distributed Redis lock to prevent double-click stampedes
  const lockResult = await acquireLockDetailed(lockKey, 60);
  if (!lockResult.acquired) {
    return NextResponse.json(
      { status: "processing", message: "Transcription is already in progress" },
      { status: 202 }
    );
  }

  // 4. Upsert processing record in DB
  const [job] = await db
    .insert(adTranscripts)
    .values({
      adId,
      mediaHash,
      modelVersion,
      status: "processing",
      attemptCount: 1,
    })
    .onConflictDoUpdate({
      target: [adTranscripts.adId, adTranscripts.mediaHash, adTranscripts.modelVersion],
      set: {
        status: "processing",
        errorCode: null,
        errorMessage: null,
        attemptCount: sql`${adTranscripts.attemptCount} + 1`,
        updatedAt: new Date(),
      },
      setWhere: or(eq(adTranscripts.status, "failed"), and(
        inArray(adTranscripts.status, ["pending", "processing"]), sql`${adTranscripts.updatedAt} < ${activeWindow}`,
      )),
    })
    .returning({ id: adTranscripts.id, attemptCount: adTranscripts.attemptCount });

  if (!job) {
    await forceReleaseLock(lockKey).catch(() => {});
    return NextResponse.json({ status: "processing", message: "Transcription is already in progress" }, { status: 202 });
  }
  const jobId = job.id;

  // 5. If QStash is configured, dispatch the job to the Upstash QStash queue
  if (isQStashConfigured()) {
    const enqueueRes = await enqueueAdTranscription({
      adId,
      mediaUrl: videoUrl,
      mediaHash,
      workspaceId: activeWorkspace.id,
      transcriptId: jobId,
      attempt: job.attemptCount,
    });

    if (enqueueRes.success) {
      return NextResponse.json({
        jobId,
        status: "pending",
        message: "Transcription job queued in Upstash QStash",
        messageId: enqueueRes.messageId,
      }, { status: 202 });
    }

    console.warn("[Transcription Jobs] QStash enqueue failed, falling back to direct execution:", enqueueRes.error);
  }

  // 6. Direct execution fallback (when QStash is unconfigured or during offline dev)
  try {
    const res = await runSerializedInstaBoxTranscription({ adId, mediaUrl: videoUrl, mediaHash });
    if (res.success) {
      const d = res.data;
      const [updatedRecord] = await db
        .update(adTranscripts)
        .set({
          status: d.status,
          language: d.language,
          languageConfidence: d.language_confidence ? String(d.language_confidence) : null,
          fullText: d.full_text,
          hookText: d.hook_text,
          words: d.words,
          segments: d.segments,
          durationSeconds: d.duration_seconds ? String(d.duration_seconds) : null,
          isTruncated: d.is_truncated,
          errorCode: null,
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(eq(adTranscripts.id, jobId))
        .returning({
          id: adTranscripts.id,
          adId: adTranscripts.adId,
          status: adTranscripts.status,
          language: adTranscripts.language,
          languageConfidence: adTranscripts.languageConfidence,
          fullText: adTranscripts.fullText,
          hookText: adTranscripts.hookText,
          words: adTranscripts.words,
          segments: adTranscripts.segments,
          durationSeconds: adTranscripts.durationSeconds,
          isTruncated: adTranscripts.isTruncated,
          updatedAt: adTranscripts.updatedAt,
        });

      const responsePayload = updatedRecord || d;
      if (updatedRecord?.status === "completed") {
        await registerCompletedScript(activeWorkspace.id, adId, updatedRecord.id);
      }
      await setCached(`cache:transcript:${adId}`, responsePayload, 7 * 86400).catch(() => { });
      await forceReleaseLock(lockKey).catch(() => { });

      return NextResponse.json({
        jobId,
        status: d.status,
        transcript: responsePayload,
      });
    } else {
      await db
        .update(adTranscripts)
        .set({
          status: "failed",
          errorCode: "INSTABOX_FAILED",
          errorMessage: res.error,
          updatedAt: new Date(),
        })
        .where(eq(adTranscripts.id, jobId));

      await forceReleaseLock(lockKey).catch(() => { });

      return NextResponse.json(
        { jobId, status: "failed", error: res.error },
        { status: res.statusCode || 400 }
      );
    }
  } catch (err: any) {
    await db
      .update(adTranscripts)
      .set({
        status: "failed",
        errorCode: "UNHANDLED_EXCEPTION",
        errorMessage: err.message,
        updatedAt: new Date(),
      })
      .where(eq(adTranscripts.id, jobId));

    await forceReleaseLock(lockKey).catch(() => { });

    return NextResponse.json(
      { jobId, status: "failed", error: err.message || "Transcription failed" },
      { status: 500 }
    );
  }
}
