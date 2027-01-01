# Chrome extension implementation phases

This is the build order. [Plan](plan.md) holds the M1–M4 work packages, test data and release gates. [UI/UX](uiux.md) defines the five tabs. [Architecture](architecture.md) and [API](api.md) define trust boundaries and contracts.

All browser files, tests, documentation and build output belong in `Chrome extension/`. Load `dist/` for offline preview or `dist-connected/` for authenticated access. Server changes from phase 2 onward belong to the existing hosted Next.js application. Never package server secrets, documentation or competitor screenshots.

**Cloud only, throughout.** Chrome presents data and handles user interactions. Apify runs scans and hosted tools such as Firecrawl extract landing pages. No desktop scraper, local worker, local queue, or fallback to one. This also applies to imports, scheduled scans, callbacks, errors and retries. If cloud routing cannot be guaranteed, stop the job.

| Phase | User outcome | Work packages | Completion check |
| --- | --- | --- | --- |
| 1 · Unpacked preview | Open the side panel and explore a clearly labeled sample advertiser | M2.1 shell, M3.1 fixture | Chrome loads MV3, keyboard navigation and both themes work, counts reconcile, zero network access |
| 1.5 · UI polish | Try the full five-tab workflow with simulated scan progress and downloadable file counts | [Preview checklist](#phase-15--ui-polish) | All tabs fit 320–420 px, both themes work, and no interaction calls a provider |
| 2 · Admin and context | Unlock, select workspace and see whether the current advertiser is tracked | M1.1–2, M2.1–2 | Staff denied, expiry clears state, switching tabs cannot reveal stale results, keywords prompt for an advertiser |
| 3 · Cloud scans | Load a matching snapshot or start one Apify job and return to it after reopening Chrome | M1.3–4 scan paths, M3.1 | Two starts share one run, temporary results expire at 24 h, no tracking writes for untracked scans, provider failure stays in cloud |
| 4 · Ad research | Filter live Ads, inspect counts and add [two-row card badges](uiux.md#library-card-badges) with per-card downloads | M3.2–4 | Counts match unique archive IDs. Recycled cards stay correct over 500 cards with no scroll requests |
| 5 · Landing pages and tracking | Group URLs, reuse existing products and enroll a brand with the current scan | M1.4 import, M4.1 | Duplicate add or import retry costs no second scan. Verify cloud-only scheduling before enabling enrollment |
| 6 · Saved and exports | Save by workspace and download separate files, ZIP or Excel | M4.2 | Fixture counts, unavailable assets, literal spreadsheet values and interrupted downloads pass [acceptance tests](plan.md) |
| 7 · Pilot | Install a versioned team package against the hosted backend | M4.3 | All [release gates](plan.md#release-gates) pass, including failure injection, permission review and rollback |

## Phase 1 complete · [Load the preview](README.md)

- [x] Build a self-contained extension with a toolbar action and a side panel.
- [x] Show the 15-ad sample from the [screenshots](competitor-alignment.md). Derive KPIs, format counts and drill-downs from the same records.
- [x] Exercise Summary, Ads, Download, Saved and Settings with sample data. Mark deferred capabilities clearly. Never request a production password.
- [x] Check the built package, TypeScript, navigation, narrow layout and absence of network requests.

## Phase 1.5 · UI polish

**Complete for the offline preview.** TypeScript and the unpacked Chromium smoke test passed. All five tabs fit the four target widths in both themes. The test covers tab switching during demo progress, cancellation, bookmark persistence, filtering, sorting, download counts and threshold validation. TestSprite was unavailable.

Keep the existing five tabs. Compare density at 340 px against the agreed preview design. This phase is independent of admin credentials and cloud access.

| Surface | Acceptance criteria |
| --- | --- |
| Shared | Compact brand header, theme selector, segmented keyboard navigation, visible preview disclosure and clear focus states |
| Summary | Four KPI columns at 320 px and above, simulated scan with progress, cancel and completion, shared folder, interactive format and landing page counts |
| Ads | Advertiser scope, status and format filters, sorting, readable mixed-language copy and a useful empty state |
| Download | Preview selections for ads, media and packaging. Show ad and file counts separately. Do not offer a fake download |
| Saved | Reflect bookmarks immediately, show a count, support removal and provide a path back to Ads |
| Settings | Explain sample mode, expose theme controls and validate threshold changes with confirmation and reset |

Test all tabs at 320, 340, 380 and 420 px in both themes. Verify that switching tabs during the simulation retains progress, cancellation preserves the last result, and no remote requests occur. Real authentication and tracking status start in phase 2. Live Apify starts in phase 3.

## Phase 2 · Admin and context

Implemented and tested with mocked API, database responses and tab events. Hosted deployment and real advertiser verification remain pending. See [connected build](README.md#connected-build). Verify extension ID, password exchange, active tab changes, workspace isolation and dashboard links on the hosted app before enabling paid scans.

## Phase 3 · Cloud scans

Implemented locally in the connected build. The [cloud adapter](../lib/extension-scans.ts) bypasses the dashboard dispatcher for both tracking states. New jobs have a 400-record cap, a 120-second actor timeout and a 24-hour Redis snapshot. A completed snapshot remains available when a forced refresh fails. Review [setup and tests](README.md#phase-3-cloud-scans).

Hosted checks still needed include Redis transaction behavior, callback delivery with the panel closed, country coverage and a budgeted actor run for each tracking state. No dashboard ingestion, product scraping or persistent enrollment is part of this phase.

## Phase 4 · Ad research

The connected v0.4.0 build includes format and destination filters, sorting, landing page groups, Library card badges and individual creative downloads. The local Chromium fixture covers French and English card labels, card reuse, 500 added cards with zero API requests, the badge toggle and the download handoff. Live Meta markup and media delivery still need manual verification. See the [manual test steps](README.md#phase-4-manual-test).

## Phase 5 · Product matching and brand enrollment

The connected Summary tab can explicitly look up existing products for completed scan landing pages. The lookup uses the project's URL normalization and exact URL matches, limits results to the selected workspace and successful products, projects only small display fields, and caches results for five minutes. It starts no website scrape. Exact matching can leave older or differently normalized product URLs unmatched.

The connected build can enroll a brand and import its completed snapshot into dashboard history. The import reuses captured ads and does not launch another Apify run. Enrollment can opt into daily cloud scans, with at most two scheduled starts per UTC day across the app. Enrolled brands use cloud routing for dashboard scan requests and are excluded from desktop queue claims.

The connected Chromium fixture and offline API tests cover enrollment, import retries, and cloud routing. Hosted enrollment, webhook delivery, and cron behavior still need verification. On-demand Firecrawl extraction remains pending.

## Phase 6 · Saved ads and exports

The connected build saves up to 100 ads per workspace in Chrome. Bookmarks sync between the panel and Library cards and remain available offline after unlocking. Separate downloads report completed, failed, and skipped files. ZIP exports are limited to 100 MB of media per archive. Excel exports include one row per selected ad, including ads without media. Expired snapshots fall back to saved previews and omit unavailable links.

The export endpoint reads only selected ads from Redis and uses no provider or database calls. Deploy the updated endpoint with the extension before testing full captions and media on the hosted app. Older snapshots still export preview text.

## Phase 7 · Pilot preparation

The connected build supports a dedicated staging origin and produces a versioned unpacked package. The server can pause new extension scans while accepting callbacks for active runs. Follow the [pilot runbook](README.md#phase-7-pilot) before issuing the team package. Hosted deployment and live release gates must pass before rollout.

## Decisions before connecting services

1. Confirm the hosted API origin and stable extension ID for phase 2. Keep the preview separate from authenticated storage. Production builds must exclude fixtures.
2. Before phase 3, verify that tracked scans can honor country and coverage, fix silent local fallback and prevent automatic product jobs from reaching the existing desktop queue.
3. Before phase 5, check whether cloud-only routing can survive enrollment and scheduler restarts. Treat on-demand Firecrawl extraction as a separate, explicit action with a unique URL count and cost limit. Keep it disabled until its budget, provider failure handling and temporary retention are defined. No automatic website requests on panel open.
4. Keep product insights within Summary for now. A sixth Products tab, cross-brand comparisons and PDF reports remain separate scope decisions.
