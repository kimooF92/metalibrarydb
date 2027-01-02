/**
 * lib/fb-cdn.ts
 *
 * Utilities for Meta / Facebook CDN URL inspection, expiration detection,
 * and safe media fallback management.
 */

/**
 * Checks whether a given URL is a Meta / Facebook CDN asset.
 */
export function isFbCdnUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  return (
    url.includes("fbcdn.net") ||
    url.includes("facebook.com") ||
    url.includes("fbsbx.com") ||
    url.includes("cdninstagram.com") ||
    url.includes("instagram.com")
  );
}

/**
 * Checks whether a URL is a permanent cloud storage asset (e.g. Backblaze B2, Catbox, Supabase)
 * which never expires via Facebook CDN URL token rules.
 */
export function isPermanentMediaUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  return (
    url.includes("/api/spy/b2-media") ||
    url.includes("backblazeb2.com") ||
    url.includes("catbox.moe") ||
    url.includes("res.cloudinary.com") ||
    url.includes("supabase.co") ||
    url.includes("s3.amazonaws.com")
  );
}

/**
 * Checks whether a URL is a genuine video stream/file (.mp4, /videos/, video CDN, etc.)
 * and strictly NOT a static image (.jpg, .jpeg, .png, .webp).
 */
export function isGenuineVideoUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  const clean = url.toLowerCase();
  // Strictly filter out static raster images
  if (
    clean.includes(".jpg") ||
    clean.includes(".jpeg") ||
    clean.includes(".png") ||
    clean.includes(".webp") ||
    clean.includes(".gif")
  ) {
    return false;
  }
  return (
    clean.includes(".mp4") ||
    clean.includes("/videos/") ||
    clean.includes("video.") ||
    clean.includes("fbcdn.net/o1/v/") ||
    clean.includes("b2/videos/")
  );
}

export function selectPlayableAdVideo(urls: readonly string[] | null | undefined): string | null {
  const playable = urls?.filter((url) => {
    const parsed = URL.parse(url);
    const supported = parsed
      ? parsed.protocol === "https:" && !parsed.username && !parsed.password
      : url.startsWith("/api/spy/b2-media?key=");
    return supported && isGenuineVideoUrl(url) && !isFbCdnUrlExpired(url);
  });
  return playable?.find(isPermanentMediaUrl) ?? playable?.[0] ?? null;
}

/**
 * Inspects a Meta / Facebook CDN URL for the `oe` (expiration) parameter.
 * Meta CDN URLs embed a hexadecimal unix timestamp in `oe`.
 * e.g., `?oe=67C5A3E0` -> 1740973024 seconds since epoch.
 *
 * Returns:
 * - `true` if the URL is confirmed to be expired
 * - `false` if the URL is still valid, is permanent storage, or does not carry an `oe` param
 */
export function isFbCdnUrlExpired(
  url: string | null | undefined,
  bufferMs = 30_000,
  nowMs = Date.now()
): boolean {
  if (!url || typeof url !== "string") return true;

  // Permanent storage URLs never expire under FB rules
  if (isPermanentMediaUrl(url)) {
    return false;
  }

  // Non-FB CDN URLs do not expire under FB rules
  if (!isFbCdnUrl(url)) {
    return false;
  }

  try {
    const urlObj = new URL(url);
    const oeHex = urlObj.searchParams.get("oe");
    if (!oeHex) {
      // If there's no `oe` parameter, cannot verify expiration from URL alone
      return false;
    }

    const expirySec = parseInt(oeHex, 16);
    if (isNaN(expirySec) || expirySec <= 0) {
      return false;
    }

    const expiryMs = expirySec * 1000;
    return nowMs >= (expiryMs - bufferMs);
  } catch {
    return false;
  }
}

/**
 * Extracts the expiration Date from a Meta CDN URL, or null if not found.
 */
export function getFbCdnExpirationDate(url: string | null | undefined): Date | null {
  if (!url || typeof url !== "string" || !isFbCdnUrl(url)) return null;
  try {
    const urlObj = new URL(url);
    const oeHex = urlObj.searchParams.get("oe");
    if (!oeHex) return null;
    const expirySec = parseInt(oeHex, 16);
    if (isNaN(expirySec) || expirySec <= 0) return null;
    return new Date(expirySec * 1000);
  } catch {
    return null;
  }
}

