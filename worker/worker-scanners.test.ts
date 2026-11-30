import test from "node:test";
import assert from "node:assert/strict";
import {
  scanAdCreatives,
  parseAdGraphQLNode,
  processAdMedia,
} from "./spy-scanner";
import { parseResultCountFromText, classifyMetaHttpResponse } from "./scanner";
import {
  runDiscoveryScan,
  isMatchingEcommerceCta,
  parseDiscoveryGraphQLNode,
} from "./discovery-scanner";
import { withDistributedScrapeLock } from "./core/distributed-lock";

test("Worker Scanner Barrel Re-exports & Interfaces", () => {
  assert.equal(typeof scanAdCreatives, "function", "scanAdCreatives should be a function");
  assert.equal(typeof parseAdGraphQLNode, "function", "parseAdGraphQLNode should be a function");
  assert.equal(typeof processAdMedia, "function", "processAdMedia should be a function");
  assert.equal(typeof runDiscoveryScan, "function", "runDiscoveryScan should be a function");
  assert.equal(typeof isMatchingEcommerceCta, "function", "isMatchingEcommerceCta should be a function");
  assert.equal(typeof parseDiscoveryGraphQLNode, "function", "parseDiscoveryGraphQLNode should be a function");
});

test("parseAdGraphQLNode normalizes node structures safely", () => {
  // Empty or invalid node returns null
  assert.equal(parseAdGraphQLNode(null), null);
  assert.equal(parseAdGraphQLNode({}), null);

  // Valid node extracts normalized attributes
  const node = {
    adArchiveID: "123456789",
    pageID: "987654321",
    publisherPlatformPageName: "Acme Store",
    startDate: 1700000000,
    snapshot: {
      body: { text: "Best deal of the season!" },
      title: "Super Sale",
      cta_text: "Shop Now",
      link_url: "https://acme.com/deal",
      images: [{ original_image_url: "https://acme.com/img.jpg" }],
    },
  };

  const parsed = parseAdGraphQLNode(node);
  assert.ok(parsed, "Parsed result should not be null");
  assert.equal(parsed.adArchiveId, "123456789");
  assert.equal(parsed.pageName, "Acme Store");
  assert.equal(parsed.ctaText, "Shop Now");
  assert.equal(parsed.linkUrl, "https://acme.com/deal");
  assert.equal(parsed.mediaType, "image");
});

test("isMatchingEcommerceCta categorizes commercial CTA types accurately", () => {
  // E-commerce CTAs
  assert.equal(isMatchingEcommerceCta("SHOP_NOW"), true);
  assert.equal(isMatchingEcommerceCta("ORDER_NOW"), true);
  assert.equal(isMatchingEcommerceCta("BUY_NOW"), true);
  assert.equal(isMatchingEcommerceCta("GET_OFFER"), true);
  assert.equal(isMatchingEcommerceCta(null, "Shop Now"), true);
  assert.equal(isMatchingEcommerceCta(null, "Acheter"), true);

  // Non-commercial or informational CTAs
  assert.equal(isMatchingEcommerceCta("LEARN_MORE"), false);
  assert.equal(isMatchingEcommerceCta("SIGN_UP"), false);
  assert.equal(isMatchingEcommerceCta("LIKE_PAGE"), false);
  assert.equal(isMatchingEcommerceCta("CONTACT_US"), false);
  assert.equal(isMatchingEcommerceCta(null), false);
  assert.equal(isMatchingEcommerceCta(undefined), false);
});

test("withDistributedScrapeLock executes callable and handles release", async () => {
  let executed = false;
  const result = await withDistributedScrapeLock(
    "test-page-lock-id",
    "Test Page",
    async () => {
      executed = true;
      return "scan_completed_successfully";
    }
  );

  assert.equal(executed, true, "Lock-protected callback should execute");
  assert.equal(result.acquired, true);
  assert.equal(result.result, "scan_completed_successfully");
});

