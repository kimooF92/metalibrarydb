import type { Ad } from "@/types";

export interface AdRefreshResponse {
  success: boolean;
  ad?: Partial<Ad>;
  isActive?: boolean;
  refreshedVideoUrl?: string | null;
  refreshedThumbnailUrl?: string | null;
  message?: string;
  error?: string;
  statusCode?: number;
}

/**
 * Calls POST /api/spy/ads/[id]/refresh with safe non-JSON handling and optional force bypass.
 */
export async function requestAdMediaRefresh(
  adId: string,
  options?: { force?: boolean }
): Promise<AdRefreshResponse> {
  const query = options?.force ? "?force=true" : "";
  const res = await fetch(`/api/spy/ads/${encodeURIComponent(adId)}/refresh${query}`, {
    method: "POST",
  });

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return {
      success: false,
      statusCode: res.status,
      message: `Server temporary error (${res.status}). Click 'Watch on Meta Ad Library' to view.`,
    };
  }

  const data = (await res.json()) as AdRefreshResponse;
  return {
    ...data,
    statusCode: res.status,
  };
}
