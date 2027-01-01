# Redis and QStash Audit

**Scope:** Redis and QStash usage across the application, workers, API routes, and GitHub Actions workflows.

**Audit status:** Static code review and focused local tests. No production Redis commands or QStash jobs were sent.

## High-priority findings

### 1. Transcription webhook can accept unsigned requests when QStash configuration is incomplete

In production, `POST /api/qstash/transcribe-ad` skips signature verification if `QSTASH_TOKEN` is absent, even if signing keys are missing. The middleware lets `/api/qstash/` requests through, so this handler is responsible for verifying requests. Require a valid QStash signature on the HTTP route and keep direct handler calls internal.

Evidence: [transcribe-ad route](app/api/qstash/transcribe-ad/route.ts#L131), [middleware](middleware.ts#L66).

### 2. Transcript GET does not enforce workspace authorization

The route resolves the active workspace, but the Redis cache lookup and database query use only `adId`. The workspace is not checked before returning a transcript. The cache key also leaves out `mediaHash` and model version, so it can serve a transcript for an older version of the ad media. Authorize the ad against the active workspace before either lookup and scope cache keys to the transcript identity.

Evidence: [transcription jobs route](app/api/spy/ads/[id]/transcription-jobs/route.ts#L32), [transcription request identity](app/api/spy/ads/[id]/transcription-jobs/route.ts#L136).

### 3. Transcription requests can remain stuck in processing

If Redis is unavailable, lock acquisition returns `unavailable`. The route responds with `202 processing`, the same response used when another request holds the lock, before confirming that a job exists. Separately, once the database row is `processing`, a message that never reaches the handler leaves subsequent requests reporting that existing state indefinitely. Distinguish lock contention from Redis failure and add stale-job recovery.

Evidence: [lock and enqueue flow](app/api/spy/ads/[id]/transcription-jobs/route.ts#L163), [lock implementation](lib/cache-service.ts#L412).

### 4. Deferred scan ingestion can be marked complete before processing finishes

When a scan is sent to QStash, the worker marks its queue row complete once publishing succeeds. The app does not reconcile that state through a QStash delivery-failure callback. The ingestion handler checks existing observations and then inserts missing rows, but the schema has no unique constraint on `(creative_scan_id, ad_id)`. Retries can therefore race and insert duplicates. Older deliveries can also overwrite newer page timestamps. Finalize queue state after ingestion commits, make observation writes idempotent, and prevent stale deliveries from replacing newer timestamps.

Evidence: [creative scan completion](worker/repositories/creative-scan-repo.ts#L17), [batch ingestion handler](app/api/qstash/ingest-scan-batch/route.ts#L180), [observation schema](db/schema.ts#L323), [QStash failure callbacks](https://upstash.com/docs/qstash/features/callbacks).

### 5. Product scrape enqueue failures can leave pending products without a fallback

Product ingest starts `enqueueProductScrape` without awaiting its result. The publisher reports many failures as `{ success: false }` instead of throwing, so the rejection handler misses cases such as QStash quota exhaustion. The product can remain pending without an immediate retry or fallback. Await and handle the enqueue result, then retain failed jobs for retry.

Evidence: [product ingest](lib/product-ingest.ts#L464), [QStash publisher](lib/qstash.ts#L169).

## Additional findings

### 6. The example QStash URL produces a duplicated API path

The example sets `QSTASH_URL` to `https://qstash.upstash.io/v2`. The installed SDK appends its own `/v2`, producing `/v2/v2/publish/...`. A local mock of the SDK request confirmed the duplicated path. The checked-in local environment did not match the example. Use the region URL expected by the SDK and verify the resulting request path in configuration tests.

Evidence: [example environment](.env.example#L33), [QStash client](lib/qstash.ts#L11), [regional URL documentation](https://upstash.com/docs/qstash/howto/multi-region).

### 7. Product scrape deduplication lowercases case-sensitive URLs

`getDeduplicationId` lowercases the complete key. Distinct paths such as `/SKU` and `/sku` therefore get the same ID and can suppress one another during QStash's deduplication window. Normalize only URL components known to be case-insensitive.

Evidence: [deduplication helper](lib/qstash.ts#L94), [QStash deduplication documentation](https://upstash.com/docs/qstash/features/deduplication).

### 8. Cron dispatch failures can be acknowledged as successful deliveries

The cron route returns HTTP 200 even when a GitHub Actions dispatch has no token, returns an error, or fails at the network layer. QStash treats that response as delivered and will not retry the missed dispatch. Propagate dispatch failure in the response while accounting for already-successful workflow dispatches to prevent duplicates.

Evidence: [cron dispatch route](app/api/cron/trigger-workers/route.ts#L110), [QStash retry documentation](https://upstash.com/docs/qstash/features/retry).

### 9. Redis scan counters issue writes while both limits are disabled

`checkRateCaps` bypasses Redis when both configured limits are disabled. `recordSuccessfulScan` still sends four commands per scan: two increments and two expirations. Skip counter writes when neither limit is active.

When limits are enabled, the worker checks a counter before scanning and increments it after success. Concurrent workers can pass the same check before either records its scan, exceeding the configured cap. Reserve capacity atomically before dispatch.

Evidence: [worker throttle](worker/throttle.ts#L28), [Redis command billing](https://upstash.com/docs/redis/overall/billing).

### 10. GitHub Actions does not enable QStash scan ingestion

The crawler sends scan ingestion to QStash only when `WORKER_USE_QSTASH=true`. The checked-in workflows provide QStash credentials but do not set that flag, so these jobs ingest directly in process. Leave this disabled until QStash delivery has reliable completion and retry handling.

Evidence: [crawler gate](worker/scanners/ad-spy-crawler.ts#L399), [spy worker workflow](.github/workflows/spy-worker.yml#L60).

## Verification

Focused QStash utility, batch-ingestion, rate-limit, and transcription tests passed with zero failures. Local mocks verified the duplicated QStash path, case-colliding deduplication IDs, and four Redis counter commands when scan caps are disabled. Live service delivery and deployed configuration were not verified. TestSprite CLI was unavailable. No source code or runtime configuration was changed as part of this audit.