test("parseResultCountFromText 3-tier precedence rules", () => {
  // Case 1: Page has ~37 results AND an individual card that says 'This ad has expired'
  // Must return 37, NOT 0!
  const poisonedBody = `
    Filters: Active status, Country: All
    ~37 results
    Some creative card text...
    This ad has expired
    Another creative card...
  `;
  const res1 = parseResultCountFromText(poisonedBody);
  assert.equal(res1.status, "success");
  assert.equal(res1.results, 37);

  // Case 2: Page explicitly says ~0 results
  const zeroTildeBody = `Filters: Active status\n~0 results\nNo ads to display`;
  const res2 = parseResultCountFromText(zeroTildeBody);
  assert.equal(res2.status, "success");
  assert.equal(res2.results, 0);

  // Case 3: Page explicitly says 0 results
  const zeroHeaderBody = `Search results: 0 results found`;
  const res3 = parseResultCountFromText(zeroHeaderBody);
  assert.equal(res3.status, "success");
  assert.equal(res3.results, 0);

  // Case 4: Page has no count, but says 'No ads match your search criteria'
  const fallbackZeroBody = `Meta Ad Library\nThere are no ads matching your search criteria.`;
  const res4 = parseResultCountFromText(fallbackZeroBody);
  assert.equal(res4.status, "success");
  assert.equal(res4.results, 0);

  // Case 5: French localization with ~190 résultats and an expired blurb
  const frenchBody = `~190 résultats\nCe contenu n'est plus disponible\nCette publicité a expiré`;
  const res5 = parseResultCountFromText(frenchBody);
  assert.equal(res5.status, "success");
  assert.equal(res5.results, 190);
});

test("checkpoint-service persists ads, survives corrupt tail lines, re-hydrates Dates, and cleans up", async () => {
  const fs = await import("node:fs");
  const {
    initScanCheckpoint,
    appendScanCheckpoint,
    readScanCheckpoint,
    cleanupScanCheckpoint,
    getCheckpointPath,
  } = await import("./scanners/checkpoint-service");

  const testScanId = `unit-checkpoint-${Date.now()}`;
  const checkpointFile = initScanCheckpoint(testScanId);

  try {
    const sampleDate = new Date("2026-10-15T12:00:00.000Z");
    appendScanCheckpoint(testScanId, [
      {
        adArchiveId: "ad_001",
        pageId: "123456",
        pageName: "Brand One",
        startedRunningOn: sampleDate,
        caption: "Ad 1 caption",
        title: "Ad 1 title",
        ctaText: "Shop Now",
        linkUrl: "https://example.com/p1",
        mediaType: "image",
        mediaUrls: ["https://cdn.example.com/1.jpg"],
        thumbnailUrl: "https://cdn.example.com/1.jpg",
        duplicationCount: 2,
        collationId: null,
        isActive: true,
      },
    ]);

    // Simulate OOM SIGKILL leaving a truncated/corrupt JSON fragment on the last line
    fs.appendFileSync(checkpointFile, '{"adArchiveId":"ad_002","caption":"truncat', "utf8");

    const { ads, skippedCorruptLines } = readScanCheckpoint(testScanId);
    assert.equal(ads.length, 1);
    assert.equal(skippedCorruptLines, 1);
    assert.equal(ads[0].adArchiveId, "ad_001");
    assert.ok(ads[0].startedRunningOn instanceof Date, "startedRunningOn must be re-hydrated as Date");
    assert.equal(ads[0].startedRunningOn?.toISOString(), sampleDate.toISOString());
  } finally {
    cleanupScanCheckpoint(testScanId);
    assert.equal(fs.existsSync(getCheckpointPath(testScanId)), false, "Checkpoint file must be deleted after cleanup");
  }
});

