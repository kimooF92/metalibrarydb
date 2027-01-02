import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import { idempotencyKeys, runs, tasks } from "@trigger.dev/sdk";
import { db } from "@/db";
import { ads, productTranscriptionQueue as queue, scrapedProducts } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { acquireLockDetailed, getCached, releaseLock, setCached } from "@/lib/cache-service";
import { pilotVideoUrl } from "@/lib/script-pilot-policy";
import { TRANSCRIPTION_MODEL_VERSION } from "@/lib/transcription-pipeline";
import type { RefreshAdMediaResult } from "@/src/trigger/ad-media-refresher";

const STATE_KEY = "product-transcription:media-refresh";
const LOCK_KEY = "lock:product-transcription:media-refresh";
const DAY = 86_400_000;
const MAX_REFRESHES_PER_DAY = 16;

type RefreshState = {
  attempts: { adId: string; at: number }[];
  active?: { id: string; productId: string; workspaceId: string };
  pausedUntil?: number;
};

export async function recoverProductTranscriptionMedia(workspaceId: string | undefined) {
  if (!process.env.TRIGGER_SECRET_KEY) return "disabled";
  const lock = await acquireLockDetailed(LOCK_KEY, 65);
  if (!lock.acquired) return "busy";
  try {
    const state = await getCached<RefreshState>(STATE_KEY) ?? { attempts: [] };
    if (state.pausedUntil && state.pausedUntil > Date.now()) return "backoff";
    if (state.active) {
      const run = await runs.retrieve(state.active.id);
      if (!run.isCompleted && !["FAILED", "CRASHED", "CANCELED", "SYSTEM_FAILURE", "TIMED_OUT", "EXPIRED"].includes(run.status)) {
        return "running";
      }
      const result = run.output as RefreshAdMediaResult | undefined;
      if (result?.error && /rate.limit|captcha/i.test(result.error)) {
        state.pausedUntil = Date.now() + 6 * 60 * 60_000;
      } else if (result?.success && pilotVideoUrl(result.mediaUrls ?? null)) {
        await db.update(queue).set({
          nextCheckAt: sql`now()`, afterAdId: null, hasVideo: false, hasUnfinishedVideo: false, latestTranscriptAt: null,
        }).where(and(eq(queue.productId, state.active.productId), eq(queue.workspaceId, state.active.workspaceId)));
      }
      delete state.active;
      await setCached(STATE_KEY, state, 8 * 86_400);
      if (state.pausedUntil && state.pausedUntil > Date.now()) return "backoff";
    }

    state.attempts = state.attempts.filter(({ at }) => at > Date.now() - 7 * DAY);
    if (state.attempts.filter(({ at }) => at > Date.now() - DAY).length >= MAX_REFRESHES_PER_DAY) return "budget";
    const attemptedIds = state.attempts.map(({ adId }) => adId);
    const candidates = await db.select({
      adId: ads.id, adArchiveId: ads.adArchiveId, productId: queue.productId,
      workspaceId: queue.workspaceId, mediaUrls: ads.mediaUrls,
    }).from(queue)
      .innerJoin(scrapedProducts, and(eq(scrapedProducts.id, queue.productId), eq(scrapedProducts.workspaceId, queue.workspaceId)))
      .innerJoin(ads, and(eq(ads.productId, queue.productId), eq(ads.mediaType, "video")))
      .where(and(workspaceId ? eq(queue.workspaceId, workspaceId) : undefined,
        observedInWorkspace(ads.id, queue.workspaceId),
        attemptedIds.length ? notInArray(ads.id, attemptedIds) : undefined,
        sql`not exists (select 1 from ad_transcripts t where t.ad_id = ${ads.id}
          and t.model_version = ${TRANSCRIPTION_MODEL_VERSION} and t.status in ('completed', 'no_speech'))`))
      .orderBy(asc(queue.videoCount), asc(ads.isArchived), asc(queue.nextCheckAt), asc(ads.id)).limit(150);
    const candidate = candidates.find((ad) => !pilotVideoUrl(ad.mediaUrls));
    if (!candidate) return "idle";

    const key = await idempotencyKeys.create(["product-transcription-media", candidate.adId, new Date().toISOString().slice(0, 10)], { scope: "global" });
    const handle = await tasks.trigger("refresh-ad-media", {
      adId: candidate.adId, adArchiveId: candidate.adArchiveId, force: false,
    }, { idempotencyKey: key, idempotencyKeyTTL: "24h", ttl: "15m", maxAttempts: 1 });
    state.attempts.push({ adId: candidate.adId, at: Date.now() });
    state.active = { id: handle.id, productId: candidate.productId, workspaceId: candidate.workspaceId };
    await setCached(STATE_KEY, state, 8 * 86_400);
    return "queued";
  } finally {
    await releaseLock(LOCK_KEY, lock.token);
  }
}
