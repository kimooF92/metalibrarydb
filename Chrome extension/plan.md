# Extension delivery and acceptance plan

Draft backlog · [PRD](extension%20PRD.md) · [Architecture](architecture.md) · [API](api.md) · [UI/UX](uiux.md)

Follow the [implementation phases](implementation-phases.md) in order. M1–M4 below are work package IDs from the PRD. The first phase isolates the browser build and fixture UI so the team can test the panel before connecting any services.

## Decisions before implementation

| Question | Proposed starting point | Evidence needed |
| --- | --- | --- |
| What qualifies as fresh? | Same workspace, page, country and full scope within 24 hours, bounded by actual expiry | Compare tracked retention and Redis capacity with representative snapshots |
| Can tracked runs honor country and full scope? | Reject unsupported combinations before launch | Inspect actor input and compare returned page IDs, limits and country with fixture |
| How are duplicate creatives shared? | Preserve global archive identity and workspace-specific observations | Exercise the same advertiser in two workspaces without moving ownership |
| What survives an expired scan? | Keep local Saved previews and clearly mark partial exports | Confirm whether the team needs full offline copy retention |
| What can be shipped safely? | Approved backend and extension IDs, unpacked pilot first | Record minimum tested Chrome version, ZIP byte limit, Redis budget and actor cap |

## Work packages