test("attachMediaAbortRoute aborts binary media, continues API/DOM requests, and detaches safely", async () => {
  const { attachMediaAbortRoute } = await import("./scanners/media-route-guard");

  const captured: { handler: ((route: any) => Promise<void>) | null } = { handler: null };
  let unrouteCalls = 0;

  const mockPage = {
    route: async (url: string, handler: (route: any) => Promise<void>) => {
      assert.equal(url, "**/*");
      captured.handler = handler;
    },
    unroute: async (_url: string, handler: (route: any) => Promise<void>) => {
      assert.equal(handler, captured.handler);
      unrouteCalls++;
    },
    isClosed: () => false,
  } as any;

  const detach = await attachMediaAbortRoute(mockPage);
  assert.ok(captured.handler, "Route handler must be registered");

  const makeMockRoute = (resourceType: string) => {
    let aborted = 0;
    let continued = 0;
    const route = {
      request: () => ({ resourceType: () => resourceType }),
      abort: async () => {
        aborted++;
      },
      continue: async () => {
        continued++;
      },
    };
    return { route, getCounts: () => ({ aborted, continued }) };
  };

  for (const type of ["image", "media", "font", "imageset", "manifest"]) {
    const mock = makeMockRoute(type);
    await captured.handler(mock.route);
    assert.deepEqual(mock.getCounts(), { aborted: 1, continued: 0 }, `${type} must be aborted`);
  }

  for (const type of ["xhr", "fetch", "document", "script", "stylesheet"]) {
    const mock = makeMockRoute(type);
    await captured.handler(mock.route);
    assert.deepEqual(mock.getCounts(), { aborted: 0, continued: 1 }, `${type} must continue`);
  }

  // Telemetry / logging endpoints must be aborted even on xhr/fetch, while GraphQL API continues
  for (const telemetryUrl of [
    "https://www.facebook.com/ajax/bz?__a=1",
    "https://www.facebook.com/logging_client_events",
  ]) {
    let aborted = 0;
    let continued = 0;
    await captured.handler({
      request: () => ({ resourceType: () => "xhr", url: () => telemetryUrl }),
      abort: async () => {
        aborted++;
      },
      continue: async () => {
        continued++;
      },
    });
    assert.deepEqual({ aborted, continued }, { aborted: 1, continued: 0 }, `Telemetry URL ${telemetryUrl} must be aborted`);
  }

  let gqlAborted = 0;
  let gqlContinued = 0;
  await captured.handler({
    request: () => ({ resourceType: () => "xhr", url: () => "https://www.facebook.com/api/graphql/" }),
    abort: async () => {
      gqlAborted++;
    },
    continue: async () => {
      gqlContinued++;
    },
  });
  assert.deepEqual({ aborted: gqlAborted, continued: gqlContinued }, { aborted: 0, continued: 1 }, "GraphQL XHR must continue");

  // Open page: first detach unroutes once, second detach is idempotent
  await detach();
  await detach();
  assert.equal(unrouteCalls, 1, "unroute should be called exactly once when page is open");

  // Closed page: detach must not invoke unroute or throw
  let closedUnrouteCalls = 0;
  const mockClosedPage = {
    route: async () => {},
    unroute: async () => {
      closedUnrouteCalls++;
    },
    isClosed: () => true,
  } as any;
  const detachClosed = await attachMediaAbortRoute(mockClosedPage);
  await detachClosed();
  assert.equal(closedUnrouteCalls, 0, "unroute must be skipped when page.isClosed() is true");

  // Registration failure: non-fatal and safe to detach
  const failingPage = {
    route: async () => {
      throw new Error("Target page crashed");
    },
    unroute: async () => {
      assert.fail("unroute must not be called when registration failed");
    },
    isClosed: () => false,
  } as any;
  const detachFailed = await attachMediaAbortRoute(failingPage);
  await detachFailed();
});

test("parseResultCountFromText prioritizes positive tilde count over ad copy mentioning 0 results", () => {
  const bodyWithZeroSnippetInAd = `
    Topdecor Distribution
    ~91 results
    Filters
    Library ID: 1408661057892248
    Sponsored
    We guarantee 0 results wasted and 100% satisfaction!
  `;
  const res = parseResultCountFromText(bodyWithZeroSnippetInAd);
  assert.equal(res.status, "success");
  assert.equal(res.results, 91);
});

