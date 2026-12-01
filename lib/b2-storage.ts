import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { uploadMediaFromUrlToCatbox, uploadBufferToCatbox } from "./catbox-storage";
import { uploadBufferToSupabase } from "./supabase-storage";
import { computeSha256, computeDHash } from "./media-hasher";
import { compressImageBuffer } from "./image-compressor";

// Global set of in-flight B2 background upload promises to guarantee clean process drain
const inFlightB2Uploads = new Set<Promise<any>>();

export function registerPendingB2Upload<T>(promise: Promise<T>): Promise<T> {
  inFlightB2Uploads.add(promise);
  promise.finally(() => inFlightB2Uploads.delete(promise)).catch(() => {});
  return promise;
}

export async function waitForB2UploadsDrain(timeoutMs = 30000): Promise<{ drained: number; remaining: number }> {
  const startCount = inFlightB2Uploads.size;
  if (startCount === 0) return { drained: 0, remaining: 0 };

  console.log(`[B2 Storage] Waiting for ${startCount} in-flight B2 upload(s) to drain (max ${timeoutMs / 1000}s)...`);
  const deadline = Date.now() + timeoutMs;

  while (inFlightB2Uploads.size > 0 && Date.now() < deadline) {
    await Promise.race([
      Promise.all(Array.from(inFlightB2Uploads)),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  }

  const remaining = inFlightB2Uploads.size;
  const drained = startCount - remaining;
  if (remaining > 0) {
    console.warn(`[B2 Storage] Timeout: ${remaining} uploads still pending after ${timeoutMs / 1000}s.`);
  } else {
    console.log(`[B2 Storage] All ${drained} in-flight B2 uploads successfully drained.`);
  }
  return { drained, remaining };
}

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// Max buffer size to store in Supabase Storage (1.5MB) to protect the 1GB free tier quota
export const MAX_SUPABASE_STORAGE_BYTES = 1.5 * 1024 * 1024;

export function canUseSupabaseStorageFallback(
  keyPrefix: "videos" | "thumbnails" | "images",
  byteLength: number,
  isVideo = false
): boolean {
  return keyPrefix === "thumbnails" && !isVideo && byteLength <= MAX_SUPABASE_STORAGE_BYTES;
}

export function isVideoMedia(
  keyPrefix: "videos" | "thumbnails" | "images",
  sourceUrl: string,
  contentType?: string | null
): boolean {
  return (
    keyPrefix === "videos" ||
    sourceUrl.toLowerCase().includes(".mp4") ||
    contentType?.toLowerCase().startsWith("video/") === true
  );
}

export function isB2Configured(): boolean {
  const keyId = process.env.B2_APPLICATION_KEY_ID?.trim() || process.env.B2_KEY_ID?.trim();
  const appKey = process.env.B2_APPLICATION_KEY?.trim();
  const bucketName = process.env.B2_BUCKET_NAME?.trim() || "meta-ad-media-feed";
  return Boolean(keyId && appKey && bucketName);
}

let cachedS3Client: S3Client | null = null;
const knownUploadedKeys = new Set<string>();

function getS3Client(): S3Client | null {
  if (!isB2Configured()) return null;
  if (cachedS3Client) return cachedS3Client;

  const keyId = (process.env.B2_APPLICATION_KEY_ID?.trim() || process.env.B2_KEY_ID?.trim())!;
  const appKey = process.env.B2_APPLICATION_KEY?.trim()!;
  const endpoint = process.env.B2_ENDPOINT?.trim() || "s3.eu-central-003.backblazeb2.com";
  const region = process.env.B2_REGION?.trim() || "eu-central-003";
  const formattedEndpoint = endpoint.startsWith("http") ? endpoint : `https://${endpoint}`;

  cachedS3Client = new S3Client({
    endpoint: formattedEndpoint,
    region: region,
    credentials: {
      accessKeyId: keyId,
      secretAccessKey: appKey,
    },
  });

  return cachedS3Client;
}

/**
 * Uploads a Buffer asset directly to Backblaze B2.
 */
export async function uploadBufferToB2(
  buffer: Buffer,
  key: string,
  contentType: string = "application/octet-stream"
): Promise<string | null> {
  const client = getS3Client();
  const bucketName = process.env.B2_BUCKET_NAME?.trim() || "meta-ad-media-feed";

  if (!client) {
    return null;
  }

  // If already uploaded in this runtime session, return internal streaming path immediately
  if (knownUploadedKeys.has(key)) {
    return `/api/spy/b2-media?key=${encodeURIComponent(key)}`;
  }

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );

    knownUploadedKeys.add(key);

    // Return internal streaming route URL which streams directly from B2
    return `/api/spy/b2-media?key=${encodeURIComponent(key)}`;
  } catch (err: any) {
    console.warn(`[B2 Storage] B2 upload skipped/failed (${err.message}). Trying alternative storage...`);
    return null;
  }
}

export interface MediaUploadResult {
  url: string | null;
  mediaHash: string | null;
  perceptualHash: string | null;
  wasReused: boolean;
}

/**
 * Downloads a video or image from a remote URL, computes SHA-256 and Perceptual dHash,
 * and uploads using a Quota-Protective Strategy:
 *
 * 1. Backblaze B2 (if configured and quota allows)
 * 2. Catbox.moe / Litterbox (100% free, unlimited storage, 200MB max per video)
 * 3. Supabase Storage (ONLY for lightweight thumbnails < 1.5MB to preserve the 1GB quota)
 * 4. Original Meta CDN URL fallback
 */
