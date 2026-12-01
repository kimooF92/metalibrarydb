/**
 * lib/ad-media-utils.ts
 *
 * Pure deterministic utilities for Meta Ad Library DOM status evaluation,
 * creative asset filtering, and safe media consolidation during refresh routines.
 */

import { isPermanentMediaUrl, isGenuineVideoUrl } from "./fb-cdn";

const ZERO_AD_REGEX =
  /no\s+ads?\s+match|no\s+results?\s+found|no\s+active\s+ads|ad\s+isn['’]?t\s+in\s+the\s+ad\s+library|ad\s+is\s+not\s+in\s+the\s+ad\s+library|aucun\s+résultat|sin\s+resultados|keine\s+ergebnisse|there\s+are\s+no\s+ads|0\s+matching\s+ads|0\s+ads\s+match|aucun\s+résultat\s+ne\s+correspond|ningún\s+anuncio\s+coincide|keine\s+anzeigen\s+stimmen|this\s+ad\s+has\s+expired|ad\s+not\s+found|ce\s+contenu\s+n'est\s+pas\s+disponible|ne\s+figure\s+pas\s+dans\s+la\s+bibliothèque|الإعلان\s+غير\s+موجود|\b0\s+results\b|~\s?0\s+results/i;

const RATE_LIMIT_REGEX =
  /confirm it'?s you|security check|enter the code below|unusual activity|prouvez que vous êtes un humain|rate limit exceeded|too many requests|temporarily blocked/i;

const INACTIVE_CARD_REGEX =
  /Inactive|Inactif|Inactivo|Inaktiv|غير نشط/i;

const ACTIVE_CARD_REGEX =
  /Active|Actif|Activo|Aktiv|نشط|Started running|Lancé le|En cours|Diffusé/i;

const AVATAR_OR_ICON_PATTERN =
  /\/t39\.30808-1\/|(?:^|[/_?&-])(?:s|p)(?:16x16|24x24|32x32|40x40|48x48|50x50|60x60|64x64|72x72|80x80|96x96|100x100|120x120|148x148|150x150|160x160|200x200)(?=$|[/_&.-])|\/profile\/|\/avatar\/|emoji|rsrc\.php|static\.xx\.fbcdn/i;

/**
 * Checks whether a text snippet indicates 0 results, expired ad, or not found on Meta Ad Library.
 */
export function isZeroAdResultText(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return ZERO_AD_REGEX.test(text);
}

/**
 * Checks whether page text indicates a Meta CAPTCHA or rate limit block.
 */
export function isRateLimitedText(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return RATE_LIMIT_REGEX.test(text);
}

/**
 * Checks whether card text indicates an inactive / ended ad delivery status.
 */
export function isInactiveCardText(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return INACTIVE_CARD_REGEX.test(text);
}

/**
 * Checks whether card text indicates an actively running ad.
 */
export function isActiveCardText(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return !isInactiveCardText(text) && ACTIVE_CARD_REGEX.test(text);
}

/**
 * Validates whether an image URL represents a genuine ad creative
 * rather than a page profile avatar, Meta UI icon, or static system asset.
 */
export function isAdCreativeImage(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  const clean = url.trim();
  if (!clean.startsWith("http")) return false;
  if (clean.startsWith("data:") || clean.startsWith("blob:")) return false;
  if (AVATAR_OR_ICON_PATTERN.test(clean)) return false;
  return true;
}

export interface ConsolidateMediaParams {
  existingMediaUrls?: string[] | null;
  existingThumbnailUrl?: string | null;
  existingMediaType?: string | null;
  cardImages?: string[] | null;
  videoSrc?: string | null;
  videoPoster?: string | null;
  hasVideoElement?: boolean;
  interceptedVideos?: string[] | null;
  isNotFound?: boolean;
}

export interface ConsolidateMediaResult {
  updatedMediaUrls: string[];
  updatedThumbnailUrl: string | null;
  discoveredVideoUrl: string | null;
  discoveredThumbnailUrl: string | null;
  videoRefreshed: boolean;
  thumbnailRefreshed: boolean;
}

/**
 * Pure consolidation logic for refreshed media assets.
 * Guarantees:
 * 1. If an ad is expired or not found, preserves existing media (never overwrites with false media).
 * 2. Only assigns video streams if the card container explicitly had a video element.
 * 3. Never injects random page-level intercepted images when card creative images are missing.
 * 4. Preserves last-known good media when a refresh yields no new creative elements.
 */
export function consolidateRefreshedMedia(
  params: ConsolidateMediaParams
): ConsolidateMediaResult {
  const {
    existingMediaUrls,
    existingThumbnailUrl,
    existingMediaType,
    cardImages,
    videoSrc,
    videoPoster,
    hasVideoElement,
    interceptedVideos,
    isNotFound,
  } = params;

  const originalMediaUrls = (existingMediaUrls || []).filter((u): u is string => Boolean(u && u.trim()));
  const originalThumbnail = existingThumbnailUrl || null;

  // 1. If ad is not found / expired on Meta, preserve existing assets 100% untouched
  if (isNotFound) {
    return {
      updatedMediaUrls: originalMediaUrls,
      updatedThumbnailUrl: originalThumbnail,
      discoveredVideoUrl: null,
      discoveredThumbnailUrl: null,
      videoRefreshed: false,
      thumbnailRefreshed: false,
    };
  }

  // 2. Discover video source strictly if card container contains a video element
  let discoveredVideoUrl: string | null = null;
  if (videoSrc && videoSrc.startsWith("http") && !videoSrc.startsWith("blob:")) {
    discoveredVideoUrl = videoSrc;
  } else if (hasVideoElement && interceptedVideos && interceptedVideos.length > 0) {
    // Prefer canonical video.xx.fbcdn.net URLs over CDN shard URLs (video-{region}-{n}.xx.fbcdn.net).
    // The Trigger.dev container is geo-located (e.g. Frankfurt fra3), so Meta may redirect later
    // requests to a region-specific shard that has a different signed token and expires quickly.
    // The first intercepted URL is typically the canonical one requested before any shard redirect.
    const canonicalVideo = interceptedVideos.find(
      (u) => /^https:\/\/video\.xx\.fbcdn\.net\//i.test(u)
    );
    const firstVideo = interceptedVideos[0];
    discoveredVideoUrl = canonicalVideo ?? firstVideo;
  }

  // 3. Filter valid creative images
  const validCardImages = (cardImages || []).filter(isAdCreativeImage);

  const existingVideos = originalMediaUrls.filter(isGenuineVideoUrl);
  const existingPermanentVideos = existingVideos.filter(isPermanentMediaUrl);
  const existingPermanentImages = originalMediaUrls.filter(
    (u) => isPermanentMediaUrl(u) && !isGenuineVideoUrl(u)
  );
  const hasExistingPermanentThumb = isPermanentMediaUrl(originalThumbnail);

  // 4. Discover thumbnail (never overwrite an existing permanent B2/Catbox/Supabase thumbnail with ephemeral fbcdn)
  let discoveredThumbnailUrl: string | null = null;
  if (videoPoster && isAdCreativeImage(videoPoster)) {
    discoveredThumbnailUrl = videoPoster;
  } else if (validCardImages.length > 0) {
    discoveredThumbnailUrl = validCardImages[0];
  }

  const finalThumbnailUrl =
    hasExistingPermanentThumb && !isPermanentMediaUrl(discoveredThumbnailUrl)
      ? originalThumbnail
      : discoveredThumbnailUrl || originalThumbnail;

  // 5. Build updated mediaUrls while protecting permanent storage assets & existing videos
  let updatedMediaUrls: string[];
  const isVideoContext =
    existingMediaType === "video" || hasVideoElement || existingVideos.length > 0;

  if (discoveredVideoUrl) {
    const primaryVideoUrl =
      existingPermanentVideos.length > 0 && !isPermanentMediaUrl(discoveredVideoUrl)
        ? existingPermanentVideos[0]
        : discoveredVideoUrl;
    const preservedNonVideos = originalMediaUrls.filter(
      (u) => u !== primaryVideoUrl && !u.includes(".mp4") && !isGenuineVideoUrl(u)
    );
    updatedMediaUrls = [primaryVideoUrl, ...preservedNonVideos];
  } else if (isVideoContext && existingVideos.length > 0) {
    // CRITICAL: Never wipe out existing .mp4 URLs if Meta failed to mount <video> on the single-ad page
    updatedMediaUrls = originalMediaUrls;
  } else if (validCardImages.length > 0) {
    if (
      existingPermanentImages.length > 0 &&
      validCardImages.every((u) => !isPermanentMediaUrl(u))
    ) {
      // Preserve permanent B2/Catbox images over ephemeral fbcdn card images
      updatedMediaUrls = originalMediaUrls;
    } else {
      updatedMediaUrls = validCardImages;
    }
  } else {
    // Preserve existing mediaUrls; NEVER substitute with random page-intercepted images
    updatedMediaUrls = originalMediaUrls;
  }

  const effectiveDiscoveredVideo =
    discoveredVideoUrl && existingPermanentVideos.length > 0 && !isPermanentMediaUrl(discoveredVideoUrl)
      ? existingPermanentVideos[0]
      : discoveredVideoUrl;

  const videoRefreshed = Boolean(
    effectiveDiscoveredVideo && effectiveDiscoveredVideo !== originalMediaUrls[0]
  );
  const thumbnailRefreshed = Boolean(
    finalThumbnailUrl && finalThumbnailUrl !== originalThumbnail
  );

  return {
    updatedMediaUrls,
    updatedThumbnailUrl: finalThumbnailUrl,
    discoveredVideoUrl: effectiveDiscoveredVideo,
    discoveredThumbnailUrl: finalThumbnailUrl === originalThumbnail ? null : finalThumbnailUrl,
    videoRefreshed,
    thumbnailRefreshed,
  };
}

/**
 * Resolves the effective mediaType after a single-ad refresh, upgrading `"unknown"`
 * when a video stream/element or creative images are discovered.
 */
export function resolveRefreshedMediaType(params: {
  existingMediaType?: string | null;
  discoveredVideoUrl?: string | null;
  hasVideoElement?: boolean;
  updatedMediaUrls?: string[];
}): "image" | "video" | "carousel" | "unknown" {
  const { existingMediaType, discoveredVideoUrl, hasVideoElement, updatedMediaUrls = [] } = params;
  if (discoveredVideoUrl || hasVideoElement) {
    return "video";
  }
  if (existingMediaType && existingMediaType !== "unknown") {
    return existingMediaType as "image" | "video" | "carousel";
  }
  if (updatedMediaUrls.length > 1) {
    return "carousel";
  }
  if (updatedMediaUrls.length === 1) {
    return "image";
  }
  return "unknown";
}