test("shouldUseQStashForWorkerIngestion defaults to direct local ingestion unless explicitly opted in", async () => {
  const { shouldUseQStashForWorkerIngestion } = await import("./scanners/ad-spy-crawler");

  assert.equal(
    shouldUseQStashForWorkerIngestion({ envFlag: undefined, qstashConfigured: true, publicCallbackUrl: true }),
    false,
    "Must stay false by default even when QStash and public URL are configured"
  );
  assert.equal(
    shouldUseQStashForWorkerIngestion({ envFlag: "false", qstashConfigured: true, publicCallbackUrl: true }),
    false
  );
  assert.equal(
    shouldUseQStashForWorkerIngestion({ envFlag: "true", qstashConfigured: true, publicCallbackUrl: false }),
    false,
    "Must stay false when callback URL is not publicly reachable"
  );
  assert.equal(
    shouldUseQStashForWorkerIngestion({ envFlag: "true", qstashConfigured: false, publicCallbackUrl: true }),
    false
  );
  assert.equal(
    shouldUseQStashForWorkerIngestion({ envFlag: "true", qstashConfigured: true, publicCallbackUrl: true }),
    true
  );
});

test("listPendingScanCheckpoints lists active checkpoints oldest-first until cleaned up", async () => {
  const fs = await import("fs");
  const {
    initScanCheckpoint,
    appendScanCheckpoint,
    listPendingScanCheckpoints,
    cleanupScanCheckpoint,
  } = await import("./scanners/checkpoint-service");

  const scanOld = `test-list-old-${Date.now()}`;
  const scanNew = `test-list-new-${Date.now()}`;

  try {
    const oldPath = initScanCheckpoint(scanOld);
    appendScanCheckpoint(scanOld, [
      {
        adArchiveId: "ad_old",
        pageId: "123456",
        pageName: "Old Page",
        startedRunningOn: null,
        caption: "Old",
        title: null,
        ctaText: null,
        linkUrl: null,
        mediaType: "image",
        mediaUrls: [],
        thumbnailUrl: null,
        duplicationCount: 1,
        collationId: null,
        isActive: true,
      },
    ]);
    const olderDate = new Date(Date.now() - 10_000);
    fs.utimesSync(oldPath, olderDate, olderDate);

    initScanCheckpoint(scanNew);
    appendScanCheckpoint(scanNew, [
      {
        adArchiveId: "ad_new",
        pageId: "123456",
        pageName: "New Page",
        startedRunningOn: null,
        caption: "New",
        title: null,
        ctaText: null,
        linkUrl: null,
        mediaType: "image",
        mediaUrls: [],
        thumbnailUrl: null,
        duplicationCount: 1,
        collationId: null,
        isActive: true,
      },
    ]);

    const pendingIds = listPendingScanCheckpoints().map((item) => item.scanId);
    const oldIdx = pendingIds.indexOf(scanOld);
    const newIdx = pendingIds.indexOf(scanNew);
    assert.ok(oldIdx !== -1 && newIdx !== -1, "Both checkpoints should be listed");
    assert.ok(oldIdx < newIdx, "Older checkpoint must appear before newer checkpoint");
  } finally {
    cleanupScanCheckpoint(scanOld);
    cleanupScanCheckpoint(scanNew);
  }
});

