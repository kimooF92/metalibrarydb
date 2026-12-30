# Extension API contract

Proposed v1 · [Architecture](architecture.md) · Base path `/api/extension`. Names below are relative. This is a design contract, not a list of deployed endpoints.

The connected broker sends X-Extension-Id on each call. POST and preflight require the pinned extension Origin. All operations except login and preflight require an extension-scoped admin token. Page status returns lastCreativeScan and a relative dashboardPath for tracked pages, plus activeScanId, cachedScan and scansAvailable. Phase 3 implements the scan routes below. Enrollment, downloads and exports remain planned.

## Common rules

All extension jobs are cloud-only by server policy. Reject client runner overrides with 400. If no approved cloud provider or deployed queue is available, return 503 with code `cloud_unavailable` before dispatch. For jobs already accepted, expose failures through job status and preserve completed items. Never return a local fallback or enqueue one.

JSON over HTTPS. Use signed admin Bearer on every call except auth and preflight. Match the extension origin exactly, vary by Origin and allow only required methods and headers. Origin checks supplement authentication. Set private responses to no-store. IDs are opaque strings, including large numeric Meta IDs. All times are ISO UTC. Require a valid workspace on every scoped operation and bind each scan ID to its original context.

| Method and path | Request | Success |
| --- | --- | --- |
| POST auth | password | 200 success, token, expiresAt |
| GET workspaces | none | 200 items with id and name only |
| GET page-status | workspaceId, pageId, country, url | 200 tracked, page or null, activeScanId or null, cachedScan or null |
| POST scan | workspaceId, pageId, country, url, forceRefresh | 202 scanId, status, reused, startedAt or 200 cached snapshot handle |
| GET scan/{scanId} | workspaceId | 200 status, phase, startedAt, retryAfterMs, optional result or error |
| GET scan/{scanId}/ads | workspaceId, cursor (offset multiple of 25) | 200 up to 25 items, nextCursor or null |
| POST scan/{scanId}/cancel | workspaceId query parameter | 200 current provider state with cancelRequested or terminal status |
| POST add-page | workspaceId, pageId, url, country, optional scanId | 200 existing or 201 created with trackedPageId, dashboardPath, importStatus |
| POST export | workspaceId, bounded list of scanId and archive ID pairs, lean | 200 rows and explicit unavailable IDs |
| GET scan/{scanId}/media | workspaceId, adArchiveId, asset (index 0–7) | 200 approved Meta CDN URL and filename, or 410 for expired media |

Workspace, results, cancellation, export and media routes are proposed additions to the PRD. Wrap existing services to keep extension credentials scoped. Validate canonical Facebook Library host, path and page ID against the request. Reject mismatches. Avoid credentials and third-party media URLs in query strings.

## State and projection

- Page fields are id, displayName, pageId, status, workspaceId, lastSuccessAt, currentResults and relative dashboardPath. Cached metadata includes scanId, capturedAt, expiresAt, country and coverage.
- Status moves from queued to running to succeeded, failed or cancelled. Running phase distinguishes actor and ingesting. Only acknowledge cancellation after confirmation. Cancel applies to the workspace run. Closing the panel detaches without cancelling. Ingestion returns 409 on a cancellation request.
- Result includes totalAds, capturedAt, coverage (full or capped) and expiresAt. Fetch up to four pages of 25 from that immutable snapshot. Deduplicate by archive ID. Keep totals provisional until the final page. Never mix scans.
- Each ad carries adArchiveId, pageId, pageName, startDate, daysRunning, copiesCount, isActive, mediaType, thumbnailUrl, captionPrefix, cta, landingUrl, libraryUrl and assets with assetId and kind. Clip caption to 240 characters at source. Resolve actual media on demand. Unknown facts stay null. Derive days at capture using observed dates, never extend inactive ads through today. Validate copy semantics with provider fixtures.
- Export only explicitly selected IDs in bounded chunks. Full text is export-only. Lean mode skips all optional enrichment. Write IDs and untrusted text as literal spreadsheet strings. For expired Saved items use retained fields and disclose missing text or links before export.

## Proposed v1 insight fields

Extend the paged ads response for both scan paths. No new requests are needed for [Summary drill-down](uiux.md).

| Field | Contract |
| --- | --- |
| mediaType | One ad format from video, image, carousel or unknown. Asset kinds are counted separately for downloads. |
| destinationKind | website, messenger, other or unknown. Use explicit destination evidence or a validated resolved link. Recognize Messenger hosts and paths before general websites. Never infer from caption language. |
| landingPageKey | Nullable normalized external website URL for grouping. Drop tracking parameters and fragments, preserve product identifiers and keep the original landingUrl separate. Derive the display domain from the key. |

For example, a recognized Messenger link yields messenger and a null landingPageKey. A missing link with no other evidence yields unknown. A valid external shop URL yields website even when product matching is unavailable. Never imply store verification. Do not expose catalog membership or collection format until supported by reliable source fields.

## Retries and failures

Require an Idempotency-Key on scan and add-page. Bind it to workspace and request digest. Replay the same outcome for the same payload, reject changed payloads with 409. Distinct keys still share active jobs. Validate imports before writing. Return importStatus of none, complete or retryable with a stable receipt. A retry resumes missing work.

For Apify launch only, retry the next configured token on explicit 401, 402, 403 or 429 responses, up to eight tokens within a 40-second total deadline. Do not retry a timeout or network error because the actor may already have launched. Pin the successful token index on the scan job for all later status, cancel and dataset requests; never switch accounts for an existing run.

Return an error object with code, safe message, retryable and optional retryAfterMs. Use 400 for invalid context, 401 for invalid credentials or expired sessions, 403 for staff or denied workspace, 404 for unknown handles, 409 for conflicts, 410 for expired snapshots, 429 with Retry-After for throttling and 503 for unavailable providers. Apply login and scan limits before costly work. Start polling at 3 seconds, back off to 15 seconds with jitter and honor longer server delays. Retry reads at most three times before offering manual reconnect. Zero ads is a successful empty snapshot. Never silently convert provider failures into empty results.
