import type { NextRequest } from "next/server";
import { validateApiSecret } from "@/lib/api-guard";
import { isFbCdnUrlExpired, isGenuineVideoUrl } from "@/lib/fb-cdn";
import { checkRateLimit, createMemoryLimiter, getClientIp, rateLimitResponse } from "@/lib/ratelimit";

const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const videoRateLimiter = createMemoryLimiter(60, 60_000);

export async function GET(request: NextRequest) {
  const authError = await validateApiSecret(request);
  if (authError) return authError;

  const source = request.nextUrl.searchParams.get("url");
  const url = source ? URL.parse(source) : null;
  if (
    !url || url.protocol !== "https:" || url.port || url.username || url.password ||
    !url.hostname.endsWith(".fbcdn.net") || !isGenuineVideoUrl(url.href) ||
    isFbCdnUrlExpired(url.href)
  ) {
    return new Response(null, { status: 400 });
  }

  const range = request.headers.get("range");
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/i.test(range)) {
    return new Response(null, { status: 416 });
  }

  const rateLimit = await checkRateLimit(videoRateLimiter, getClientIp(request));
  if (!rateLimit.success) {
    return rateLimitResponse(rateLimit.retryAfterSeconds, "Video rate limit exceeded. Please wait a moment.");
  }

  const headers = new Headers({ Accept: "video/mp4,video/*", "Accept-Encoding": "identity" });
  if (range) headers.set("Range", range);

  try {
    const upstream = await fetch(url, {
      headers,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
    });
    const contentType = upstream.headers.get("content-type");
    const length = upstream.headers.get("content-length");
    const contentRange = upstream.headers.get("content-range");
    if (
      (upstream.status !== 200 && upstream.status !== 206) || !upstream.body ||
      !contentType?.toLowerCase().startsWith("video/") ||
      !length || !/^\d+$/.test(length) || Number(length) === 0 || Number(length) > MAX_VIDEO_BYTES ||
      (upstream.status === 206 && !contentRange)
    ) {
      await upstream.body?.cancel();
      return new Response(null, { status: upstream.status === 416 ? 416 : 502 });
    }

    const responseHeaders = new Headers({
      "Content-Type": contentType,
      "Content-Length": length,
      "Cache-Control": "private, max-age=60",
      "X-Content-Type-Options": "nosniff",
    });
    if (contentRange) responseHeaders.set("Content-Range", contentRange);
    if (upstream.status === 206 || upstream.headers.get("accept-ranges") === "bytes") {
      responseHeaders.set("Accept-Ranges", "bytes");
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return new Response(null, { status: 502 });
  }
}