export interface AdMediaRefreshCheckTarget {
  mediaUrls?: string[] | null;
  thumbnailUrl?: string | null;
  signedThumbnailUrl?: string | null;
}

/**
 * Checks whether an ad's video stream or thumbnail/image URL has an expired Meta CDN token.
 */
export function getAdMediaExpirationStatus(ad: AdMediaRefreshCheckTarget): {
  videoUrl: string | null;
  thumbnailUrl: string | null;
  isVideoExpired: boolean;
  isImageExpired: boolean;
  isExpired: boolean;
  isMissingMedia: boolean;
} {
  const videoUrl = ad.mediaUrls?.find(isGenuineVideoUrl) || null;
  const thumbnailUrl =
    ad.signedThumbnailUrl ||
    ad.thumbnailUrl ||
    ad.mediaUrls?.find((u) => !isGenuineVideoUrl(u)) ||
    null;

  const isVideoExpired = videoUrl ? isFbCdnUrlExpired(videoUrl) : false;
  const isImageExpired = thumbnailUrl ? isFbCdnUrlExpired(thumbnailUrl) : false;
  const isMissingMedia = !videoUrl && !thumbnailUrl;

  return {
    videoUrl,
    thumbnailUrl,
    isVideoExpired,
    isImageExpired,
    isExpired: isVideoExpired || isImageExpired,
    isMissingMedia,
  };
}

/**
 * Normalizes a media URL into a stable deduplication key while preserving
 * identifying query parameters (such as `/api/spy/b2-media?key=...` or `/api/spy/image-proxy?url=...`)
 * and stripping ephemeral CDN signing tokens (`oh`, `oe`, `_nc_gid`, etc.).
 */
export function getCanonicalMediaSignature(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed, "https://local.invalid");
    const pathname = parsed.pathname;
    if (pathname.includes("/api/spy/b2-media")) {
      const b2Key = parsed.searchParams.get("key");
      return b2Key ? `${pathname}?key=${encodeURIComponent(b2Key)}` : trimmed;
    }
    if (pathname.includes("/api/spy/image-proxy")) {
      const proxiedUrl = parsed.searchParams.get("url");
      if (proxiedUrl) {
        return getCanonicalMediaSignature(proxiedUrl) || trimmed;
      }
    }
    return parsed.origin === "https://local.invalid"
      ? pathname
      : `${parsed.origin}${pathname}`;
  } catch {
    return trimmed.split("?")[0].trim() || null;
  }
}

/**
 * Deduplicates an ad list strictly by `id` and `adArchiveId` while keeping distinct
 * ad variations that happen to reuse the same creative thumbnail.
 */
export function deduplicateAdsByIdAndArchiveId<
  T extends {
    id?: string | null;
    adArchiveId?: string | null;
  }
>(adsList: T[]): T[] {
  const seenIds = new Set<string>();
  const seenArchiveIds = new Set<string>();
  const uniqueList: T[] = [];

  for (const ad of adsList) {
    if (!ad || !ad.id) continue;
    if (seenIds.has(ad.id)) continue;

    const archiveId = ad.adArchiveId?.trim();
    if (archiveId && seenArchiveIds.has(archiveId)) continue;

    seenIds.add(ad.id);
    if (archiveId) seenArchiveIds.add(archiveId);
    uniqueList.push(ad);
  }

  return uniqueList;
}

/**
 * Deduplicates an ad list by `id`, `adArchiveId`, and canonical media signature
 * without collapsing distinct `/api/spy/b2-media?key=...` assets.
 */
export function deduplicateAdsByMedia<
  T extends {
    id?: string | null;
    adArchiveId?: string | null;
    mediaType?: string | null;
    signedThumbnailUrl?: string | null;
    thumbnailUrl?: string | null;
    mediaUrls?: string[] | null;
  }
