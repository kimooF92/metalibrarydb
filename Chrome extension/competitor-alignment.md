# AdCairn comparison and proposed scope

Sources include eight local screenshots of AdCairn 3.12.9 and a Library card reference. The screenshots show the interface, but cannot establish how the competitor calculates its metrics. “Existing” below refers to the web app. The [extension PRD](extension%20PRD.md) and [delivery plan](plan.md) describe future work.

## What to borrow

| Evidence | Already covered or available | Proposed decision |
| --- | --- | --- |
| [Library card badges](images/badges.png) · status outline, duration, file count and destination chips | Planned scan results carry ad facts and assets. | **Phase 4** add the [two-row header](uiux.md#library-card-badges). Omit spend warnings, defer Catalog until verified and connect Save in phase 6. |
| [Summary](images/image.png) · five tabs, scan, folder, four totals, stacked bar, Meta count, shortcuts | PRD covers the primary controls. The app tracks brands by workspace. | Keep the five tabs. Spend the top rows on workspace, tracking and scan freshness. Show scan coverage, omit the Meta comparison until an independent count is available. |
| [Websites](images/image%20(1).png) · domain counts, Check websites, catalog flag | The [ingestion service](../lib/apify/apify-ingestion-service.ts) records a link and sometimes associates a product. | **v1** group observed website links by domain. Defer live site checks. A website link alone says nothing about whether a store sells products. |
| [Formats](images/image%20(2).png) · status matrix by video, image, carousel and collection | [Spy stats](../app/api/spy/stats/route.ts) already distinguishes video, image and carousel. | **v1** compute the matrix for this scan only. Keep Unknown. Add Collection only if the source explicitly distinguishes it. |
| [Landing pages](images/image%20(3).png) · ranked URLs and status counts | [URL normalization](../lib/url-parser.ts) handles redirects and tracking parameters. | **v1** rank destinations and let a row open matching ads. **Next** link to an existing matched product when accessible. |
| [Comparison](images/image%20(4).png) · compare brands, since last scan, six-brand PDF | [Observations](../db/schema.ts) associate an ad with a scan and tracked page. | **Next** compare two full scans of one tracked advertiser first. Later compare two brands side by side. Keep PDF in phase two. |
| [Filters](images/image%20(5).png) · wrapped chips, catalog and sort | PRD covers status, video, image and sort. | **v1** add Carousel and destination filtering. Treat Catalog as an independent attribute pending evidence. |
| [Ad rows](images/image%20(6).png) · compact bilingual copy, status, format, destination, Save and Open ad | The app stores captions, CTA, media type and links. The PRD adds direct downloads. | **v1** keep compact rows, support Arabic and French together, show destination where known and keep Download visible. Drop spend warnings. |
| [Download](images/image%20(7).png) · folder and three groups of options | Already covered by the PRD. The screenshot shows ZIP selected. | Retain all options, recommend ZIP for batches and remember the last choice. Preserve Excel and separate ad/file counts. |

## Where our app adds value

1. **From a landing page to its creatives.** Select a URL with five ads and three Winners. Inspect those five ads, narrow to the three Winners and save useful examples. Returning restores the Summary scroll position. No website visit or second scan is necessary.
2. **From a promising advertiser to tracking.** Add the current snapshot to the chosen workspace. For a tracked brand, open its dashboard. A future product shortcut should use an authorized existing product association, never trigger a scrape on panel open. The app’s [product clusters](../app/api/spy/product-cluster/route.ts) are a better starting point than rebuilding a store scraper.
3. **From a repeated visit to a change summary.** Compare archive IDs only within the same workspace, advertiser, country and equivalent full scan scope. Show “Newly observed”, “Seen in both” and “Not seen this time”. Absence alone cannot prove an ad stopped. Without a comparable baseline, show the reason. Do not retain temporary scans beyond their TTL to enable comparisons.

## Decisions to keep explicit

- **Winner means different things.** The extension uses configurable duration or copy thresholds. The [dashboard score](../lib/winner-score.ts) uses a 0–100 scale with multiple inputs and tiers. Keep the PRD badge and explain its trigger. If added later, label the second metric “Dashboard score” and use the existing calculation. Never translate tiers directly into extension badges.
- **Catalog is independent of format.** The competitor shows a video marked Catalog. Neither a carousel, a linked product nor several media files proves catalog delivery. Require a verified provider signal and persistence for tracked scans before shipping a filter. Missing evidence means unknown.
- **Internal team scope.** Skip subscriptions, trial banners, support promotions and the profit calculator. Keep alerts, store extraction, estimates and PDF reports outside v1. The screenshots do not establish Saved or Settings behavior, so retain the PRD designs.
