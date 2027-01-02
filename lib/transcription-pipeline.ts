import crypto from "crypto";
import { getQstashClient, getAppBaseUrl, getDeduplicationId } from "./qstash";
import { acquireLockDetailed, getCached, releaseLock, setCached } from "./cache-service";

export const INSTABOX_COOLDOWN_KEY = "transcription:instabox:cooldown";
const INSTABOX_LOCK_KEY = "lock:transcription:instabox";

export const ALLOWED_STORAGE_HOSTS = new Set([
  "fbcdn.net",
  "fna.fbcdn.net",
  "video.xx.fbcdn.net",
  "f001.backblazeb2.com",
  "f002.backblazeb2.com",
  "f004.backblazeb2.com",
  "api.backblazeb2.com",
  "supabase.co",
  "catbox.moe",
  "files.catbox.moe",
]);

/**
 * Validates whether the given media URL host is in the authorized allowlist.
 * Protects the backend against SSRF and unauthorized external requests.
 */
export function isAllowedMediaHost(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    for (const allowed of ALLOWED_STORAGE_HOSTS) {
      if (hostname === allowed || hostname.endsWith("." + allowed)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
  prob?: number;
}

/**
 * Extracts words strictly ending at or before t <= maxSeconds (default 3.2s).
 * Avoids broad segment overlaps where a 10-second sentence is wrongly labeled as a "3-second hook".
 */
export function clipOpeningHook(words: WordTimestamp[], maxSeconds = 3.2): string | null {
  if (!Array.isArray(words) || words.length === 0) return null;
  const hookWords: string[] = [];
  for (const w of words) {
    if (typeof w.end === "number" && w.end <= maxSeconds) {
      const clean = w.word?.trim();
      if (clean) hookWords.push(clean);
    } else {
      break;
    }
  }
  return hookWords.length > 0 ? hookWords.join(" ") : null;
}

/**
 * Generates an Upstash QStash compliant deduplication ID (underscores only, no colons).
 */
export function generateTranscriptionDeduplicationId(adId: string, mediaHash: string): string {
  return getDeduplicationId("transcribe", `${adId}_${mediaHash}`);
}

export interface EnqueueTranscriptionPayload {
  adId: string;
  mediaUrl: string;
  mediaHash: string;
  workspaceId?: string;
  transcriptId?: string;
  admissionId?: string;
  attempt?: number;
  language?: string | null;
  model?: "turbo" | "small";
}

export const TRANSCRIPTION_MODEL_VERSION = "faster-whisper-turbo-int8-v1";

export interface EnqueueTranscriptionResult {
  success: boolean;
  messageId?: string;
  rateLimited?: boolean;
  error?: string;
}

/**
 * Dispatches an asynchronous transcription job to QStash.
 * If QStash is unconfigured (e.g. in test or local offline environment), returns success: false with reason.
 */
export async function enqueueAdTranscription(
  payload: EnqueueTranscriptionPayload
): Promise<EnqueueTranscriptionResult> {
  const client = getQstashClient();
  if (!client) {
    return { success: false, error: "qstash_not_configured" };
  }

  const appUrl = getAppBaseUrl();
  const destinationUrl = `${appUrl}/api/qstash/transcribe-ad`;
  const deduplicationId = payload.admissionId
    ? getDeduplicationId("transcribe_auto", payload.admissionId)
    : generateTranscriptionDeduplicationId(payload.adId, payload.attempt ? `${payload.mediaHash}_${payload.attempt}` : payload.mediaHash);

  const configuredSecret = process.env.API_SECRET;
  const headers: Record<string, string> = {};
  if (configuredSecret) {
    headers["x-api-secret"] = configuredSecret;
  }

  try {
    const res = await client.publishJSON({
      url: destinationUrl,
      body: payload,
      deduplicationId,
      retries: payload.admissionId ? 0 : 2,
      flowControl: { key: "instabox-transcription", parallelism: 1 },
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    });

    return {
      success: true,
      messageId: res.messageId,
    };
  } catch (error: any) {
    console.error("[Transcription Pipeline] Failed to publish QStash job:", error?.message || error);
    return { success: false, error: error?.message || "publish_failed" };
  }
}

export interface InstaBoxTranscriptionResult {
  status: "completed" | "no_speech";
  media_hash: string;
  language?: string;
  language_confidence?: number;
  duration_seconds: number;
  is_truncated: boolean;
  full_text?: string;
  hook_text?: string | null;
  words?: WordTimestamp[];
  segments?: Array<{ id: number; start: number; end: number; text: string }>;
}

export interface ExecuteTranscriptionOptions {
  maxRetries?: number;
  initialBackoffMs?: number;
}

type TranscriptionResult = { success: true; data: InstaBoxTranscriptionResult }
  | { success: false; error: string; statusCode?: number; retryAfterSeconds?: number; deferred?: boolean };

function getProviderRetryDelay(response: Response, errorBody: string) {
  const cooldown = response.status === 409 && errorBody.includes("machine_cooldown");
  if (!cooldown && ![429, 502, 503, 504].includes(response.status)) return undefined;
  const header = response.headers.get("retry-after");
  const delay = header && /^\d+$/.test(header) ? Number(header)
    : header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN;
  return delay > 0 && Number.isFinite(delay) ? delay : cooldown ? 20 * 60 : 60;
}

export async function runSerializedInstaBoxTranscription(payload: EnqueueTranscriptionPayload): Promise<TranscriptionResult> {
  const lock = await acquireLockDetailed(INSTABOX_LOCK_KEY, 115);
  if (!lock.acquired) {
    return { success: false, error: "InstaBox worker is busy or unavailable", statusCode: 503, deferred: true };
  }
  try {
    const cooldownUntil = await getCached<number>(INSTABOX_COOLDOWN_KEY);
    if (cooldownUntil && cooldownUntil > Date.now()) {
      return { success: false, error: "InstaBox is cooling down", statusCode: 503,
        retryAfterSeconds: Math.ceil((cooldownUntil - Date.now()) / 1000), deferred: true };
    }
    const result = await executeTranscriptionOnInstaBox(payload, { maxRetries: 1 });
    if (!result.success && result.retryAfterSeconds) {
      await setCached(INSTABOX_COOLDOWN_KEY, Date.now() + result.retryAfterSeconds * 1000, result.retryAfterSeconds);
    }
    return result;
  } finally {
    await releaseLock(INSTABOX_LOCK_KEY, lock.token);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Directly dispatches an audio extraction and Whisper inference job to the live InstaBox MicroVM.
 * Automatically retries with exponential backoff on transient cold-start gateway errors (502, 503, 504).
 */
export async function executeTranscriptionOnInstaBox(
  payload: EnqueueTranscriptionPayload,
  options?: ExecuteTranscriptionOptions
): Promise<TranscriptionResult> {
  const instaboxUrl = process.env.INSTABOX_TRANSCRIPTION_URL?.replace(/\/$/, "");
  const apiKey = process.env.INSTABOX_TRANSCRIPTION_KEY;

  if (!instaboxUrl || !apiKey) {
    return { success: false, error: "InstaBox transcription service is not configured in environment" };
  }

  if (!isAllowedMediaHost(payload.mediaUrl)) {
    return { success: false, error: `Media host not allowed: ${payload.mediaUrl}`, statusCode: 400 };
  }

  const maxRetries = options?.maxRetries ?? 3;
  const initialBackoffMs = options?.initialBackoffMs ?? 2500;
  const retryableStatuses = new Set([502, 503, 504]);

  let lastError = "";
  let lastStatusCode = 500;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(`${instaboxUrl}/v1/transcribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": apiKey,
        },
        body: JSON.stringify({
          signed_media_url: payload.mediaUrl,
          media_hash: payload.mediaHash,
          language: payload.language || null,
          model: payload.model || "turbo",
        }),
        signal: AbortSignal.timeout(90000), // 90s timeout for inference and download
      });

      if (res.ok) {
        const data = (await res.json()) as InstaBoxTranscriptionResult;
        return { success: true, data };
      }

      const errText = await res.text().catch(() => "");
      lastStatusCode = res.status;
      lastError = `InstaBox responded with HTTP ${res.status}: ${errText.slice(0, 300)}`;
      const retryAfterSeconds = getProviderRetryDelay(res, errText);

      if (retryableStatuses.has(res.status) && !res.headers.has("retry-after") && attempt < maxRetries) {
        const backoff = initialBackoffMs * attempt;
        console.warn(`[InstaBox Client] Cold-start HTTP ${res.status} on attempt ${attempt}/${maxRetries}. MicroVM waking up. Retrying in ${backoff}ms...`);
        // Lightweight probe to help wake the microVM in background
        fetch(`${instaboxUrl}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => { });
        await sleep(backoff);
        continue;
      }

      return { success: false, error: lastError, statusCode: lastStatusCode, retryAfterSeconds,
        deferred: res.status === 429 || (res.status === 409 && retryAfterSeconds !== undefined) };
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      const isAbortOrTimeout = error?.name === "AbortError" || error?.name === "TimeoutError";
      const isNetworkError =
        isAbortOrTimeout ||
        error?.code === "ECONNRESET" ||
        error?.code === "ECONNREFUSED" ||
        error?.code === "ETIMEDOUT" ||
        errMsg.toLowerCase().includes("fetch failed") ||
        errMsg.toLowerCase().includes("network");

      lastStatusCode = 502;
      lastError = `InstaBox network error: ${errMsg}${error?.cause ? ` [cause: ${error.cause.message || error.cause}]` : ""}`;

      if (isNetworkError && attempt < maxRetries) {
        const backoff = initialBackoffMs * attempt;
        console.warn(`[InstaBox Client] Network error on attempt ${attempt}/${maxRetries} (${errMsg}). Retrying in ${backoff}ms...`);
        fetch(`${instaboxUrl}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => { });
        await sleep(backoff);
        continue;
      }

      return {
        success: false,
        error: lastError,
        statusCode: lastStatusCode,
      };
    }
  }

  return { success: false, error: lastError || "InstaBox transcription failed after retries", statusCode: lastStatusCode,
    retryAfterSeconds: lastStatusCode === 502 ? 60 : undefined };
}
