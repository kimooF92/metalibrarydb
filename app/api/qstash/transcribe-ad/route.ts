import { NextRequest, NextResponse } from "next/server";
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { adTranscripts, scriptTranscriptionAdmissions } from "@/db/schema";
import { canAccessObservedAd } from "@/lib/ad-workspace-access";
import { validateAdminRole } from "@/lib/api-guard";
import { setCached, forceReleaseLock } from "@/lib/cache-service";
import { registerCompletedScript } from "@/lib/script-registration";
import { isScriptPilotWorkspace } from "@/lib/script-pilot-policy";
import { drainProductTranscriptionQueue, finishScriptPilotAdmission } from "@/lib/script-pilot";
import { runSerializedInstaBoxTranscription, TRANSCRIPTION_MODEL_VERSION } from "@/lib/transcription-pipeline";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const payloadSchema = z.object({
  adId: z.uuid(),
  mediaUrl: z.url().max(8192),
  mediaHash: z.string().min(1).max(256),
  transcriptId: z.uuid().optional(),
  workspaceId: z.guid().optional(),
  admissionId: z.uuid().optional(),
  attempt: z.number().int().positive().optional(),
  language: z.string().max(10).nullish(),
  model: z.enum(["turbo", "small"]).optional(),
});

export async function handleTranscribeTask(req: Request | NextRequest) {
  const parsed = payloadSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid transcription payload" }, { status: 400 });
  const body = parsed.data;
  const { adId, mediaHash, transcriptId, workspaceId, admissionId } = body;
  const admissions = scriptTranscriptionAdmissions;
  const auto = Boolean(admissionId);
  const lockKey = `lock:transcribe:${adId}`;
  const target = and(
    eq(adTranscripts.adId, adId), eq(adTranscripts.mediaHash, mediaHash),
    eq(adTranscripts.modelVersion, TRANSCRIPTION_MODEL_VERSION),
    transcriptId ? eq(adTranscripts.id, transcriptId) : undefined,
    body.attempt ? eq(adTranscripts.attemptCount, body.attempt) : undefined,
  );

  const admission = admissionId && transcriptId && workspaceId ? and(
    eq(admissions.id, admissionId), eq(admissions.workspaceId, workspaceId), eq(admissions.transcriptId, transcriptId),
    eq(admissions.mediaKey, `${TRANSCRIPTION_MODEL_VERSION}:auto-language:${mediaHash}`),
  ) : undefined;
  if (auto && (!admission || body.language || body.model === "small")) {
    return NextResponse.json({ error: "Invalid pilot admission" }, { status: 400 });
  }

  let claimed = false;
  let finalStatus = "failed";
  try {
    if (admission) {
      const [row] = await db.update(admissions).set({ status: "running", startedAt: new Date() })
        .where(and(admission, eq(admissions.status, "queued"))).returning({ id: admissions.id });
      if (!row) return NextResponse.json({ status: "skipped" });
      claimed = true;
      if (!isScriptPilotWorkspace(workspaceId) || !workspaceId || !await canAccessObservedAd(adId, workspaceId)) {
        await db.update(adTranscripts).set({ status: "failed", errorCode: "AUTO_CANCELLED", updatedAt: new Date() })
          .where(and(target, eq(adTranscripts.status, "pending")));
        finalStatus = "cancelled";
        return NextResponse.json({ status: finalStatus });
      }
    }

    const [job] = await db.update(adTranscripts).set({ status: "processing", updatedAt: new Date() })
      .where(and(target, auto ? eq(adTranscripts.status, "pending") : inArray(adTranscripts.status, ["pending", "processing"])))
      .returning({ id: adTranscripts.id });
    if (!job) {
      finalStatus = "skipped";
      return NextResponse.json({ status: finalStatus });
    }

    const result = await runSerializedInstaBoxTranscription(body);
    if (!result.success) {
      const retries = Number(req.headers.get("upstash-retried") ?? req.headers.get("x-upstash-retried") ?? 0);
      const retryable = result.deferred || [502, 503, 504].includes(result.statusCode ?? 500);
      if (!auto && retryable && retries < 2) {
        return NextResponse.json({ error: result.error, willRetry: true }, { status: 503 });
      }
      await db.update(adTranscripts).set({
        status: "failed",
        errorCode: auto && result.deferred ? "AUTO_DEFERRED" : `INSTABOX_ERR_${result.statusCode || 500}`,
        errorMessage: auto ? null : result.error,
        attemptCount: auto && result.deferred ? sql`greatest(${adTranscripts.attemptCount} - 1, 0)` : undefined,
        updatedAt: new Date(),
      }).where(and(target, eq(adTranscripts.status, "processing")));
      if (auto) {
        finalStatus = result.deferred ? "deferred" : "failed";
        return NextResponse.json({ status: finalStatus });
      }
      return NextResponse.json({ error: result.error }, { status: result.statusCode || 500 });
    }

    const data = result.data;
    const [persisted] = await db.update(adTranscripts).set({
      status: data.status,
      language: data.language,
      languageConfidence: data.language_confidence == null ? null : String(data.language_confidence),
      fullText: data.full_text,
      hookText: data.hook_text,
      words: data.words,
      segments: data.segments,
      durationSeconds: data.duration_seconds == null ? null : String(data.duration_seconds),
      isTruncated: data.is_truncated,
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date(),
    }).where(and(target, eq(adTranscripts.status, "processing")))
      .returning({ id: adTranscripts.id });
    if (!persisted) {
      finalStatus = "skipped";
      return NextResponse.json({ status: finalStatus });
    }

    finalStatus = data.status;
    if (data.status === "completed") await registerCompletedScript(workspaceId, adId, job.id);
    await setCached(`cache:transcript:${adId}`, {
      id: job.id, adId, status: data.status, language: data.language,
      languageConfidence: data.language_confidence,
      fullText: data.full_text, hookText: data.hook_text, words: data.words, segments: data.segments,
      durationSeconds: data.duration_seconds, isTruncated: data.is_truncated,
      full_text: data.full_text, hook_text: data.hook_text, duration_seconds: data.duration_seconds,
    }, 7 * 86400).catch(() => {});
    return NextResponse.json({ success: true, status: data.status });
  } catch (error) {
    if (claimed) {
      await db.update(adTranscripts).set({ status: "failed", errorCode: "AUTO_EXECUTION", updatedAt: new Date() })
        .where(and(target, inArray(adTranscripts.status, ["processing", "pending"]))).catch(() => {});
    }
    console.error("[QStash Transcribe Task] Unexpected error", error);
    return NextResponse.json({ error: "Transcription task failed" }, { status: 500 });
  } finally {
    if (admissionId && workspaceId && claimed) {
      await finishScriptPilotAdmission(admissionId, workspaceId, mediaHash, finalStatus);
      if (finalStatus !== "deferred" && finalStatus !== "cancelled") {
        await drainProductTranscriptionQueue().catch((error) => {
          console.error("[Product Transcription] Could not dispatch next ad", error);
        });
      }
    }
    if (!auto) await forceReleaseLock(lockKey).catch(() => {});
  }
}

export async function POST(req: Request | NextRequest) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    if (process.env.NODE_ENV === "development" && !process.env.QSTASH_TOKEN) {
      const authError = await validateAdminRole(req);
      return authError ?? handleTranscribeTask(req);
    }
    return NextResponse.json({ error: "QStash signing keys missing" }, { status: 503 });
  }
  return verifySignatureAppRouter(handleTranscribeTask, { currentSigningKey, nextSigningKey, clockTolerance: 60 })(req);
}

