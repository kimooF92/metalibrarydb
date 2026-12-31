# Meta Brand Result · Chrome extension

## Connected build

Use **Load unpacked** in `chrome://extensions` and select `Chrome extension/dist-connected/`. This is a separate build from the sample panel. Reloading the sample extension will keep it offline.

The hosted app at `https://metalibrarydb.vercel.app` needs the new [API handlers](../app/api/extension/%5Boperation%5D/route.ts), [access check](../lib/extension-access.ts), [session helpers](../lib/auth.ts) and [middleware](../middleware.ts) deployed together before sign-in works. The build uses the existing app password configuration and login rate limits. No provider keys belong in Chrome. Its public manifest key pins unpacked ID `gmbadgakhnogfmibagglomgpeenhdhkf`.

Unlock with the admin password, choose a workspace and open a Meta Ad Library advertiser with a numeric `view_all_page_id`. The panel reads tracking status, ad count and the last creative scan. The dashboard link uses the website’s own sign-in. Lock clears the stored token. The 24-hour token also expires automatically.

### Phase 3 cloud scans

Deploy the [scan routes](../app/api/extension/scan/%5B%5B...parts%5D%5D/route.ts), [cloud adapter](../lib/extension-scans.ts) and [webhook](../app/api/webhooks/extension-scan/route.ts) with the above files. The server needs Upstash Redis REST URL and token, and one or more Apify API tokens. Configure `APIFY_API_TOKENS` in Vercel as a comma-separated token list, or use the supported numbered token variables. On an explicit Apify auth, billing, permission or rate-limit rejection, scan launch tries the next configured token, up to eight per request and within a 40-second total launch deadline. The token that launches a run is pinned for its polling, webhook and dataset reads. Keep the token list and order stable until active runs finish. Network errors are not retried as another launch because the first run may already have started. The webhook targets the production hostname, so use mocked tests locally. Do not use a staging actor against production callbacks.

**Start Apify scan** and **Force fresh Apify scan** can spend credits. **Load cached scan** reads the last completed snapshot. A new scan requests up to 100 active ads for the selected country, displays 25-record pages as one list, and caches results for 24 hours. Cancelling affects the workspace run. Closing the panel leaves the job running. Reopening the same advertiser resumes a pending scan. Neither tracked nor untracked scans write dashboard tracking history or initiate product extraction.

### Phase 4 manual test

Load the connected build and refresh your open Meta Ad Library tab so Chrome attaches the content script. Sign in, choose a workspace and open an advertiser. Load a recent Phase 4 snapshot or start one Apify scan. Older cached scans may lack destination and file metadata.

1. Check the status totals, then combine **Format** and **Destination**. Use **Reset filters** to return to the full list.
2. Select an Ad formats count or a landing page. Confirm that the result list contains the expected ads.
3. Match a French or English Library ID against the panel results. Check the status and format on the same card. Scroll and confirm new matching cards receive badges.
4. Download one available creative from either surface. Open Chrome Downloads to verify the actual file. A creative can disappear when its source expires.
5. Turn off Library card badges or lock the panel. Verify the overlays disappear and Meta’s controls still work.

Run these from the repository root. The tests use mock data and do not require a hosted login.

```powershell
node "Chrome extension/build.mjs" --connected
node --import tsx --test "Chrome extension/tests/api.cjs" "Chrome extension/tests/auth-integration.cjs" "Chrome extension/tests/scans.cjs" "Chrome extension/tests/enrollment.cjs" "Chrome extension/tests/cloud-routing.cjs" "Chrome extension/tests/exports.cjs"
node "Chrome extension/tests/connected.mjs"
```

## Phase 7 pilot

Use a clean Chromium profile and a staging deployment with its own database, Redis credentials and budgeted Apify token. Set `EXTENSION_PILOT_ORIGIN` on the staging server to its exact HTTPS origin. The Apify callback must be reachable at that origin. A Vercel preview without this setting cannot start extension scans. See [Vercel environment settings](https://vercel.com/docs/deployments/environments).

Build the unpacked pilot against that same origin:

```powershell
$env:EXTENSION_PILOT_ORIGIN = "https://your-staging-host.example"
node "Chrome extension/build.mjs" --connected --package
Remove-Item Env:EXTENSION_PILOT_ORIGIN
```

The staging package is written to `.release/` and can be unpacked directly. It uses the same extension ID as the standard build, so load it in a separate browser profile. New runs are capped at 100 ads and 120 actor seconds. Cloud snapshots expire after 24 hours. A ZIP can contain up to 100 MB of media.

Start with an existing snapshot. Confirm enrollment reuses it, switch workspaces to verify isolation, and compare the saved ads, downloads and Excel rows to the snapshot. Then run the [budgeted hosted gates](plan.md#release-gates) and record the version, browser version, tracking state, actor count, payload sizes and sanitized results. Keep the package within the pilot group until those gates pass.

To pause new extension scans, set `EXTENSION_SCANS_PAUSED=true` on the affected deployment and redeploy. This blocks new manual and scheduled extension starts while active scans can finish and cached snapshots remain readable. Keep the callback URL available until outstanding runs settle. Verify ordinary dashboard scans still work, then clear the flag and redeploy only after the failed gate passes. [Vercel environment variable changes](https://vercel.com/docs/environment-variables/managing-environment-variables)

## Offline preview

[Phase 1.5](implementation-phases.md#phase-15--ui-polish) is an offline UI preview. The 15 ads are synthetic. Only the sidePanel permission is requested. There is no login, advertiser detection, scraping, media download or backend access in this build.

## Try it

1. Open `chrome://extensions` and enable Developer mode.
2. Choose **Load unpacked** and select the **dist** directory inside **Chrome extension**. If it is missing, build from the repository root using the command below.
3. Open Meta Brand Result from Chrome’s Extensions menu. In Ad formats, click the **4** under **Winners** in the **Image** row. Save an ad and check Saved.
4. Under Settings, try 40 Winner days. The sample now has three Winners. Theme and sample bookmarks survive reopening. Thresholds reset when the panel reloads.
5. Try **Start Apify scan · Demo** and switch tabs during the simulation. No provider is called. In Download, change the file type and compare the media count with the Excel row count. The fixture assumes one file per ad.

## Build and test

Use the existing root repository and root dependencies. No second package install, Git initialization or development server is needed. Run from the repository root in PowerShell.

```powershell
npx.cmd tsc --noEmit
node "Chrome extension/build.mjs"
node "Chrome extension/tests/preview.mjs"
```

The build uses the esbuild version currently resolved by the root lockfile. It bundles only the two script entries and the panel CSS, then copies the HTML and manifest into `dist/`. Reload the unpacked extension after rebuilding.

The smoke test uses the root Playwright Chromium installation in a disposable browser profile. It checks the registered toolbar behavior, opens the extension panel document, exercises filters and settings, and captures both themes at 320, 340, 380 and 420 px in `.test-output/`. It does not automate Chrome's toolbar itself.
