"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";

export function useAdVideoPlayback(videoUrl: string | null, adId?: string | null) {
  const [attempt, setAttempt] = useState<"direct" | "proxy" | "failed">("direct");
  const retry = useCallback(() => setAttempt("direct"), []);
  useEffect(retry, [adId, videoUrl, retry]);

  const url = videoUrl && URL.canParse(videoUrl) ? new URL(videoUrl) : null;
  const canProxy = url?.protocol === "https:" && url.hostname.endsWith(".fbcdn.net");
  const src = attempt === "failed"
    ? null
    : attempt === "proxy" && canProxy
      ? `/api/ad-video?url=${encodeURIComponent(videoUrl!)}`
      : videoUrl;

  function onError(event: SyntheticEvent<HTMLVideoElement>) {
    if (event.currentTarget.error?.code === 1) return; // MEDIA_ERR_ABORTED
    setAttempt(attempt === "direct" && canProxy ? "proxy" : "failed");
  }

  return { src, failed: Boolean(videoUrl) && attempt === "failed", retry, onError };
}
