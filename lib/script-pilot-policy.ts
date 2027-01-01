import { isGenuineVideoUrl } from "@/lib/fb-cdn";
import { isAllowedMediaHost } from "@/lib/transcription-pipeline";

export function isScriptPilotWorkspace(workspaceId: string | null | undefined) {
  return Boolean(workspaceId && workspaceId === process.env.SCRIPT_AUTO_TRANSCRIBE_WORKSPACE_ID?.trim());
}

export function scriptVideoIdentity(adId: string, mediaUrl: string, storedHash: string | null) {
  // ads.media_hash can be the thumbnail hash. Only trust a matching content-addressed B2 video.
  const hash = storedHash?.toLowerCase();
  if (hash && /^[a-f0-9]{64}$/.test(hash) && URL.canParse(mediaUrl)) {
    const url = new URL(mediaUrl);
    if (url.protocol === "https:" && url.hostname.endsWith(".backblazeb2.com")
      && url.pathname.toLowerCase().endsWith(`/${hash}.mp4`)) return `video_sha256_${hash}`;
  }
  return `ad_${adId}`;
}

export function pilotVideoUrl(urls: string[] | null) {
  return urls?.find((url) => isGenuineVideoUrl(url) && isAllowedMediaHost(url));
}

export function qualifiesForScriptPilot(metrics: { winnerTier: string; copies: number; isBreakout: boolean }, isFavorite: boolean) {
  return metrics.winnerTier === "super" || metrics.winnerTier === "high" || metrics.copies >= 2 || metrics.isBreakout || isFavorite;
}
