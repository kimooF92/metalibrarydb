import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isFbCdnUrl,
  isPermanentMediaUrl,
  isFbCdnUrlExpired,
  getFbCdnExpirationDate,
  getAdMediaExpirationStatus,
  getCanonicalMediaSignature,
  deduplicateAdsByIdAndArchiveId,
  deduplicateAdsByMedia,
  mergeRefreshedAd,
  resolveAdMediaDisplayState,
  selectPlayableAdVideo,
} from "./fb-cdn";

describe("fb-cdn utilities", () => {
  it("prefers stored video and skips expired Meta video URLs in the script player", () => {
    const expired = "https://video.xx.fbcdn.net/expired.mp4?oe=1";
    const direct = "https://video.xx.fbcdn.net/direct.mp4";
    const stored = "/api/spy/b2-media?key=videos%2Fstored.mp4";
    assert.equal(selectPlayableAdVideo([expired, direct, stored]), stored);
    assert.equal(selectPlayableAdVideo([expired, direct]), direct);
    assert.equal(selectPlayableAdVideo([expired, "javascript:play.mp4", "//untrusted.test/play.mp4"]), null);
  });

  it("correctly identifies FB CDN URLs", () => {
    assert.equal(isFbCdnUrl("https://video-mrs2-2.xx.fbcdn.net/o1/v/t2/sample.mp4"), true);
    assert.equal(isFbCdnUrl("https://scontent.xx.fbcdn.net/v/t39/sample.jpg"), true);
    assert.equal(isFbCdnUrl("https://static.xx.facebook.com/rsrc.php/v3/y1.png"), true);
    assert.equal(isFbCdnUrl("https://fbsbx.com/test.jpg"), true);
    assert.equal(isFbCdnUrl("https://cdninstagram.com/test.jpg"), true);
    assert.equal(isFbCdnUrl("https://f729.backblazeb2.com/file/meta-ads/video.mp4"), false);
    assert.equal(isFbCdnUrl("https://files.catbox.moe/abc123.jpg"), false);
    assert.equal(isFbCdnUrl(null), false);
    assert.equal(isFbCdnUrl(""), false);
  });

  it("correctly identifies permanent storage URLs", () => {
    assert.equal(isPermanentMediaUrl("https://f729.backblazeb2.com/file/meta-ads/video.mp4"), true);
    assert.equal(isPermanentMediaUrl("/api/spy/b2-media?key=thumbnails%2Fabc.webp"), true);
    assert.equal(isPermanentMediaUrl("https://files.catbox.moe/thumb_123.jpg"), true);
    assert.equal(isPermanentMediaUrl("https://xyz.supabase.co/storage/v1/object/public/ad.jpg"), true);
    assert.equal(isPermanentMediaUrl("https://video-mrs2-2.xx.fbcdn.net/video.mp4"), false);
  });

  it("detects expired FB CDN URL via hex oe timestamp", () => {
    // Current time is roughly 2026-11-03
    // Expired timestamp in the past: 2024-01-01 00:00:00 UTC = 1704067200 -> hex 65920780
    const pastUrl = "https://video.xx.fbcdn.net/o1/v/t2/ad.mp4?oh=1234&oe=65920780";
    assert.equal(isFbCdnUrlExpired(pastUrl), true);

    // Future timestamp: 2030-01-01 00:00:00 UTC = 1893456000 -> hex 70DF6380
    const futureUrl = "https://video.xx.fbcdn.net/o1/v/t2/ad.mp4?oh=1234&oe=70DF6380";
    assert.equal(isFbCdnUrlExpired(futureUrl), false);
  });

  it("never marks permanent storage URLs as expired", () => {
    const b2Url = "https://f729.backblazeb2.com/file/meta-ads/video.mp4?oe=65920780";
    assert.equal(isFbCdnUrlExpired(b2Url), false);
  });

  it("handles URLs without oe param gracefully (returns false to let video element attempt load)", () => {
    const noOeUrl = "https://video.xx.fbcdn.net/o1/v/t2/ad.mp4";
    assert.equal(isFbCdnUrlExpired(noOeUrl), false);
  });

  it("correctly parses expiration Date", () => {
    // 1704067200 = 2024-01-01T00:00:00.000Z -> hex 65920080
    const url = "https://video.xx.fbcdn.net/v/ad.mp4?oe=65920080";
    const date = getFbCdnExpirationDate(url);
    assert.ok(date instanceof Date);
    assert.equal(date?.toISOString(), "2024-01-01T00:00:00.000Z");

    assert.equal(getFbCdnExpirationDate("https://example.com/test.mp4"), null);
    assert.equal(getFbCdnExpirationDate(null), null);
  });

  it("checks ad-level expiration across video and thumbnail URLs", () => {
    const expiredVideo = "https://video.xx.fbcdn.net/o1/v/t2/ad.mp4?oe=65920780";
    const freshThumb = "https://scontent.xx.fbcdn.net/v/t39/ad.jpg?oe=70DF6380";

    const status = getAdMediaExpirationStatus({
      mediaUrls: [expiredVideo],
      thumbnailUrl: freshThumb,
      signedThumbnailUrl: freshThumb,
    });

    assert.equal(status.isVideoExpired, true);
    assert.equal(status.isImageExpired, false);
    assert.equal(status.isExpired, true);
    assert.equal(status.isMissingMedia, false);

    const missing = getAdMediaExpirationStatus({
      mediaUrls: [],
      thumbnailUrl: null,
      signedThumbnailUrl: null,
    });
    assert.equal(missing.isExpired, false);
    assert.equal(missing.isMissingMedia, true);
  });

  it("merges refreshed ad fields while preserving enriched metadata and updating signedThumbnailUrl", () => {
    const prev = {
      id: "ad-1",
      thumbnailUrl: "https://scontent.xx.fbcdn.net/old.jpg?oe=65920780",
      signedThumbnailUrl: "https://scontent.xx.fbcdn.net/old.jpg?oe=65920780",
      mediaUrls: ["https://video.xx.fbcdn.net/old.mp4?oe=65920780"],
      duplicationCount: 12,
      winnerScore: 91,
    };

    const refreshed = {
      id: "ad-1",
      thumbnailUrl: "https://scontent.xx.fbcdn.net/new.jpg?oe=70DF6380",
      mediaUrls: ["https://video.xx.fbcdn.net/new.mp4?oe=70DF6380"],
    };

    const merged = mergeRefreshedAd(prev, refreshed);
    assert.equal(merged.thumbnailUrl, refreshed.thumbnailUrl);
    assert.equal(merged.signedThumbnailUrl, refreshed.thumbnailUrl);
    assert.deepEqual(merged.mediaUrls, refreshed.mediaUrls);
    assert.equal(merged.duplicationCount, 12);
    assert.equal(merged.winnerScore, 91);
  });

  it("preserves distinct /api/spy/b2-media?key=... assets in getCanonicalMediaSignature and deduplicateAdsByMedia", () => {
    const b2A = "/api/spy/b2-media?key=thumbnails%2Faaaa.webp";
    const b2B = "/api/spy/b2-media?key=thumbnails%2Fbbbb.webp";
    const b2C = "/api/spy/b2-media?key=thumbnails%2Fcccc.webp";
    const b2D = "/api/spy/b2-media?key=thumbnails%2Fdddd.webp";

    assert.equal(getCanonicalMediaSignature(b2A), b2A);
    assert.notEqual(getCanonicalMediaSignature(b2A), getCanonicalMediaSignature(b2B));

    // Ephemeral fbcdn tokens are still stripped
    assert.equal(
      getCanonicalMediaSignature("https://scontent.xx.fbcdn.net/v/1.jpg?oh=111&oe=222"),
      getCanonicalMediaSignature("https://scontent.xx.fbcdn.net/v/1.jpg?oh=333&oe=444")
    );

    const deduped = deduplicateAdsByMedia([
      { id: "1", adArchiveId: "101", mediaType: "video", thumbnailUrl: b2A },
      { id: "2", adArchiveId: "102", mediaType: "video", thumbnailUrl: b2B },
      { id: "3", adArchiveId: "103", mediaType: "video", thumbnailUrl: b2C },
      { id: "4", adArchiveId: "104", mediaType: "video", thumbnailUrl: b2D },
      { id: "4", adArchiveId: "104", mediaType: "video", thumbnailUrl: b2D }, // true duplicate
    ]);

    assert.equal(deduped.length, 4, "Must keep all 4 distinct B2 ads instead of collapsing on /api/spy/b2-media");
  });

  it("plays valid Meta CDN video directly and never shows expired banner on transient playback error", () => {
    const nowMs = Date.UTC(2026, 11, 1, 17, 0, 0); // 2026-12-01T17:00:00Z
    const validMetaVideo = "https://video.fnbe1-2.fna.fbcdn.net/o1/v/t2/f2/m366/sample.mp4?oe=6B14C018"; // 2026-12-06
    const b2Thumb = "/api/spy/b2-media?key=thumbnails%2Fabc.webp";

    const normalState = resolveAdMediaDisplayState({
      isVideoAd: true,
      videoUrl: validMetaVideo,
      thumbnailOrImageUrl: b2Thumb,
      nowMs,
    });
    assert.equal(normalState.activeVideo, validMetaVideo);
    assert.equal(normalState.isVideoExpired, false);
    assert.equal(normalState.isExpiredVideoBanner, false);
    assert.equal(normalState.isVideoPlaybackError, false);
    assert.equal(normalState.needsMediaRefresh, false);

    // Transient browser <video> error on a valid Meta CDN URL keeps video mounted and does NOT claim CDN expired
    const playbackErrState = resolveAdMediaDisplayState({
      isVideoAd: true,
      videoUrl: validMetaVideo,
      thumbnailOrImageUrl: b2Thumb,
      videoError: true,
      nowMs,
    });
    assert.equal(playbackErrState.activeVideo, validMetaVideo);
    assert.equal(playbackErrState.isVideoExpired, false);
    assert.equal(playbackErrState.isExpiredVideoBanner, false);
    assert.equal(playbackErrState.isVideoPlaybackError, true);
    assert.equal(playbackErrState.needsMediaRefresh, false);
  });

  it("deduplicateAdsByIdAndArchiveId keeps distinct adArchiveIds even when sharing a thumbnail", () => {
    const sharedThumb = "/api/spy/b2-media?key=thumbnails%2Fshared.webp";
    const items = [
      { id: "ad-1", adArchiveId: "111", thumbnailUrl: sharedThumb },
      { id: "ad-2", adArchiveId: "222", thumbnailUrl: sharedThumb },
      { id: "ad-3", adArchiveId: "111", thumbnailUrl: sharedThumb },
      { id: "ad-2", adArchiveId: "222", thumbnailUrl: sharedThumb },
    ];
    const kept = deduplicateAdsByIdAndArchiveId(items);
    assert.deepEqual(
      kept.map((a) => a.id),
      ["ad-1", "ad-2"]
    );
  });

  it("shows expired banner only when Meta CDN oe timestamp is genuinely expired", () => {
    const nowMs = Date.UTC(2026, 11, 1, 17, 0, 0);
    const expiredMetaVideo = "https://video.xx.fbcdn.net/o1/v/t2/ad.mp4?oe=65920780"; // 2024-01-01
    const expiredMetaImage = "https://scontent.xx.fbcdn.net/v/t39/ad.jpg?oe=65920780";
    const b2Thumb = "/api/spy/b2-media?key=thumbnails%2Fabc.webp";

    const expiredVidState = resolveAdMediaDisplayState({
      isVideoAd: true,
      videoUrl: expiredMetaVideo,
      thumbnailOrImageUrl: b2Thumb,
      nowMs,
    });
    assert.equal(expiredVidState.activeVideo, null);
    assert.equal(expiredVidState.isVideoExpired, true);
    assert.equal(expiredVidState.isExpiredVideoBanner, true);
    assert.equal(expiredVidState.needsMediaRefresh, true);

    const expiredImgState = resolveAdMediaDisplayState({
      isVideoAd: false,
      videoUrl: null,
      thumbnailOrImageUrl: expiredMetaImage,
      nowMs,
    });
    assert.equal(expiredImgState.isImageExpired, true);
    assert.equal(expiredImgState.isExpiredImageBanner, true);
    assert.equal(expiredImgState.needsMediaRefresh, true);

    // Permanent B2 image load error never claims Meta CDN expired
    const b2ErrState = resolveAdMediaDisplayState({
      isVideoAd: false,
      videoUrl: null,
      thumbnailOrImageUrl: b2Thumb,
      imgError: true,
      nowMs,
    });
    assert.equal(b2ErrState.isImageExpired, false);
    assert.equal(b2ErrState.isExpiredImageBanner, false);
    assert.equal(b2ErrState.isImageLoadError, true);
    assert.equal(b2ErrState.needsMediaRefresh, false);
  });
});
