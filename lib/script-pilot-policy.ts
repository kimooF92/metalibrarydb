import { isFbCdnUrlExpired, isGenuineVideoUrl, isPermanentMediaUrl } from "@/lib/fb-cdn";
import { isAllowedMediaHost } from "@/lib/transcription-pipeline";

export function getScriptPilotWorkspaceId() {
  return process.env.SCRIPT_AUTO_TRANSCRIBE_WORKSPACE_ID?.trim() || undefined;
}

export function isScriptPilotWorkspace(workspaceId: string | null | undefined) {
  const selectedWorkspace = getScriptPilotWorkspaceId();
  return process.env.SCRIPT_AUTO_TRANSCRIBE_ENABLED !== "false"
    && Boolean(workspaceId && (!selectedWorkspace || workspaceId === selectedWorkspace));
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
  const usable = urls?.filter((url) => isGenuineVideoUrl(url) && isAllowedMediaHost(url) && !isFbCdnUrlExpired(url));
  return usable?.find(isPermanentMediaUrl) ?? usable?.[0];
}
