import { sql } from "drizzle-orm";
import { ads } from "@/db/schema";
import { isPermanentMediaUrl } from "@/lib/fb-cdn";
import { selectBestProductCandidateUrl } from "@/lib/discovery-product-selector";

/**
 * Strict PostgreSQL POSIX regex identifying genuine permanent media storage URLs.
 * Avoids broad substring matches like '%b2%' that false-positive on Meta fbcdn tokens.
 */
export const PERMANENT_MEDIA_URL_SQL_REGEX =
  "(/api/spy/b2-media|backblazeb2\\.com|files\\.catbox\\.moe|res\\.cloudinary\\.com|\\.supabase\\.co/storage/|\\.s3[.-][a-z0-9-]*\\.?amazonaws\\.com)";

export const VIDEO_MEDIA_URL_SQL_REGEX =
  "(\\.mp4|/videos/|video\\.|fbcdn\\.net/o1/v/|b2/videos/)";

export const SOCIAL_OR_NON_PRODUCT_URL_SQL_REGEX =
  "(facebook\\.com|fb\\.me|wa\\.me|whatsapp\\.com|m\\.me|instagram\\.com)";

const ECOMMERCE_CTA_REGEX =
  /shop|order|buy|get[_\s]?offer|learn[_\s]?more|sign[_\s]?up|commander|acheter|voir|en savoir|découvrir|اشتر|اطلب|تسوق|اكتشف/i;

export function isStrictPermanentMediaUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  if (url.includes("/api/spy/b2-media")) return true;
  return isPermanentMediaUrl(url);
}

export function isVideoLikeUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return false;
  return /(\.mp4|\/videos\/|video\.|fbcdn\.net\/o1\/v\/|b2\/videos\/)/i.test(url);
}

export function isSocialOrNonProductUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  return /(facebook\.com|fb\.me|wa\.me|whatsapp\.com|m\.me|instagram\.com)/i.test(trimmed);
}

/**
 * Pure deterministic media URL merge mirroring the PostgreSQL conflict-update logic.
 * Preserves genuine permanent storage assets while replacing expired Meta CDN URLs
 * (including .mp4 video URLs inside mixed arrays).
 */
export function mergeMediaUrlsForUpsert(
  existingUrls: string[] | null | undefined,
  incomingUrls: string[] | null | undefined
): string[] {
  const existing = (existingUrls || []).filter((u): u is string => Boolean(u && u.trim()));
  const incoming = (incomingUrls || []).filter((u): u is string => Boolean(u && u.trim()));

  if (incoming.length === 0) {
    return existing;
  }

  // Only non-video assets (thumbnails / image creatives / carousel slides) use permanent B2 storage.
  // Live video streams (.mp4) stay on Meta CDN and refresh on every scan.
  const permanentImages = existing.filter((u) => isStrictPermanentMediaUrl(u) && !isVideoLikeUrl(u));
  const incomingVideos = incoming.filter(isVideoLikeUrl);
  const hasEphemeralImage = existing.some((u) => !isStrictPermanentMediaUrl(u) && !isVideoLikeUrl(u));

  if (permanentImages.length === 0 && incomingVideos.length === 0) {
    return incoming;
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url);
      merged.push(url);
    }
  };

  permanentImages.forEach(pushUnique);

  if (incomingVideos.length > 0) {
    incomingVideos.forEach(pushUnique);
  } else {
    existing.filter(isVideoLikeUrl).forEach(pushUnique);
  }

  for (const url of incoming) {
    if (isVideoLikeUrl(url)) continue;
    if (isStrictPermanentMediaUrl(url) || hasEphemeralImage || permanentImages.length === 0) {
      pushUnique(url);
    }
  }

  return merged;
}

/**
 * Determines whether an unlinked ad landing URL should trigger product creation/scraping.
 */
export function isProductAutoScrapeCandidate(
  linkUrl: string | null | undefined,
  ctaText?: string | null
): boolean {
  if (!linkUrl || isSocialOrNonProductUrl(linkUrl)) return false;
  if (ctaText && ECOMMERCE_CTA_REGEX.test(ctaText)) {
    return true;
  }
  const selection = selectBestProductCandidateUrl([linkUrl]);
  return selection?.source === "product_page";
}

/**
 * Builds the canonical `onConflictDoUpdate` `set` object for the `ads` table
 * shared across Apify cloud ingestion and local Playwright batch ingestion.
 */
