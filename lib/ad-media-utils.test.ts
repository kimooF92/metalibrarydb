import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isZeroAdResultText,
  isRateLimitedText,
  isInactiveCardText,
  isActiveCardText,
  isAdCreativeImage,
  consolidateRefreshedMedia,
  resolveRefreshedMediaType,
} from "./ad-media-utils";

describe("ad-media-utils", () => {
  describe("isZeroAdResultText", () => {
    it("detects zero ad result and not found messages across languages", () => {
      assert.equal(isZeroAdResultText("There are 0 results matching your query"), true);
      assert.equal(isZeroAdResultText("No ads match your search criteria"), true);
      assert.equal(isZeroAdResultText("This ad has expired and is not in the Ad Library"), true);
      assert.equal(isZeroAdResultText("Aucun résultat ne correspond"), true);
      assert.equal(isZeroAdResultText("Ce contenu n'est pas disponible"), true);
      assert.equal(isZeroAdResultText("الإعلان غير موجود"), true);
      assert.equal(isZeroAdResultText("~0 results"), true);
    });

    it("returns false for regular active page text", () => {
      assert.equal(isZeroAdResultText("Sponsored ad running since Nov 1, 2026"), false);
      assert.equal(isZeroAdResultText("Library ID: 123456789012345"), false);
      assert.equal(isZeroAdResultText(""), false);
      assert.equal(isZeroAdResultText(null), false);
    });
  });

  describe("isRateLimitedText", () => {
    it("detects CAPTCHA and rate limit screens", () => {
      assert.equal(isRateLimitedText("Please enter the code below to confirm it's you"), true);
      assert.equal(isRateLimitedText("Security check required"), true);
      assert.equal(isRateLimitedText("Prouvez que vous êtes un humain"), true);
      assert.equal(isRateLimitedText("Rate limit exceeded"), true);
    });

    it("returns false for normal ad content", () => {
      assert.equal(isRateLimitedText("Shop our new collection with free shipping"), false);
    });
  });

  describe("isInactiveCardText & isActiveCardText", () => {
    it("identifies inactive badges", () => {
      assert.equal(isInactiveCardText("Inactive - Ended on Nov 10, 2026"), true);
      assert.equal(isInactiveCardText("Inactif"), true);
      assert.equal(isInactiveCardText("غير نشط"), true);
      assert.equal(isInactiveCardText("Active and delivering"), false);
    });

    it("identifies active badges", () => {
      assert.equal(isActiveCardText("Active - Started running on Nov 1, 2026"), true);
      assert.equal(isActiveCardText("Actif - Lancé le 1 nov 2026"), true);
      assert.equal(isActiveCardText("نشط"), true);
      assert.equal(isActiveCardText("Inactive - Ended"), false);
    });
  });

  describe("isAdCreativeImage", () => {
    it("accepts genuine ad creative URLs", () => {
      assert.equal(isAdCreativeImage("https://scontent.xx.fbcdn.net/v/t39.35426-6/4567_ad_creative.jpg"), true);
      assert.equal(isAdCreativeImage("https://video.xx.fbcdn.net/o1/v/t2/poster.jpg"), true);
    });

    it("filters out profile avatars, tiny icons, emojis, and static scripts", () => {
      assert.equal(isAdCreativeImage("https://scontent.xx.fbcdn.net/v/t39.30808-1/1234_avatar.jpg"), false);
      assert.equal(isAdCreativeImage("https://scontent.xx.fbcdn.net/v/t39.30808-6/s148x148/profile.jpg"), false);
      assert.equal(isAdCreativeImage("https://scontent.xx.fbcdn.net/v/t39.30808-6/s50x50/icon.png"), false);
      assert.equal(isAdCreativeImage("https://static.xx.facebook.com/rsrc.php/v3/y1/r/logo.png"), false);
      assert.equal(isAdCreativeImage("data:image/png;base64,abc"), false);
      assert.equal(isAdCreativeImage(null), false);
      assert.equal(isAdCreativeImage(""), false);
    });
  });

  describe("consolidateRefreshedMedia", () => {
    it("PRESERVES existing media when ad is expired or not found (prevents false media overwrite)", () => {
      const existingMedia = ["https://scontent.fbcdn.net/original-ad.jpg"];
      const existingThumb = "https://scontent.fbcdn.net/original-thumb.jpg";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: existingMedia,
        existingThumbnailUrl: existingThumb,
        isNotFound: true,
        // Hypothetical stray images intercepted from Meta empty page
        cardImages: [],
        interceptedVideos: ["https://video.fbcdn.net/promo.mp4"],
      });

      assert.deepEqual(res.updatedMediaUrls, existingMedia);
      assert.equal(res.updatedThumbnailUrl, existingThumb);
      assert.equal(res.discoveredVideoUrl, null);
      assert.equal(res.videoRefreshed, false);
      assert.equal(res.thumbnailRefreshed, false);
    });

    it("does NOT attach intercepted videos to an image ad without a video element", () => {
      const existingMedia = ["https://scontent.fbcdn.net/original-ad.jpg"];

      const res = consolidateRefreshedMedia({
        existingMediaUrls: existingMedia,
        existingThumbnailUrl: "https://scontent.fbcdn.net/original-thumb.jpg",
        isNotFound: false,
        hasVideoElement: false, // NO video on card
        videoSrc: null,
        interceptedVideos: ["https://video.fbcdn.net/unrelated-promo.mp4"],
        cardImages: ["https://scontent.fbcdn.net/fresh-creative.jpg"],
      });

      assert.equal(res.discoveredVideoUrl, null);
      assert.deepEqual(res.updatedMediaUrls, ["https://scontent.fbcdn.net/fresh-creative.jpg"]);
      assert.equal(res.updatedThumbnailUrl, "https://scontent.fbcdn.net/fresh-creative.jpg");
    });

    it("attaches intercepted video only when card explicitly has a video element", () => {
      const existingMedia = ["https://scontent.fbcdn.net/old-video.mp4"];

      const res = consolidateRefreshedMedia({
        existingMediaUrls: existingMedia,
        existingThumbnailUrl: "https://scontent.fbcdn.net/old-thumb.jpg",
        isNotFound: false,
        hasVideoElement: true,
        videoSrc: null, // blob URL on card
        videoPoster: "https://scontent.fbcdn.net/fresh-poster.jpg",
        interceptedVideos: ["https://video.fbcdn.net/fresh-stream.mp4"],
      });

      assert.equal(res.discoveredVideoUrl, "https://video.fbcdn.net/fresh-stream.mp4");
      assert.equal(res.discoveredThumbnailUrl, "https://scontent.fbcdn.net/fresh-poster.jpg");
      assert.equal(res.updatedMediaUrls[0], "https://video.fbcdn.net/fresh-stream.mp4");
      assert.equal(res.updatedThumbnailUrl, "https://scontent.fbcdn.net/fresh-poster.jpg");
      assert.equal(res.videoRefreshed, true);
      assert.equal(res.thumbnailRefreshed, true);
    });

    it("preserves existing media if fresh card yielded zero creative images", () => {
      const existingMedia = ["https://scontent.fbcdn.net/creative.jpg"];
      const existingThumb = "https://scontent.fbcdn.net/thumb.jpg";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: existingMedia,
        existingThumbnailUrl: existingThumb,
        isNotFound: false,
        hasVideoElement: false,
        cardImages: [], // Could not extract new creative images
      });

      assert.deepEqual(res.updatedMediaUrls, existingMedia);
      assert.equal(res.updatedThumbnailUrl, existingThumb);
      assert.equal(res.videoRefreshed, false);
      assert.equal(res.thumbnailRefreshed, false);
    });

    it("filters out avatar images from cardImages", () => {
      const existingMedia = ["https://scontent.fbcdn.net/old.jpg"];

      const res = consolidateRefreshedMedia({
        existingMediaUrls: existingMedia,
        existingThumbnailUrl: null,
        isNotFound: false,
        hasVideoElement: false,
        cardImages: [
          "https://scontent.fbcdn.net/v/t39.30808-1/avatar.jpg", // avatar
          "https://scontent.fbcdn.net/genuine-creative.jpg",     // genuine
        ],
      });

      assert.deepEqual(res.updatedMediaUrls, ["https://scontent.fbcdn.net/genuine-creative.jpg"]);
      assert.equal(res.updatedThumbnailUrl, "https://scontent.fbcdn.net/genuine-creative.jpg");
    });

    it("prefers canonical video.xx.fbcdn.net URL over CDN region shard URL when multiple intercepted", () => {
      // Trigger.dev container is in Frankfurt (fra3). Meta serves a canonical URL first,
      // then CDN shard intercepts arrive last. We must NOT pick the last one.
      const canonical = "https://video.xx.fbcdn.net/o1/v/t2/f2/m412/AQPyC6fCLg0gc8GKe.mp4";
      const shard = "https://video-fra3-1.xx.fbcdn.net/o1/v/t2/f2/m412/AQMhvKYVgJXN8hVF.mp4";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: ["https://scontent.fbcdn.net/old-video.mp4"],
        existingThumbnailUrl: null,
        isNotFound: false,
        hasVideoElement: true,
        videoSrc: null, // blob: in browser — no direct src
        interceptedVideos: [canonical, shard], // canonical first, shard last
      });

      assert.equal(res.discoveredVideoUrl, canonical, "Should pick canonical video.xx.fbcdn.net URL");
      assert.equal(res.updatedMediaUrls[0], canonical);
    });

    it("falls back to first intercepted URL when no canonical video.xx.fbcdn.net URL is present", () => {
      const first = "https://video-fra3-1.xx.fbcdn.net/o1/first.mp4";
      const second = "https://video-fra3-2.xx.fbcdn.net/o1/second.mp4";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: [],
        existingThumbnailUrl: null,
        isNotFound: false,
        hasVideoElement: true,
        videoSrc: null,
        interceptedVideos: [first, second],
      });

      assert.equal(res.discoveredVideoUrl, first, "Should pick first intercepted URL as fallback");
    });

    it("accepts full-size _s600x600 and _p600x600 creative URLs while rejecting small avatars", () => {
      assert.equal(
        isAdCreativeImage("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/1234_n.jpg?stp=dst-jpg_s600x600_tt6"),
        true
      );
      assert.equal(
        isAdCreativeImage("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/1234_n.jpg?stp=dst-jpg_p600x600_tt6"),
        true
      );
      assert.equal(
        isAdCreativeImage("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.30808-1/1234_n.jpg?stp=dst-jpg_p100x100_tt6"),
        false
      );
    });

    it("resolveRefreshedMediaType upgrades unknown mediaType when video or images are found", () => {
      assert.equal(
        resolveRefreshedMediaType({
          existingMediaType: "unknown",
          discoveredVideoUrl: "https://video.xx.fbcdn.net/v.mp4",
          updatedMediaUrls: ["https://video.xx.fbcdn.net/v.mp4"],
        }),
        "video"
      );
      assert.equal(
        resolveRefreshedMediaType({
          existingMediaType: "unknown",
          hasVideoElement: true,
          updatedMediaUrls: [],
        }),
        "video"
      );
      assert.equal(
        resolveRefreshedMediaType({
          existingMediaType: "unknown",
          updatedMediaUrls: ["https://scontent.xx.fbcdn.net/a.jpg"],
        }),
        "image"
      );
      assert.equal(
        resolveRefreshedMediaType({
          existingMediaType: "unknown",
          updatedMediaUrls: [
            "https://scontent.xx.fbcdn.net/a.jpg",
            "https://scontent.xx.fbcdn.net/b.jpg",
          ],
        }),
        "carousel"
      );
    });

    it("NEVER overwrites permanent B2 thumbnail or wipes existing .mp4 URLs when Trigger.dev fails to mount video", () => {
      const b2Thumb = "/api/spy/b2-media?key=thumbnails%2Fabc123.webp";
      const existingMp4 = "https://video.ftun1-2.fna.fbcdn.net/o1/v/t2/ad.mp4";
      const fbThumb = "https://scontent-fra3-1.xx.fbcdn.net/v/t39.35426-6/999_n.jpg";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: [existingMp4],
        existingThumbnailUrl: b2Thumb,
        existingMediaType: "video",
        isNotFound: false,
        hasVideoElement: false,
        videoSrc: null,
        videoPoster: fbThumb,
        cardImages: [fbThumb],
        interceptedVideos: [],
      });

      assert.equal(res.updatedThumbnailUrl, b2Thumb);
      assert.deepEqual(res.updatedMediaUrls, [existingMp4]);
      assert.equal(res.thumbnailRefreshed, false);
    });

    it("NEVER downgrades permanent B2 carousel/image URLs to ephemeral fbcdn URLs", () => {
      const b2Img1 = "/api/spy/b2-media?key=images%2Fslide1.webp";
      const b2Img2 = "/api/spy/b2-media?key=images%2Fslide2.webp";
      const b2Thumb = "/api/spy/b2-media?key=thumbnails%2Fthumb.webp";
      const fbImg = "https://scontent-fra3-1.xx.fbcdn.net/v/t39.35426-6/123_n.jpg";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: [b2Img1, b2Img2],
        existingThumbnailUrl: b2Thumb,
        existingMediaType: "carousel",
        isNotFound: false,
        hasVideoElement: false,
        cardImages: [fbImg],
      });

      assert.deepEqual(res.updatedMediaUrls, [b2Img1, b2Img2]);
      assert.equal(res.updatedThumbnailUrl, b2Thumb);
    });

    it("replaces legacy B2 .mp4 URL with freshly discovered Meta CDN video while keeping B2 thumbnail", () => {
      const b2Thumb = "/api/spy/b2-media?key=thumbnails%2Fthumb.webp";
      const legacyB2Video = "/api/spy/b2-media?key=videos%2Fold.mp4";
      const freshMetaVideo = "https://video.xx.fbcdn.net/o1/v/t2/fresh.mp4?oe=70DF6380";

      const res = consolidateRefreshedMedia({
        existingMediaUrls: [legacyB2Video],
        existingThumbnailUrl: b2Thumb,
        existingMediaType: "video",
        isNotFound: false,
        hasVideoElement: true,
        videoSrc: freshMetaVideo,
      });

      assert.equal(res.discoveredVideoUrl, freshMetaVideo);
      assert.deepEqual(res.updatedMediaUrls, [freshMetaVideo]);
      assert.equal(res.updatedThumbnailUrl, b2Thumb);
      assert.equal(res.videoRefreshed, true);
    });
  });
});