>(adsList: T[]): T[] {
  const seenIds = new Set<string>();
  const seenArchiveIds = new Set<string>();
  const seenMediaSignatures = new Set<string>();
  const uniqueList: T[] = [];

  for (const ad of adsList) {
    if (!ad || !ad.id) continue;
    if (seenIds.has(ad.id)) continue;

    const archiveId = ad.adArchiveId?.trim();
    if (archiveId && seenArchiveIds.has(archiveId)) continue;

    const rawThumb = ad.signedThumbnailUrl || ad.thumbnailUrl || ad.mediaUrls?.[0] || "";
    const baseThumb = getCanonicalMediaSignature(rawThumb);
    const sig = baseThumb && baseThumb.length > 10 ? `${ad.mediaType || "unknown"}:${baseThumb}` : null;
    if (sig && seenMediaSignatures.has(sig)) continue;

    seenIds.add(ad.id);
    if (archiveId) seenArchiveIds.add(archiveId);
    if (sig) seenMediaSignatures.add(sig);
    uniqueList.push(ad);
  }

  return uniqueList;
}

/**
 * Merges refreshed ad fields returned by `/api/spy/ads/[id]/refresh` into an existing
 * feed/modal ad object without dropping enriched fields (winnerScore, product, cluster metrics)
 * and keeps `signedThumbnailUrl` synchronized with the refreshed `thumbnailUrl`.
 */
export function mergeRefreshedAd<
  T extends { thumbnailUrl?: string | null; signedThumbnailUrl?: string | null }
>(prevAd: T, refreshedAd: Partial<T>): T {
  const nextThumbnailUrl =
    refreshedAd.thumbnailUrl !== undefined ? refreshedAd.thumbnailUrl : prevAd.thumbnailUrl;
  return {
    ...prevAd,
    ...refreshedAd,
    signedThumbnailUrl: nextThumbnailUrl ?? prevAd.signedThumbnailUrl ?? null,
  };
}

export interface AdMediaDisplayStateParams {
  isVideoAd: boolean;
  videoUrl: string | null | undefined;
  thumbnailOrImageUrl: string | null | undefined;
  videoError?: boolean;
  imgError?: boolean;
  nowMs?: number;
}

export interface AdMediaDisplayState {
  activeVideo: string | null;
  isVideoExpired: boolean;
  isVideoPlaybackError: boolean;
  isExpiredVideoBanner: boolean;
  isImageExpired: boolean;
  isImageLoadError: boolean;
  isExpiredImageBanner: boolean;
  needsMediaRefresh: boolean;
}

/**
 * Resolves ad creative display state while strictly separating confirmed Meta CDN
 * token expiration (`oe` timestamp in the past) from transient browser playback/load errors.
 */
export function resolveAdMediaDisplayState(
  params: AdMediaDisplayStateParams
): AdMediaDisplayState {
  const {
    isVideoAd,
    videoUrl,
    thumbnailOrImageUrl,
    videoError = false,
    imgError = false,
    nowMs = Date.now(),
  } = params;

  const isVideoExpired = videoUrl ? isFbCdnUrlExpired(videoUrl, 30_000, nowMs) : false;
  // Keep rendering the real Meta CDN video whenever it is not expired;
  // fall back to thumbnail/image strictly when no video exists or oe is genuinely expired.
  const activeVideo = videoUrl && !isVideoExpired ? videoUrl : null;
  const isExpiredVideoBanner = isVideoAd && Boolean(videoUrl) && isVideoExpired;
  const isVideoPlaybackError = isVideoAd && Boolean(videoUrl) && !isVideoExpired && Boolean(videoError);

  const isImageExpired =
    !activeVideo && thumbnailOrImageUrl
      ? isFbCdnUrlExpired(thumbnailOrImageUrl, 30_000, nowMs)
      : false;
  const isExpiredImageBanner = !activeVideo && Boolean(thumbnailOrImageUrl) && isImageExpired;
  const isImageLoadError =
    !activeVideo && Boolean(thumbnailOrImageUrl) && !isImageExpired && Boolean(imgError);

  return {
    activeVideo,
    isVideoExpired,
    isVideoPlaybackError,
    isExpiredVideoBanner,
    isImageExpired,
    isImageLoadError,
    isExpiredImageBanner,
    needsMediaRefresh: isExpiredVideoBanner || isExpiredImageBanner,
  };
}