export function buildAdConflictUpdateSet(observedAt: Date) {
  const now = new Date();
  const permanentRegex = PERMANENT_MEDIA_URL_SQL_REGEX;
  const videoRegex = VIDEO_MEDIA_URL_SQL_REGEX;
  const socialRegex = SOCIAL_OR_NON_PRODUCT_URL_SQL_REGEX;

  return {
    pageId: sql`CASE
      WHEN (${ads.pageId} IS NULL OR ${ads.pageId} = '' OR ${ads.pageId} = '0')
        AND EXCLUDED.page_id IS NOT NULL
        AND EXCLUDED.page_id != ''
        AND EXCLUDED.page_id != '0'
      THEN EXCLUDED.page_id
      ELSE ${ads.pageId}
    END`,
    pageName: sql`COALESCE(NULLIF(EXCLUDED.page_name, ''), ${ads.pageName})`,
    startedRunningOn: sql`COALESCE(${ads.startedRunningOn}, EXCLUDED.started_running_on)`,
    caption: sql`COALESCE(EXCLUDED.caption, ${ads.caption})`,
    title: sql`COALESCE(EXCLUDED.title, ${ads.title})`,
    ctaText: sql`COALESCE(EXCLUDED.cta_text, ${ads.ctaText})`,
    linkUrl: sql`CASE
      WHEN EXCLUDED.link_url IS NOT NULL
        AND EXCLUDED.link_url != ''
        AND EXCLUDED.link_url !~* ${socialRegex}
      THEN EXCLUDED.link_url
      ELSE COALESCE(${ads.linkUrl}, EXCLUDED.link_url)
    END`,
    productId: sql`COALESCE(${ads.productId}, EXCLUDED.product_id)`,
    mediaType: sql`CASE
      WHEN EXCLUDED.media_type IS NOT NULL AND EXCLUDED.media_type != 'unknown' THEN EXCLUDED.media_type
      ELSE COALESCE(${ads.mediaType}, EXCLUDED.media_type)
    END`,
    mediaUrls: sql`CASE
      WHEN COALESCE(array_length(EXCLUDED.media_urls, 1), 0) = 0 THEN ${ads.mediaUrls}
      WHEN EXISTS (
        SELECT 1 FROM unnest(EXCLUDED.media_urls) AS ev WHERE ev ~* ${videoRegex}
      ) THEN ARRAY(
        SELECT x FROM (
          SELECT x, MIN(ord) AS min_ord, MIN(sub_ord) AS min_sub_ord FROM (
            SELECT e AS x, 1 AS ord, row_number() OVER () AS sub_ord
            FROM unnest(EXCLUDED.media_urls) AS e
            WHERE e ~* ${videoRegex}
            UNION ALL
            SELECT u AS x, 2 AS ord, row_number() OVER () AS sub_ord
            FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS u
            WHERE u ~* ${permanentRegex} AND u !~* ${videoRegex}
            UNION ALL
            SELECT e AS x, 3 AS ord, row_number() OVER () AS sub_ord
            FROM unnest(EXCLUDED.media_urls) AS e
            WHERE e !~* ${videoRegex}
              AND (
                e ~* ${permanentRegex}
                OR NOT EXISTS (
                  SELECT 1 FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS pi
                  WHERE pi ~* ${permanentRegex} AND pi !~* ${videoRegex}
                )
              )
          ) raw_merged
          GROUP BY x
        ) deduped
        ORDER BY min_ord, min_sub_ord
      )
      WHEN NOT EXISTS (
        SELECT 1 FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS u
        WHERE u ~* ${permanentRegex} AND u !~* ${videoRegex}
      ) THEN EXCLUDED.media_urls
      ELSE ARRAY(
        SELECT x FROM (
          SELECT u AS x, 1 AS ord, row_number() OVER () AS sub_ord
          FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS u
          WHERE u ~* ${permanentRegex} AND u !~* ${videoRegex}
          UNION ALL
          SELECT e AS x, 2 AS ord, row_number() OVER () AS sub_ord
          FROM unnest(EXCLUDED.media_urls) AS e
          WHERE e !~* ${videoRegex}
            AND NOT (e = ANY(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])))
            AND (
              e ~* ${permanentRegex}
              OR EXISTS (
                SELECT 1 FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS ei
                WHERE ei !~* ${permanentRegex} AND ei !~* ${videoRegex}
              )
              OR NOT EXISTS (
                SELECT 1 FROM unnest(COALESCE(${ads.mediaUrls}, ARRAY[]::text[])) AS pi
                WHERE pi ~* ${permanentRegex} AND pi !~* ${videoRegex}
              )
            )
        ) merged
        ORDER BY ord, sub_ord
      )
    END`,
    thumbnailUrl: sql`CASE
      WHEN ${ads.thumbnailUrl} ~* ${permanentRegex} THEN ${ads.thumbnailUrl}
      ELSE COALESCE(NULLIF(EXCLUDED.thumbnail_url, ''), ${ads.thumbnailUrl})
    END`,
    lastSeenAt: observedAt,
    updatedAt: now,
    isArchived: false,
    archivedAt: null,
  };
}
