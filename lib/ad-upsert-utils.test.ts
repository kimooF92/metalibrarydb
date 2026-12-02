import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isStrictPermanentMediaUrl,
  isVideoLikeUrl,
  isSocialOrNonProductUrl,
  mergeMediaUrlsForUpsert,
  isProductAutoScrapeCandidate,
  PERMANENT_MEDIA_URL_SQL_REGEX,
} from "./ad-upsert-utils";
import { generateUrlSearchVariants } from "./product-url-matcher";

describe("Ad Upsert & Media Merge Utilities", () => {
  it("strictly distinguishes permanent storage URLs from Meta fbcdn URLs containing 'b2'", () => {
    const expiredFbUrlWithB2Token =
      "https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/4812b245_123.jpg?oh=00_Ab2Cd&oe=65920780";
    const expiredVideoUrlWithB2 =
      "https://video.ftun1-2.fna.fbcdn.net/o1/v/t2/f2/m69/b2_stream.mp4?oe=65920780";

    assert.equal(isStrictPermanentMediaUrl(expiredFbUrlWithB2Token), false);
    assert.equal(isStrictPermanentMediaUrl(expiredVideoUrlWithB2), false);

    // Regex mirror check: Postgres ~* regex must also reject these
    const pgRegex = new RegExp(PERMANENT_MEDIA_URL_SQL_REGEX, "i");
    assert.equal(pgRegex.test(expiredFbUrlWithB2Token), false);
    assert.equal(pgRegex.test(expiredVideoUrlWithB2), false);

    // Genuine permanent URLs must pass both JS and SQL regex
    const permanentUrls = [
      "/api/spy/b2-media?key=thumbnails%2Fabc.webp",
      "https://f005.backblazeb2.com/file/meta-ad-media-feed/images/hash.webp",
      "https://files.catbox.moe/abc123.jpg",
      "https://res.cloudinary.com/demo/image/upload/sample.jpg",
      "https://xyz.supabase.co/storage/v1/object/public/thumbs/a.jpg",
    ];
    for (const url of permanentUrls) {
      assert.equal(isStrictPermanentMediaUrl(url), true, `Expected JS permanent match for ${url}`);
      assert.equal(pgRegex.test(url), true, `Expected SQL regex permanent match for ${url}`);
    }
  });

  it("replaces expired fbcdn URLs even when they contain 'b2' tokens", () => {
    const existing = [
      "https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/4812b245_old.jpg?oe=65920780",
    ];
    const incoming = [
      "https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/999999_fresh.jpg?oe=70DF6380",
    ];

    assert.deepEqual(mergeMediaUrlsForUpsert(existing, incoming), incoming);
  });

  it("preserves permanent B2 image while refreshing expired .mp4 video URL in mixed arrays", () => {
    const b2Image = "/api/spy/b2-media?key=images%2Fhash123.webp";
    const expiredMp4 = "https://video.xx.fbcdn.net/o1/v/t2/expired.mp4?oe=65920780";
    const freshImg = "https://scontent.xx.fbcdn.net/v/fresh.jpg?oe=70DF6380";
    const freshMp4 = "https://video.xx.fbcdn.net/o1/v/t2/fresh.mp4?oe=70DF6380";

    const merged = mergeMediaUrlsForUpsert([b2Image, expiredMp4], [freshImg, freshMp4]);
    assert.deepEqual(merged, [b2Image, freshMp4]);
    assert.equal(merged.includes(expiredMp4), false);
    assert.equal(merged.includes(b2Image), true);
    assert.equal(merged.includes(freshMp4), true);
  });

  it("preserves existing permanent image array when incoming is ephemeral image or empty", () => {
    const b2Image = "/api/spy/b2-media?key=images%2Fhash123.webp";
    const freshImg = "https://scontent.xx.fbcdn.net/v/fresh.jpg?oe=70DF6380";

    assert.deepEqual(mergeMediaUrlsForUpsert([b2Image], [freshImg]), [b2Image]);
    assert.deepEqual(mergeMediaUrlsForUpsert([b2Image], []), [b2Image]);
  });

  it("appends permanent or refreshed .mp4 while preserving permanent poster images and merges new permanent carousel slides", () => {
    const b2Poster = "/api/spy/b2-media?key=images%2Fposter.webp";
    const b2Video = "/api/spy/b2-media?key=videos%2Fclip.mp4";
    const b2Slide2 = "/api/spy/b2-media?key=images%2Fslide2.webp";

    assert.deepEqual(mergeMediaUrlsForUpsert([b2Poster], [b2Video]), [b2Poster, b2Video]);
    assert.deepEqual(mergeMediaUrlsForUpsert([b2Poster], [b2Poster, b2Slide2]), [b2Poster, b2Slide2]);
  });

  it("replaces legacy B2 .mp4 URLs with fresh Meta CDN .mp4 URLs while preserving B2 poster images", () => {
    const b2Poster = "/api/spy/b2-media?key=images%2Fposter.webp";
    const legacyB2Video = "/api/spy/b2-media?key=videos%2Fold_clip.mp4";
    const freshMetaVideo = "https://video.xx.fbcdn.net/o1/v/t2/fresh_clip.mp4?oe=70DF6380";

    const merged = mergeMediaUrlsForUpsert([legacyB2Video, b2Poster], [freshMetaVideo]);
    assert.deepEqual(merged, [b2Poster, freshMetaVideo]);
  });

  it("recognizes localized French/Arabic CTAs and deep product URLs as product auto-scrape candidates", () => {
    assert.equal(isProductAutoScrapeCandidate("https://shop.tn/products/serum", "Commander"), true);
    assert.equal(isProductAutoScrapeCandidate("https://shop.tn/landing-offer", "En savoir plus"), true);
    assert.equal(isProductAutoScrapeCandidate("https://shop.tn/products/watch", "LEARN_MORE"), true);
    assert.equal(isProductAutoScrapeCandidate("https://shop.tn/products/watch", null), true);
    assert.equal(isProductAutoScrapeCandidate("https://wa.me/21612345678", "Commander"), false);
    assert.equal(isProductAutoScrapeCandidate("https://facebook.com/page", "Shop Now"), false);
    assert.equal(isSocialOrNonProductUrl("https://l.facebook.com/l.php"), true);
    assert.equal(isVideoLikeUrl("https://video.xx.fbcdn.net/o1/v/t2/test.mp4"), true);
  });

  it("generateUrlSearchVariants emits www/non-www, case, and stripped-variant URLs for product matching", () => {
    const variants = generateUrlSearchVariants("https://www.BrandShop.tn/Products/Item-1/?utm_source=fb&variant=68110430896376");
    assert.ok(variants.includes("https://brandshop.tn/Products/Item-1"));
    assert.ok(variants.includes("https://brandshop.tn/products/item-1"));
    assert.ok(variants.includes("https://www.brandshop.tn/products/item-1"));
  });
});