| ID | Deliverable | Exit check |
| --- | --- | --- |
| P1.5 | [Five-tab UI polish](implementation-phases.md#phase-15--ui-polish) before connecting services | Complete the offline interaction and responsive checks in the phase checklist |
| M1.1 | Extension auth, middleware, origin checks and rate limits | Admin succeeds, staff fails, web sessions and workers retain existing behavior |
| M1.2 | Workspace selector API and scoped page status | Same advertiser can be tracked in A and absent in B |
| M1.3 | Job reservation, strict Apify dispatch, temporary cache and reconciliation | Two simultaneous starts create one run. Untracked completion creates no tracking rows |
| M1.4 | Projected results, cancellation and promotion service | Replayed events and duplicate adds produce one logical import |
| M2.1 | MV3 build, trusted broker, lock screen and Settings | Reload, expiry and lock tests pass without exposing credentials |
| M2.2 | Active tab context, status strip and responsive shell | Switching advertiser during a slow lookup never displays the old result |
| M3.1 | Summary, progress, cache choices, classifier and Ads | Shared fixture matches all totals across pagination and threshold changes |
| M3.2 | [Two-row Library card headers](uiux.md#library-card-badges), status outlines and per-card downloads | Pass the card checks below. Connect Save when M4.2 lands |
| M3.3 | [Screenshot additions](competitor-alignment.md) · normalize destinations, build format matrix and rank URLs and domains | Every count opens the matching Ads set without a new request |
| M3.4 | Compact multilingual rows and navigation | Mixed Arabic and French text, chips and actions fit at 320 px. Back restores focus and scroll |
| M4.1 | Workspace enrollment and import recovery UI | One click imports the selected snapshot. Retry adds no actor charge |
| M4.2 | Saved, bounded media jobs, ZIP and Excel | Files, workbook and failure summaries match the fixture below |
| M4.3 | Internal release package and recovery notes | Clean-profile pilot passes all gates and can be disabled independently |

## Repeatable acceptance fixture

Use synthetic data with a fixed capture time. Split the six rows across two pages and repeat A at the page boundary to test deduplication.

| ID | Days | Copies | Assets | Default label |
| --- | ---: | ---: | --- | --- |
| A | 25 | 1 | video + image | Winner |
| B | 4 | 2 | video | Winner |
| C | 24 | 1 | image | Scaling |
| D | 10 | 1 | none | Scaling |
| E | 9 | 1 | image | Testing |
| F | 0 | 1 | video | Testing |

Expect six unique ads, two per class, three videos and three images. Winners + Scaling yields four workbook rows and four files. Videos only keeps four workbook rows and downloads two files. Saving A and D yields two rows and two assets. Raise Winner days to 26 and A moves to Scaling while B stays Winner. Test a seventh record with unknown days separately.

## Screenshot acceptance checks

1. Reproduce the [format example](images/image%20(2).png) with eight videos split 3/3/2 and seven images split 4/2/1. Expect 15 unique ads and 7/5/3 status totals. Choose Image × Winner and verify exactly four IDs. Change thresholds and verify the matrix and filters agree again.
2. Give fourteen ads the same website domain and one a Messenger link. Use five variants of one product URL differing only by tracking tags. Expect one five-ad row. Keep two different product IDs separate. Replace Messenger with a missing link and verify Unknown instead of Website.
3. Add a carousel containing one image and one video. Expect one additional ad, two downloadable files and one Excel row. Do not infer Catalog. Test duplicate IDs across cursor pages and verify no additional backend traffic from filtering.

## Phase 4 card checks

1. Recreate the [three French cards](images/badges.png) in an isolated DOM fixture with synthetic scan results. Expect a 304-day Messenger video with three eligible assets and 40- and 71-day website videos with one each. Verify three green outlines, three correct destination chips, one Download (3) and two Download controls. Keep Catalog hidden without evidence.
2. Add Scaling, Testing, copy-based Winner, unknown duration, no-media, unmatched and ambiguous cards. Verify identical panel and card statuses. Test a carousel with three files and one ad ID. Changing thresholds must update already mounted cards.
3. Exercise keyboard access, narrow columns, zoom, nested card links and native menus. Clicking a download must resolve only that card’s allowed assets. With M4.2, save twice across panel and card and check both states agree.
4. Scroll through 500 cards, reuse a node for a new ID, then toggle overlays, navigate and lock. Assert no duplicate or stale headers, leftover outlines, blocked native controls, new scan jobs or network traffic from scrolling.

## Follow-up backlog after v1

Prioritize a workspace-safe Open product shortcut for existing matches, then Since last scan for comparable tracked scans. Validate catalog and collection fields before enabling filters. Consider two-brand comparisons after the single-brand baseline works. Keep automatic site checks, PDF generation and the store scraper out of the release gates.

## Release gates

- **Cloud-only gate, mandatory before release.** Test tracked and temporary scans, Add to DB with and without a snapshot, scheduled follow-ups, automatic product extraction, refresh and callback replay. Simulate missing Apify credentials, an existing local run, disabled cloud jobs, Firecrawl timeout, geo-blocked HTTP 403 and foreign currency. Assert zero local worker dispatches, zero local-claimable queue entries and zero browser scraping attempts. Repeat after job restart. Confirm bounded cloud retries or explicit failure with partial results retained.

- **Contract tests** use mocked providers first. Exercise invalid origins, staff tokens, expired sessions, raw secret rejection, wrong-workspace handles, URL mismatch, 429 delays, provider downtime and repeated callbacks. Verify no fallback to local.
- **Integration tests** simulate worker suspension, dropped callbacks, ambiguous launch, actor failure, cancellation racing success, cache expiry and interrupted import. Assert no duplicate charges or observations. Check payload projections and Redis expiry without querying production logs.
- **Browser tests** load the unpacked build in a clean profile. Exercise keyword search, back/forward, country changes, two tabs and panel reopen. Profile 500 cards against the 60 fps target. Capture both themes at 320, 380 and 420 px. Check keyboard navigation, contrast and zoom.
- **Export tests** inspect ZIP entries and reopen Excel. Verify eleven headers, full text when available, long IDs, formula-like captions, duplicate filenames, expired links, partial failures, storage limits and interrupted downloads.
- **Pilot** run one budgeted staging scan per tracking path after fixture tests pass. Record build ID, sanitized evidence, actor count, payload sizes and pass/fail per gate. Block rollout on leaked data, inaccurate totals, duplicate charges or lost imports.
- **Rollback** disable new extension starts server-side, allow outstanding ingestion to settle, disable the unpacked build and preserve tracked data. Confirm ordinary dashboard scans still work. Re-enable only after replaying the failed gate.

The [phase 1 preview](README.md) covers the offline UI subset. Hosted integration, production data and release checks remain pending.
