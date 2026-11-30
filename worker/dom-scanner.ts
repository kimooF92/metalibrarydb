import { Page } from "playwright";
import type { ExtractedAdData } from "./scanners/scanner-types";
import { resolveDestinationUrl } from "../lib/utils";

/**
 * Robust date parser function for Meta Ad Library across English, French, Arabic, Spanish, German.
 */
export function extractDateFromCardText(cardText: string): Date | null {
  if (!cardText) return null;

  // 1. Match Month Day, Year (e.g. Mar 11, 2026 or March 11, 2026)
  const monthDayYear = cardText.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i);
  if (monthDayYear) {
    const parsed = new Date(`${monthDayYear[1]} ${monthDayYear[2]}, ${monthDayYear[3]}`);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  // 2. Match Day Month Year (e.g. 4 juil 2026, 11 Mar 2026, 4. Jul. 2026)
  const dayMonthYear = cardText.match(/\b(\d{1,2})\.?\s+(janv|janvier|févr|février|mars|avril|avr|mai|juin|juil|juillet|août|sept|septembre|oct|octobre|nov|novembre|déc|décembre|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{4})/i);
  if (dayMonthYear) {
    let monthStr = dayMonthYear[2].toLowerCase();
    monthStr = monthStr.replace(/janv\.?|janvier/i, "Jan")
                       .replace(/févr\.?|février/i, "Feb")
                       .replace(/mars/i, "Mar")
                       .replace(/avril|avr\.?/i, "Apr")
                       .replace(/mai/i, "May")
                       .replace(/juin/i, "Jun")
                       .replace(/juil\.?|juillet/i, "Jul")
                       .replace(/août/i, "Aug")
                       .replace(/sept\.?|septembre/i, "Sep")
                       .replace(/oct\.?|octobre/i, "Oct")
                       .replace(/nov\.?|novembre/i, "Nov")
                       .replace(/déc\.?|décembre/i, "Dec");
    const parsed = new Date(`${dayMonthYear[1]} ${monthStr} ${dayMonthYear[3]}`);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  // 3. Match Numeric Date (e.g. 2026-07-04 or 04/07/2026)
  const numericDate = cardText.match(/\b(\d{4}[\/\.-]\d{1,2}[\/\.-]\d{1,2}|\d{1,2}[\/\.-]\d{1,2}[\/\.-]\d{4})\b/);
  if (numericDate) {
    const parsed = new Date(numericDate[1]);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  return null;
}

import { isValidPageId } from "../lib/utils";

export interface ExtractedPageIdInfo {
  pageId: string;
  pageName: string | null;
}

/**
 * Deep Page ID Extractor: Scans DOM anchor tags, script tags, and inline HTML to extract Meta Page IDs.
 */
export async function extractPageIdsFromPage(page: Page): Promise<ExtractedPageIdInfo[]> {
  try {
    const pageInfos = await page.evaluate(() => {
      const resultsMap = new Map<string, string | null>();

      // 1. Extract from view_all_page_id and profile anchor tags (Canonical Page IDs)
      const viewAllAnchors = Array.from(
        document.querySelectorAll<HTMLAnchorElement>('a[href*="view_all_page_id="], a[href*="profile.php?id="]')
      );
      for (const a of viewAllAnchors) {
        const href = a.href || "";
        const match = href.match(/view_all_page_id=(\d{5,25})/i) || href.match(/profile\.php\?id=(\d{5,25})/i);
        if (match && match[1] && match[1] !== "0") {
          const pageId = match[1];
          const pageName = a.textContent?.trim() || null;
          if (!resultsMap.has(pageId) || (pageName && !resultsMap.get(pageId))) {
            resultsMap.set(pageId, pageName);
          }
        }
      }

      // 2. Extract from JSON scripts if no anchors found
      if (resultsMap.size === 0) {
        const scripts = Array.from(
          document.querySelectorAll<HTMLScriptElement>('script[type="application/json"], script:not([src])')
        );
        for (const s of scripts) {
          const text = s.textContent || "";
          if (text.includes("page_id") || text.includes("view_all_page_id") || text.includes("pageID")) {
            const matches = text.matchAll(/"(?:page_id|view_all_page_id|pageID)":\s*"?(\d{5,25})"?/g);
            for (const m of matches) {
              if (m[1] && m[1] !== "0" && !resultsMap.has(m[1])) {
                resultsMap.set(m[1], null);
              }
            }
          }
        }
      }

      return Array.from(resultsMap.entries()).map(([pageId, pageName]) => ({ pageId, pageName }));
    });

    return pageInfos.filter((info) => isValidPageId(info.pageId));
  } catch {
    return [];
  }
}

const DOM_AVATAR_OR_ICON_REGEX =
  /\/t39\.30808-1\/|(?:^|[/_?&-])(?:s|p)(?:16x16|24x24|32x32|40x40|48x48|50x50|60x60|64x64|72x72|80x80|96x96|100x100|120x120|148x148|150x150|160x160|200x200)(?=$|[/_&.-])|\/profile\/|\/avatar\/|emoji|rsrc\.php|static\.xx\.fbcdn/i;

/**
 * Checks whether a DOM image/poster URL points to a small profile avatar or UI icon
 * rather than an ad creative asset (preserving full-size `_s600x600`/`_p600x600` images).
 */
export function isDomAvatarOrIconUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== "string") return true;
  return DOM_AVATAR_OR_ICON_REGEX.test(url);
}