export async function uploadMediaWithHashing(
  sourceUrl: string,
  keyPrefix: "videos" | "thumbnails" | "images",
  fallbackFilename?: string,
  options?: { maxBytes?: number }
): Promise<MediaUploadResult> {
  if (!sourceUrl) {
    return { url: null, mediaHash: null, perceptualHash: null, wasReused: false };
  }

  try {
    const isVideoByHint = isVideoMedia(keyPrefix, sourceUrl);
    const maxBytes = options?.maxBytes ?? Infinity;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), isVideoByHint ? 45000 : 25000);

    const res = await fetch(sourceUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Referer: "https://www.facebook.com/",
        Accept: "*/*",
      },
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      console.warn(`[Storage Engine] Failed to fetch source media ${sourceUrl}: status ${res.status}`);
      // Try Catbox direct URL upload as an alternative
      const catboxFallbackUrl = await uploadMediaFromUrlToCatbox(sourceUrl, fallbackFilename || "media");
      return {
        url: catboxFallbackUrl || sourceUrl,
        mediaHash: null,
        perceptualHash: null,
        wasReused: false,
      };
    }

    const declaredLength = Number(res.headers.get("content-length") || 0);
    if (Number.isFinite(maxBytes) && declaredLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return { url: sourceUrl, mediaHash: null, perceptualHash: null, wasReused: false };
    }

    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || (Number.isFinite(maxBytes) && arrayBuf.byteLength > maxBytes)) {
      return { url: sourceUrl, mediaHash: null, perceptualHash: null, wasReused: false };
    }

    let uploadBuffer: Buffer = Buffer.from(arrayBuf);

    let contentType = res.headers.get("content-type") || "application/octet-stream";
    const isVideo = isVideoMedia(keyPrefix, sourceUrl, contentType);

    let ext = ".jpg";
    if (isVideo || contentType.includes("video")) {
      ext = ".mp4";
      if (!contentType.includes("video")) contentType = "video/mp4";
    } else {
      // 🎯 Maximum Compression: Compress thumbnails and image creatives to WebP using Sharp
      const compressed = await compressImageBuffer(uploadBuffer, { keyPrefix });
      uploadBuffer = Buffer.from(compressed.buffer);
      contentType = compressed.contentType;
      ext = compressed.ext;
    }

    // 1. Compute SHA-256 binary hash on the compressed buffer
    const mediaHash = computeSha256(uploadBuffer);

    // 2. Compute 64-bit Perceptual dHash for thumbnails and images
    let perceptualHash: string | null = null;
    if (keyPrefix === "thumbnails" || !isVideo) {
      try {
        perceptualHash = await computeDHash(uploadBuffer);
      } catch {}
    }

    // Content-Addressable Storage Key (deduplicates identical files)
    const contentKey = `${keyPrefix}/${mediaHash}${ext}`;
    const wasAlreadyKnown = knownUploadedKeys.has(contentKey);

    // Tier 1: Try Backblaze B2
    const b2Url = await uploadBufferToB2(uploadBuffer, contentKey, contentType);
    if (b2Url) {
      return {
        url: b2Url,
        mediaHash,
        perceptualHash,
        wasReused: wasAlreadyKnown,
      };
    }

    // Tier 2: Catbox.moe (Unlimited Free Storage for heavy videos & images)
    console.log(`[Storage Engine] Uploading ${contentKey} (${(uploadBuffer.length / 1024 / 1024).toFixed(2)} MB) to Catbox...`);
    const catboxUrl = await uploadBufferToCatbox(uploadBuffer, `${mediaHash}${ext}`, contentType);
    if (catboxUrl) {
      return {
        url: catboxUrl,
        mediaHash,
        perceptualHash,
        wasReused: false,
      };
    }

    // Tier 3: Supabase Storage fallback is DISABLED by default to protect project egress limits
    // and avoid RLS errors with anon keys. Directly preserve the Meta CDN source URL instead.
    if (process.env.ENABLE_SUPABASE_STORAGE_FALLBACK === "true" && canUseSupabaseStorageFallback(keyPrefix, uploadBuffer.length, isVideo)) {
      const supabaseUrl = await uploadBufferToSupabase(uploadBuffer, contentKey, contentType);
      if (supabaseUrl) {
        console.log(`[Storage Engine] Stored to Supabase Storage fallback: ${supabaseUrl}`);
        return {
          url: supabaseUrl,
          mediaHash,
          perceptualHash,
          wasReused: false,
        };
      }
    }

    // Tier 4: Fallback to source URL
    return {
      url: sourceUrl,
      mediaHash,
      perceptualHash,
      wasReused: false,
    };
  } catch (err: any) {
    console.error(`[Storage Engine] Primary upload error for ${sourceUrl}:`, err.message);
    const catboxUrl = await uploadMediaFromUrlToCatbox(sourceUrl, fallbackFilename || "media");
    return {
      url: catboxUrl || sourceUrl,
      mediaHash: null,
      perceptualHash: null,
      wasReused: false,
    };
  }
}

/**
 * Backward-compatible helper for existing callers.
 */
export async function uploadMediaFromUrlToB2(
  sourceUrl: string,
  keyPrefix: "videos" | "thumbnails" | "images",
  filename: string
): Promise<string | null> {
  const result = await uploadMediaWithHashing(sourceUrl, keyPrefix, filename);
  return result.url;
}
