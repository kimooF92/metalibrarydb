import type { Page, Response } from "playwright";

export interface SingleAdExtractionOptions {
  timeoutMs?: number;
  requireExplicitStatus?: boolean;
}

export interface SingleAdDomEvaluation {
  isRateLimited: boolean;
  isNotFound: boolean;
  isActive: boolean;
  isInactive: boolean;
  cardImages: string[];
  videoPoster: string | null;
  videoSrc: string | null;
  hasVideoElement: boolean;
}

export interface SingleAdExtractionResult extends SingleAdDomEvaluation {
  adArchiveId: string;
  adArchiveUrl: string;
  interceptedVideos: string[];
  interceptedImages: string[];
}

/**
 * Canonical single-ad Meta Ad Library extractor shared across Trigger.dev tasks
 * and GitHub Actions workers.
 *
 * Navigates to `ads/library/?active_status=all&ad_type=all&country=ALL&id=<adArchiveId>`,
 * scopes DOM selection to the `[role="dialog"]` or ad card strictly matching `adArchiveId`
 * (avoiding unrelated login/footer dialogs or background brand grid cards), triggers
 * playback if the video element uses a `blob:`/empty source, and returns status + media.
 */
export async function extractSingleAdFromPage(
  page: Page,
  adArchiveId: string,
  options: SingleAdExtractionOptions = {}
): Promise<SingleAdExtractionResult> {
  const adArchiveUrl = `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&id=${adArchiveId}`;
  const timeoutMs =
    options.timeoutMs ?? parseInt(process.env.PAGE_TIMEOUT || "45000", 10);

  const interceptedVideos: string[] = [];
  const interceptedImages: string[] = [];

  const onResponse = (response: Response) => {
    try {
      const resUrl = response.url();
      const contentType = response.headers()["content-type"] || "";

      if (resUrl.includes("fbcdn.net") || resUrl.includes("facebook.com")) {
        if (resUrl.includes(".mp4") || contentType.includes("video/mp4")) {
          if (!interceptedVideos.includes(resUrl)) {
            interceptedVideos.push(resUrl);
          }
        } else if (
          (resUrl.includes(".jpg") ||
            resUrl.includes(".png") ||
            contentType.includes("image/")) &&
          !resUrl.includes("rsrc.php")
        ) {
          if (!interceptedImages.includes(resUrl)) {
            interceptedImages.push(resUrl);
          }
        }
      }
    } catch {
      // Ignore transient response inspection errors
    }
  };

  page.on("response", onResponse);

  try {
    const response = await page.goto(adArchiveUrl, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });

    const blocked = response?.status() === 403 || response?.status() === 429;
    if (response && !response.ok() && !blocked) {
      throw new Error(`Meta Ad Library returned HTTP ${response.status()}.`);
    }

    if (blocked) {
      return {
        adArchiveId, adArchiveUrl, interceptedVideos, interceptedImages,
        isRateLimited: true, isNotFound: false, isActive: false, isInactive: false,
        cardImages: [], videoPoster: null, videoSrc: null, hasVideoElement: false,
      };
    }

    // Wait for Meta hydration / modal dialog rendering
    try {
      await page.waitForFunction(
        (targetId) => {
          const text = document.body ? document.body.innerText || "" : "";
          return (
            text.includes(targetId) ||
            text.includes("Lien vers la publicité") ||
            text.includes("Cette publicité provient") ||
            text.includes("This ad has multiple versions") ||
            text.includes("This ad is from a URL") ||
            text.includes("Link to ad") ||
            text.includes("Library ID") ||
            text.includes("ID dans la bibliothèque") ||
            text.includes("0 results") ||
            text.includes("aucun résultat") ||
            text.includes("No ads match") ||
            text.includes("No results found") ||
            text.includes("security check") ||
            text.includes("confirm it's you")
          );
        },
        adArchiveId,
        { timeout: 15000 }
      );
    } catch {
      await page.waitForTimeout(5000);
    }

    // Buffer for video element and creative assets to mount inside the DOM
    await page.waitForTimeout(2000);

    // If the target ad's video element has a blob:/empty src, trigger playback inside its
    // own dialog/card so Meta CDN emits the .mp4 stream.
    const needsPlaybackTrigger = await page
      .evaluate((targetId) => {
        const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'));
        const targetDialog =
          dialogs.find((d) => (d.innerText || "").includes(targetId)) ||
          dialogs.find((d) => {
            const t = d.innerText || "";
            return (
              (t.includes("Link to ad") ||
                t.includes("Lien vers la publicité") ||
                t.includes("This ad is from a URL") ||
                t.includes("Cette publicité provient")) &&
              (t.includes("Library ID") || t.includes("ID dans la bibliothèque"))
            );
          }) ||
          null;

        let scope: HTMLElement | null = targetDialog;
        if (!scope) {
          const matchingDivs = Array.from(document.querySelectorAll<HTMLElement>("div"))
            .filter((d) => (d.innerText || "").includes(targetId) && (d.innerText || "").length <= 12000)
            .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
          scope = matchingDivs.find((d) => d.querySelector("video") !== null) || null;
        }

        if (!scope) return false;
        const vid = scope.querySelector("video") as HTMLVideoElement | null;
        if (!vid) return false;

        const sourceEl = vid.querySelector("source[src]") as HTMLSourceElement | null;
        const candidate = vid.currentSrc || vid.src || sourceEl?.src || "";
        if (candidate.startsWith("http") && !candidate.startsWith("blob:")) {
          return false;
        }

        const playBtn =
          (vid.closest('div[role="button"]') as HTMLElement | null) ||
          (vid.parentElement?.querySelector('[role="button"], button, svg') as HTMLElement | null) ||
          vid;
        playBtn.click();
        try {
          vid.play().catch(() => {});
        } catch {}
        return true;
      }, adArchiveId)
      .catch(() => false);

    if (needsPlaybackTrigger) {
      await page.waitForTimeout(2500);
    }

    const evaluation: SingleAdDomEvaluation = await page.evaluate(({ targetId, requireExplicitStatus }) => {
      const bodyText = document.body
        ? document.body.innerText || document.body.textContent || ""
        : "";

      // 1. Check Rate Limit / CAPTCHA
      if (
        /confirm it'?s you|security check|enter the code below|unusual activity|prouvez que vous êtes un humain|rate limit exceeded|too many requests|temporarily blocked/i.test(
          bodyText
        )
      ) {
        return {
          isRateLimited: true,
          isNotFound: false,
          isActive: false,
          isInactive: false,
          cardImages: [],
          videoPoster: null,
          videoSrc: null,
          hasVideoElement: false,
        };
      }

      const zeroAdRegex =
        /no\s+ads?\s+match|no\s+results?\s+found|no\s+active\s+ads|ad\s+isn['’]?t\s+in\s+the\s+ad\s+library|ad\s+is\s+not\s+in\s+the\s+ad\s+library|aucun\s+résultat|sin\s+resultados|keine\s+ergebnisse|there\s+are\s+no\s+ads|0\s+matching\s+ads|0\s+ads\s+match|aucun\s+résultat\s+ne\s+correspond|ningún\s+anuncio\s+coincide|keine\s+anzeigen\s+stimmen|this\s+ad\s+has\s+expired|ad\s+not\s+found|ce\s+contenu\s+n'est\s+pas\s+disponible|ne\s+figure\s+pas\s+dans\s+la\s+bibliothèque|الإعلان\s+غير\s+موجود|\b0\s+results\b|~\s?0\s+results/i;

      let targetCard: HTMLElement | null = null;
      const activeLabel = /^(?:active|actif|activo|aktiv|\u0646\u0634\u0637)$/im;
      const inactiveLabel = /^(?:inactive|inactif|inactivo|inaktiv|\u063a\u064a\u0631 \u0646\u0634\u0637|ended|(?:this ad )?stopped running(?: on .+)?|not running|this ad is (?:inactive|not running|no longer running)\.?)[ \t]*$/im;
      if (requireExplicitStatus) {
        const libraryId = /(?:Library ID|ID dans la biblioth\u00e8que|Bibliotheks-ID|ID de la biblioteca|ID da biblioteca|\u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u0645\u0643\u062a\u0628\u0629)\s*[:\uFF1A]?\s*(\d+)/gi;
        const adIdentity = {
          idsIn(element: HTMLElement) {
            return new Set(Array.from(element.innerText.matchAll(libraryId), (match) => match[1]));
          },
          matches(element: HTMLElement) {
            const ids = adIdentity.idsIn(element);
            return ids.size === 1 && ids.has(targetId);
          },
        };
        const adDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).filter(
          (dialog) => dialog.getClientRects().length > 0 &&
            (adIdentity.idsIn(dialog).size > 0 || /Link to ad|This ad is from a URL|Lien vers la publicit\u00e9|Cette publicit\u00e9 provient/i.test(dialog.innerText))
        );
        const exactDialogs = adDialogs.filter(adIdentity.matches);
        const innermostDialogs = exactDialogs.filter((dialog) =>
          !exactDialogs.some((other) => other !== dialog && dialog.contains(other))
        );
        targetCard = innermostDialogs.length === 1 ? innermostDialogs[0] : null;

        if (!targetCard && !adDialogs.length) {
          // Some direct links render inline. Stop before any container with mixed ad IDs.
          const labels = Array.from(document.querySelectorAll<HTMLElement>("div, span, p, strong"))
            .filter((element) =>
              element.getClientRects().length > 0 && adIdentity.matches(element) &&
              !Array.from(element.children).some((child) => child instanceof HTMLElement && adIdentity.matches(child))
            );
          for (const label of labels) {
            for (let parent = label.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
              if (!adIdentity.matches(parent)) break;
              if (
                parent.querySelector('img[src*="fbcdn"], img[src*="cdninstagram"], video, [style*="background-image"]') ||
                inactiveLabel.test(parent.innerText)
              ) {
                targetCard = parent;
                break;
              }
            }
            if (targetCard) break;
          }
        }
        if (!targetCard && (adDialogs.length || libraryId.test(bodyText) || !zeroAdRegex.test(bodyText))) {
          throw new Error("Could not verify Meta Library ID " + targetId + ".");
        }
      } else {
        const allDivs = Array.from(document.querySelectorAll("div"));

        // 2. PRIORITY 1: Find the [role="dialog"] matching targetId (Meta may render a
        // separate "Log in / Ad Library" dialog first in DOM order)
        const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'));
        targetCard =
          dialogs.find((d) => (d.innerText || "").includes(targetId)) ||
          dialogs.find((d) => {
            const t = d.innerText || "";
            return (
              (t.includes("Link to ad") ||
                t.includes("Lien vers la publicité") ||
                t.includes("This ad is from a URL") ||
                t.includes("Cette publicité provient")) &&
              (t.includes("Library ID") || t.includes("ID dans la bibliothèque"))
            );
          }) ||
          null;

        // 3. PRIORITY 2: Modal container div strictly containing targetId
        if (!targetCard) {
          const modalContainers = allDivs.filter((d) => {
            const text = d.innerText || "";
            const hasModalMarker =
              text.includes("Lien vers la publicité") ||
              text.includes("Cette publicité provient") ||
              text.includes("This ad is from a URL") ||
              text.includes("Link to ad");
            return hasModalMarker && text.includes(targetId);
          });

          if (modalContainers.length > 0) {
            modalContainers.sort(
              (a, b) => (a.innerText || "").length - (b.innerText || "").length
            );
            targetCard =
              modalContainers.find(
                (d) =>
                  (d.innerText || "").length >= 80 &&
                  d.querySelector('img[src*="fbcdn"], img[src*="scontent"], video') !== null
              ) ||
              modalContainers.find((d) => (d.innerText || "").length >= 80) ||
              modalContainers[0];
          }
        }

        // 4. If no modal/dialog matched and Meta shows a zero-result / expired page banner,
        // treat as not found before running generic card-div matching (prevents matching
        // "No results found for <targetId>" text wrappers).
        if (!targetCard && zeroAdRegex.test(bodyText)) {
          return {
            isRateLimited: false,
            isNotFound: true,
            isActive: false,
            isInactive: true,
            cardImages: [],
            videoPoster: null,
            videoSrc: null,
            hasVideoElement: false,
          };
        }

        // 5. PRIORITY 3: Ad card container strictly containing targetId in visible text
        if (!targetCard) {
          const idRegex = new RegExp(
            `(?:Library ID|ID dans la bibliothèque|Identifiant|Identificador|معرّف المكتبة|ID)\\s*[:\\s]\\s*${targetId}\\b`,
            "i"
          );

          const candidateDivs = allDivs.filter((div) => {
            const visibleText = div.innerText || "";
            return idRegex.test(visibleText) || visibleText.includes(targetId);
          });

          if (candidateDivs.length > 0) {
            candidateDivs.sort(
              (a, b) => (a.innerText || "").length - (b.innerText || "").length
            );

            for (const candidate of candidateDivs) {
              const cText = candidate.innerText || "";
              if (cText.length > 12000) continue;
              const hasCardLabels =
                /Sponsored|Sponsorisé|Started running|Lancé le|Active|Inactive|Inactif|Actif|نشط|غير نشط|See ad details|Voir les détails/i.test(
                  cText
                );
              const hasMedia =
                candidate.querySelector('img[src*="fbcdn"], img[src*="scontent"], video') !==
                null;
              if (hasCardLabels || hasMedia) {
                targetCard = candidate as HTMLDivElement;
                break;
              }
            }

            if (!targetCard) {
              targetCard = (candidateDivs.find((d) => (d.innerText || "").length >= 80) ||
                candidateDivs[0]) as HTMLDivElement;
            }
          }
        }
      }

      // 6. Not Found / Expired check if no target card/dialog matched targetId
      if (!targetCard) {
        return {
          isRateLimited: false,
          isNotFound: true,
          isActive: false,
          isInactive: true,
          cardImages: [],
          videoPoster: null,
          videoSrc: null,
          hasVideoElement: false,
        };
      }

      const cardText = targetCard.innerText || targetCard.textContent || "";

      if (
        /this\s+ad\s+has\s+expired|ad\s+not\s+found|ad\s+isn['’]?t\s+in\s+the\s+ad\s+library|ad\s+is\s+not\s+in\s+the\s+ad\s+library|ce\s+contenu\s+n'est\s+pas\s+disponible|ne\s+figure\s+pas\s+dans\s+la\s+bibliothèque|الإعلان\s+غير\s+موجود/i.test(
          cardText
        )
      ) {
        return {
          isRateLimited: false,
          isNotFound: true,
          isActive: false,
          isInactive: true,
          cardImages: [],
          videoPoster: null,
          videoSrc: null,
          hasVideoElement: false,
        };
      }

      const isInactive = requireExplicitStatus
        ? inactiveLabel.test(cardText)
        : /Inactive|Inactif|Inactivo|Inaktiv|غير نشط/i.test(cardText);
      const isActive =
        !isInactive &&
        (requireExplicitStatus
          ? activeLabel.test(cardText)
          : /Active|Actif|Activo|Aktiv|نشط|Started running|Lancé le|En cours|Diffusé/i.test(cardText));

      // 6. Extract creative images strictly from targetCard
      const allImgs = Array.from(
        targetCard.querySelectorAll(
          'img[src*="fbcdn.net"], img[src*="scontent"], img[src*="cdninstagram"]'
        )
      ) as HTMLImageElement[];
      const cardImages: string[] = [];
      const smallAvatarRegex =
        /\/t39\.30808-1\/|(?:^|[/_?&-])(?:s|p)(?:16x16|24x24|32x32|40x40|48x48|50x50|60x60|64x64|72x72|80x80|96x96|100x100|120x120|148x148|150x150|160x160|200x200)(?=$|[/_&.-])|\/profile\/|\/avatar\/|emoji|rsrc\.php|static\.xx\.fbcdn/i;

      for (const img of allImgs) {
        const src = img.currentSrc || img.src || img.getAttribute("src") || "";
        if (!src || src.includes("rsrc.php") || src.startsWith("data:")) continue;
        if (smallAvatarRegex.test(src)) continue;
        const fbLink = img.closest('a[href*="facebook.com/"]');
        const fbHref = fbLink?.getAttribute("href") || "";
        const isHeaderImg =
          Boolean(fbLink) &&
          !fbHref.includes("l.facebook.com") &&
          !fbHref.includes("ads/library") &&
          !img.closest('div[class*="creative"]');
        if (isHeaderImg) continue;
        if (!cardImages.includes(src)) {
          cardImages.push(src);
        }
      }

      const bgEls = Array.from(
        targetCard.querySelectorAll<HTMLElement>(
          'div[style*="background-image"], span[style*="background-image"]'
        )
      );
      for (const el of bgEls) {
        const style = el.getAttribute("style") || "";
        const bgMatch = style.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
        if (bgMatch && bgMatch[1]) {
          const bgUrl = bgMatch[1];
          if (
            (bgUrl.includes("scontent") ||
              bgUrl.includes("fbcdn") ||
              bgUrl.includes("cdninstagram")) &&
            !smallAvatarRegex.test(bgUrl)
          ) {
            if (!cardImages.includes(bgUrl)) {
              cardImages.push(bgUrl);
            }
          }
        }
      }

      // 7. Extract video element info strictly from targetCard
      const videoEl = targetCard.querySelector("video") as HTMLVideoElement | null;
      const hasVideoElement = Boolean(videoEl);
      const videoPoster = videoEl ? videoEl.getAttribute("poster") : null;
      const sourceEl = videoEl
        ? (videoEl.querySelector("source[src]") as HTMLSourceElement | null)
        : null;
      const rawVideoCandidate =
        videoEl?.currentSrc || videoEl?.src || sourceEl?.src || null;
      const videoSrc =
        rawVideoCandidate &&
        rawVideoCandidate.startsWith("http") &&
        !rawVideoCandidate.startsWith("blob:")
          ? rawVideoCandidate
          : null;

      return {
        isRateLimited: false,
        isNotFound: false,
        isActive,
        isInactive,
        cardImages,
        videoPoster,
        videoSrc,
        hasVideoElement,
      };
    }, { targetId: adArchiveId, requireExplicitStatus: options.requireExplicitStatus });

    return {
      adArchiveId,
      adArchiveUrl,
      ...evaluation,
      interceptedVideos,
      interceptedImages,
    };
  } finally {
    page.off("response", onResponse);
  }
}