test("classifyMetaHttpResponse ignores initial ads/library 403 while flagging GraphQL 403/5xx and 429", () => {
  // Cold unauthenticated ads/library document load returns HTTP 403 normally
  assert.deepEqual(
    classifyMetaHttpResponse(
      "https://www.facebook.com/ads/library/?active_status=active&view_all_page_id=453838961156221",
      403
    ),
    { isRateLimit: false, isGraphqlOrServerError: false }
  );

  // Server 5xx on ads/library is still a real failure
  assert.deepEqual(
    classifyMetaHttpResponse("https://www.facebook.com/ads/library/?view_all_page_id=453838961156221", 503),
    { isRateLimit: false, isGraphqlOrServerError: true }
  );

  // GraphQL 403 or 5xx is a real failure
  assert.deepEqual(
    classifyMetaHttpResponse("https://www.facebook.com/api/graphql/", 403),
    { isRateLimit: false, isGraphqlOrServerError: true }
  );
  assert.deepEqual(
    classifyMetaHttpResponse("https://www.facebook.com/api/graphql/", 500),
    { isRateLimit: false, isGraphqlOrServerError: true }
  );

  // HTTP 429 on facebook.com is always a rate limit
  assert.deepEqual(
    classifyMetaHttpResponse("https://www.facebook.com/ads/library/", 429),
    { isRateLimit: true, isGraphqlOrServerError: false }
  );
  assert.deepEqual(
    classifyMetaHttpResponse("https://www.facebook.com/api/graphql/", 429),
    { isRateLimit: true, isGraphqlOrServerError: false }
  );
});

test("extractAdsFromScriptTexts extracts SSR embedded ad payloads with full media", async () => {
  const { extractAdsFromScriptTexts } = await import("./scanners/ad-spy-crawler");
  const ssrScript = JSON.stringify({
    require: [
      [
        "ScheduledServerJS",
        "handle",
        null,
        [
          {
            __bbox: {
              require: [
                [
                  "RelayPrefetchedStreamCache",
                  "next",
                  [],
                  [
                    "ad_library_main",
                    {
                      data: {
                        ad_library_main: {
                          search_results_connection: {
                            edges: [
                              {
                                node: {
                                  collated_results: [
                                    {
                                      ad_archive_id: "2080303775979743",
                                      page_id: "131650786687910",
                                      page_name: "StockGros.tn",
                                      is_active: true,
                                      snapshot: {
                                        page_id: "131650786687910",
                                        page_name: "StockGros.tn",
                                        link_url: "https://stockgros.tn/product/krsy-qbl-llty-2-fy-1-maa-hqyb-tkhzyn-mdmj",
                                        cta_text: "Shop now",
                                        videos: [
                                          {
                                            video_hd_url: "https://video.xx.fbcdn.net/o1/v/t2/sample.mp4",
                                            video_preview_image_url: "https://scontent.xx.fbcdn.net/v/t39.35426-6/poster.jpg",
                                          },
                                        ],
                                      },
                                    },
                                  ],
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                ],
              ],
            },
          },
        ],
      ],
    ],
  });

  const collectedAds = new Map();
  const count = extractAdsFromScriptTexts({
    scriptTexts: ["{not json}", ssrScript],
    collectedAds,
  });

  assert.equal(count, 1);
  const ad = collectedAds.get("2080303775979743");
  assert.ok(ad);
  assert.equal(ad.mediaType, "video");
  assert.equal(ad.thumbnailUrl, "https://scontent.xx.fbcdn.net/v/t39.35426-6/poster.jpg");
  assert.deepEqual(ad.mediaUrls, ["https://video.xx.fbcdn.net/o1/v/t2/sample.mp4"]);
});

test("isDomAvatarOrIconUrl filters small avatars while preserving _s600x600 and _p600x600 creatives", async () => {
  const { isDomAvatarOrIconUrl } = await import("./dom-scanner");

  assert.equal(
    isDomAvatarOrIconUrl("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/ad.jpg?stp=dst-jpg_s600x600_tt6"),
    false
  );
  assert.equal(
    isDomAvatarOrIconUrl("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.35426-6/ad.jpg?stp=dst-jpg_p600x600_tt6"),
    false
  );
  assert.equal(
    isDomAvatarOrIconUrl("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.30808-1/avatar.jpg"),
    true
  );
  assert.equal(
    isDomAvatarOrIconUrl("https://scontent.ftun1-2.fna.fbcdn.net/v/t39.30808-6/s60x60/avatar.jpg"),
    true
  );
});