/**
 * Deep DOM Scanner: Extracts visible ad cards directly from rendered page DOM elements
 * across all languages (English, French, Arabic, Spanish, German).
 */
export async function extractAdsFromDOM(page: Page, defaultPageId: string): Promise<ExtractedAdData[]> {
  try {
    const rawAdsAndLogs = await page.evaluate((fallbackPageId) => {
      const logs: string[] = [];
      const results: any[] = [];
      const seenArchiveIds = new Set<string>();
      const avatarUrlRegex =
        /\/t39\.30808-1\/|(?:^|[/_?&-])(?:s|p)(?:16x16|24x24|32x32|40x40|48x48|50x50|60x60|64x64|72x72|80x80|96x96|100x100|120x120|148x148|150x150|160x160|200x200)(?=$|[/_&.-])|\/profile\/|\/avatar\/|emoji|rsrc\.php|static\.xx\.fbcdn/i;

      // Bottom-Up DOM Isolation:
      // First find all candidate elements containing 14-16 digit Meta Library IDs
      const allDivs = Array.from(document.querySelectorAll("div"));
      const candidateDivs: Array<{ adArchiveId: string; div: HTMLDivElement }> = [];

      for (const div of allDivs) {
        const text = div.textContent || "";
        // Require explicit Library ID prefix label
        const idMatch = text.match(/(?:Library ID|ID dans la bibliothèque|Identifiant|Identificador|معرّف المكتبة|ID)\s*[:\s]\s*(\d{14,16})/i);

        if (idMatch && idMatch[1] && idMatch[1] !== fallbackPageId) {
          candidateDivs.push({ adArchiveId: idMatch[1], div: div as HTMLDivElement });
        }
      }

      // Group by unique adArchiveId
      const idToDivsMap = new Map<string, HTMLDivElement[]>();
      for (const { adArchiveId, div } of candidateDivs) {
        if (!idToDivsMap.has(adArchiveId)) {
          idToDivsMap.set(adArchiveId, []);
        }
        idToDivsMap.get(adArchiveId)!.push(div);
      }

      for (const [adArchiveId, divs] of idToDivsMap.entries()) {
        if (seenArchiveIds.has(adArchiveId)) continue;

        // Sort divs by textContent length ASC to find the smallest containing div
        divs.sort(function(a, b) { return (a.textContent || "").length - (b.textContent || "").length; });

        // Find the smallest div that actually contains card media or links or CTA
        let targetCard: HTMLDivElement | null = null;
        for (const candidate of divs) {
          const cText = candidate.textContent || "";
          if (cText.length > 12000) continue; // safety cap for giant body wrappers

          const hasMediaOrLinks =
            candidate.querySelector('img[src*="fbcdn"], img[src*="scontent"], video, a[href*="l.facebook.com"], a[href*="http"]') !== null;

          const hasCardLabels =
            cText.includes("Sponsored") ||
            cText.includes("Sponsorisé") ||
            cText.includes("إعلان ممول") ||
            cText.includes("See ad details") ||
            cText.includes("Voir les détails") ||
            cText.includes("عرض تفاصيل الإعلان");

          if (hasMediaOrLinks || hasCardLabels) {
            targetCard = candidate;
            break;
          }
        }

        if (!targetCard) {
          // Fallback: pick smallest div with length >= 100
          targetCard = divs.find(function(d) { return (d.textContent || "").length >= 100; }) || divs[0] || null;
        }

        if (!targetCard) continue;

        try {
          const cardText = targetCard.textContent || "";
          seenArchiveIds.add(adArchiveId);

          // 1. Page Name
          const pageNameEl = targetCard.querySelector('a[href*="facebook.com/"] span, a[href*="facebook.com/"]');
          const pageName = pageNameEl ? pageNameEl.textContent?.trim() || null : null;

          // 2. Caption / Body copy
          const bodyEl =
            targetCard.querySelector('div[style*="white-space: pre-wrap"]') ||
            targetCard.querySelector('div[class*="_4ik4 _4ik5"]') ||
            targetCard.querySelector('div[class*="x2b8fe0"]');
          const caption = bodyEl ? bodyEl.textContent?.trim() || null : null;

          // 3. Media (Images / Video / Carousel)
          const extractedMediaUrls: string[] = [];
          let extractedThumbnail: string | null = null;
          let hasVideo = false;

          // Check video tags (still mark hasVideo if <video> is mounted even when binary media is aborted or uses blob:)
          const videoEls = Array.from(targetCard.querySelectorAll<HTMLVideoElement>("video"));
          for (const v of videoEls) {
            hasVideo = true;
            if (v.src && !v.src.startsWith("blob:") && !extractedMediaUrls.includes(v.src)) {
              extractedMediaUrls.push(v.src);
            }
            const poster = v.poster || v.getAttribute("poster");
            if (poster && !extractedThumbnail && !avatarUrlRegex.test(poster)) {
              extractedThumbnail = poster;
            }
          }

          // Check image tags
          const imgEls = Array.from(targetCard.querySelectorAll<HTMLImageElement>("img"));
          for (const img of imgEls) {
            const src =
              img.currentSrc ||
              img.src ||
              img.getAttribute("src") ||
              img.getAttribute("data-src") ||
              img.getAttribute("data-original-src") ||
              "";
            if (!src || src.includes("data:image")) continue;
            if (!src.includes("scontent") && !src.includes("fbcdn") && !src.includes("cdninstagram") && !src.includes("fbsbx")) continue;

            if (avatarUrlRegex.test(src)) continue;

            const alt = (img.alt || "").toLowerCase();
            if (alt.includes("profile") || alt.includes("logo") || alt.includes("avatar")) continue;

            // Only skip small profile avatar links pointing to a Facebook Page profile, never l.facebook.com ad destination links
            const fbLink = img.closest<HTMLAnchorElement>('a[href*="facebook.com/"]');
            const fbHref = fbLink?.getAttribute("href") || "";
            const isPageProfileLink =
              Boolean(fbLink) &&
              !fbHref.includes("l.facebook.com") &&
              !fbHref.includes("ads/library") &&
              !img.closest('div[class*="creative"]');
            if (isPageProfileLink) continue;

            if (!extractedMediaUrls.includes(src)) {
              extractedMediaUrls.push(src);
            }
            if (!extractedThumbnail) {
              extractedThumbnail = src;
            }
          }

          // Check background image divs (common for carousel cards)
          const bgEls = Array.from(targetCard.querySelectorAll<HTMLElement>('div[style*="background-image"], span[style*="background-image"]'));
          for (const el of bgEls) {
            const style = el.getAttribute("style") || "";
            const bgMatch = style.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
            if (bgMatch && bgMatch[1]) {
              const bgUrl = bgMatch[1];
              if ((bgUrl.includes("scontent") || bgUrl.includes("fbcdn")) && !avatarUrlRegex.test(bgUrl)) {
                if (!extractedMediaUrls.includes(bgUrl)) {
                  extractedMediaUrls.push(bgUrl);
                }
                if (!extractedThumbnail) {
                  extractedThumbnail = bgUrl;
                }
              }
            }
          }

          let mediaType: "image" | "video" | "carousel" | "unknown" = "unknown";
          if (hasVideo) {
            mediaType = "video";
          } else if (extractedMediaUrls.length > 1) {
            mediaType = "carousel";
          } else if (extractedMediaUrls.length === 1) {
            mediaType = "image";
          }

          const mediaUrls = extractedMediaUrls;
          const thumbnailUrl = extractedThumbnail || (mediaUrls.length > 0 ? mediaUrls[0] : null);

          // 4. CTA link & text
          const linkEl = targetCard.querySelector<HTMLAnchorElement>('a[href*="l.facebook.com"], a[data-lynx-mode], a[target="_blank"]:not([href*="facebook.com"])');
          const linkUrl = linkEl ? linkEl.href : null;

          const ctaEl = targetCard.querySelector('div[class*="x1h4wwuj"], span[class*="x1h4wwuj"]');
          const ctaText = linkEl ? linkEl.textContent?.trim() || null : ctaEl ? ctaEl.textContent?.trim() || null : null;

          // 5. Duplication / Collation Count (multilingual)
          const dupMatch = cardText.match(/(\d+)\s+(?:ads?|إعلانات|publicités|anuncios)\s+(?:use this creative|تستخدم هذا الإعلان|utilisent cette|usan este)/i);
          const duplicationCount = dupMatch ? parseInt(dupMatch[1], 10) : 1;

          results.push({
            adArchiveId,
            pageId: fallbackPageId,
            pageName,
            rawText: cardText,
            caption,
            title: null,
            ctaText,
            linkUrl,
            mediaType,
            mediaUrls,
            thumbnailUrl,
            duplicationCount,
            isActive: !cardText.includes("Inactive") && !cardText.includes("غير نشط") && !cardText.includes("Inactif") && !cardText.includes("Inactivo"),
          });
        } catch (err: any) {
          logs.push(`Error on card ${adArchiveId}: ${err.message}`);
        }
      }

      return { results, logs };
    }, defaultPageId);

    const rawAds = rawAdsAndLogs.results;

    return rawAds.map((item: any) => {
      const startedRunningOn = extractDateFromCardText(item.rawText);

      return {
        adArchiveId: item.adArchiveId,
        pageId: item.pageId,
        pageName: item.pageName,
        startedRunningOn,
        caption: item.caption,
        title: item.title,
        ctaText: item.ctaText,
        linkUrl: resolveDestinationUrl(item.linkUrl),
        mediaType: item.mediaType,
        mediaUrls: item.mediaUrls,
        thumbnailUrl: item.thumbnailUrl,
        duplicationCount: item.duplicationCount,
        collationId: null,
        isActive: item.isActive,
      };
    });
  } catch {
    return [];
  }
}
