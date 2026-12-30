# Product Requirements Document (PRD): Meta Brand Result Chrome Extension

**Version:** 1.0  
**Status:** Draft for Review  
**Design review:** [Competitor screenshots and feature decisions](competitor-alignment.md) · [Updated interaction plan](uiux.md)
**Target Distribution:** Internal / Team (Unpacked or Unlisted Chrome Web Store)  
**Backend Target:** Meta Brand Result Next.js Production App (Vercel + Supabase + Apify + Backblaze B2)

---

## 1. Executive Summary & Goals

**Mandatory cloud-only execution.** Every extension scan, landing-page extraction, validation, enrollment job, scheduled follow-up for extension-enrolled pages and retry must run in the cloud. Use Apify for ads and Firecrawl or an approved cloud equivalent for websites. Never dispatch to a local worker, desktop browser or local queue, even on failure. Preserve partial results and surface a cloud error instead. Chrome handles UI, overlays, storage and downloads only, with no local scraping.

Build a production-ready **Chrome Extension (Manifest V3)** modeled on the **AdCairn – Ad Library Scout** UX and visual design, powered directly by the **Meta Brand Result** backend infrastructure.

When a team member browses the **Meta Ad Library** (`facebook.com/ads/library/*`), the extension lets them:
1. **Authenticate securely** using the app's existing `APP_PASSWORD` (Admin-only) without storing the raw password in the browser.
2. **Check Database Status** immediately (whether the viewed Facebook Page / Brand is already in `tracked_pages` via `/api/pages/check-duplicate`).
3. **Run On-Demand Apify Scans** directly from the extension (pure Apify backend scan — no fragile DOM scraping for ad data) and stream/poll progress until ads are ready.
4. **View & Filter Results** in a clean Side Panel + inject **Winner / Scaling / Testing** status badges and **Download** buttons directly onto Meta Ad Library ad cards.
5. **Add Page to Database** (`tracked_pages`) in one click (selecting workspace/category if needed) so the page enters the automated tracking pipeline.
6. **Download Creatives & Export Data** (single ad media, bulk ZIP of videos/images, and `.xlsx` spreadsheet export) and bookmark **Saved** ads.

> **Explicit Scope Exclusions (v1):**
> - **No Spend / Sales Estimator:** Rough monthly spend, daily spend, monthly sales, and ad set count estimates are **omitted**. Only real, observed ad metrics are displayed.
> - **Phase 2 (Out of Scope for v1):** Shopify "Winning Products" store scraper, 6-hour background Competitor Alerts, and multi-brand PDF Competitor Reports.

---

## 2. Target Users & Authentication Architecture

### 2.1 User Role
- **Admin Only (`APP_PASSWORD` / dynamic DB password):** Matches the existing `appSettings.appPasswordHash` / `process.env.APP_PASSWORD` verification in `app/api/auth/login/route.ts`. `STAFF_PASSWORD` accounts are rejected (`403 Forbidden`) for extension login.

### 2.2 Secure Token Flow (Zero Raw Password Storage)
1. User opens the extension Side Panel / Popup and enters the existing **App Password**.
2. Extension sends `POST /api/extension/auth`:
   - Protected by existing Upstash distributed rate limiting (`loginRateLimiter` in `lib/ratelimit.ts`) and `checkLoginRateLimit`.
   - Verifies password against `appSettings` (`verifyPassword`) or `process.env.APP_PASSWORD` (`timingSafeEqual`).
   - Rejects staff and issues a 24-hour admin session scoped to the extension via `createSessionToken(86400, "admin", "extension")` in `lib/auth.ts`.
   - Returns `{ success: true, token, expiresAt }` in the JSON body (instead of relying solely on `HttpOnly` cookies, which Chrome Extension service workers cannot read cross-origin cleanly).
3. Extension stores `{ token, expiresAt }` in trusted `chrome.storage.local`. The API origin is fixed at build time. Never persist the raw password.
4. Extension middleware and route handlers both use `lib/extension-access.ts` to check request identity and signed admin tokens. Keep web cookies and legacy worker credentials outside this branch.
5. **Lock / Logout:**
   - Extension "Lock / Sign Out" button clears `chrome.storage.local` token immediately.
   - Any `401 Unauthorized` response from the backend clears the stored token and returns the UI to the lock screen.

---

## 3. Visual Design & UI Specification

The extension adopts a **warm, high-contrast editorial SaaS aesthetic** modeled directly on the **AdCairn** reference screenshots: soft cream/stone surfaces, crisp white elevated cards with subtle hairline borders, bold dark-charcoal primary CTAs, and semantic status pills.

[Summary reference](images/image.png) · [Ads reference](images/image%20(6).png) · [Download reference](images/image%20(7).png) · [Card badges](images/badges.png) · [Screenshot analysis](competitor-alignment.md)

### 3.1 Color System & Design Tokens (Light & Dark Mode)

| Token | Light Mode (Default) | Dark Mode | Usage |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#F7F5F0` (Warm Cream) | `#111113` | Side panel background |
| `--bg-surface` | `#FFFFFF` (Pure White) | `#1A1A1E` | Elevated cards, header, tab bar |
| `--bg-subtle` | `#F2EFE9` | `#242429` | Secondary pills, inactive toggle tracks |
| `--border-hairline` | `#E5E2DC` | `#2A2A30` | `1px` card & section dividers |
| `--text-primary` | `#18181B` | `#FAFAFA` | Headings, KPI numbers, primary labels |
| `--text-secondary` | `#6B7280` | `#A1A1AA` | Subtitles, helper copy, metadata |
| `--cta-primary-bg` | `#18181B` | `#FAFAFA` | Primary buttons (`Start scan`, `Download N files`, selected pills) |
| `--cta-primary-text` | `#FFFFFF` | `#18181B` | Text inside primary CTA buttons |
| `--status-winner` | Text `#16A34A` / Bg `#DCFCE7` / Dot `#22C55E` | Text `#4ADE80` / Bg `#14532D`/40 | Winner badge (`>= 25 days` or `>= 2 copies`) |
| `--status-scaling` | Text `#B45309` / Bg `#FEF3C7` / Dot `#D97706` | Text `#FBBF24` / Bg `#78350F`/40 | Scaling badge (`10–24 days`) |
| `--status-testing` | Text `#2563EB` / Bg `#DBEAFE` / Dot `#3B82F6` | Text `#60A5FA` / Bg `#1E3A8A`/40 | Testing badge (`< 10 days`) |

### 3.2 Typography & Spacing
- **Font Family:** `Inter` / system sans-serif (`-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`) with `tabular-nums` on all KPI counters, days-running numbers, and file counts.
- **Type Scale:**
  - App Title: `15px` SemiBold (`600`) | Subtitle/Version: `11px` Regular (`#6B7280`)
  - KPI Hero Numbers: `28px` Bold (`700`), tight tracking (`-0.02em`)
  - Section Headers: `11px` Uppercase SemiBold (`600`), letter-spacing `0.05em`
  - Body / Card Copy: `13px` Regular (`400`) | Helper/Footnote: `11.5px` Regular
- **Spacing & Radii:**
  - Side Panel width: `380px–420px` responsive, `14px` outer padding, `12px` vertical gap between cards.
  - Card radius: `12px` | Button radius: `10px` | Filter/Status pills: `9999px` (full pill).

### 3.3 Side Panel Chrome & Header Anatomy
1. **Top Header Bar:**
   - **Left:** `32×32px` rounded-square dark app icon + `"Meta Brand Result"` title + `"Ad Library Scout · v1.0.0"` subtitle.
   - **Right:** Segmented Sun/Moon theme toggle pill + `×` Close icon button.
2. **Utility & Auth Status Strip:**
   - Status row with small green indicator dot: `"Authenticated · Admin"` (or `"Locked"` when signed out).
   - **Database Status Pill (Right-aligned):**
     - If tracked: Green pill `● In Database ↗` (opens brand page in web app).
     - If untracked: Neutral pill `Not in Database` + compact `+ Add to DB` button.
3. **5-Tab Navigation Bar:**
   - Horizontal text tabs: `Summary` | `Ads` | `Download` | `Saved` | `Settings`
   - Active tab has `#18181B` text and a `2px` bottom indicator bar (or subtle pill highlight); inactive tabs use `#6B7280`.

### 3.4 Screen-by-Screen Visual Layout

- **Summary Tab:**
  - **Full-Width Primary CTA:** Solid `#18181B` button (`42px` height) with magnifier icon + `"Start Apify scan"`. During active scan, transforms into a progress bar button (`"Scanning via Apify… 14s"`).
  - **Folder / Brand Name Row:** Inline label `"Folder name for downloads"` paired with a clean white input (`border-radius: 8px`, e.g., `northwear`).
  - **4-Column KPI Breakdown Card:**
    - White card showing 4 equal columns: `All ads` (`#18181B`), `Winners` (`#16A34A`), `Scaling` (`#B45309`), `Testing` (`#2563EB`), each with a small colored dot and label underneath.
    - Directly below the numbers: a `6px`-tall **proportional segmented progress bar** (Green + Amber + Blue segments summing to 100%).
    - Footer line: `✓ 126 ads found · 98 active · 63 videos · 63 images`.
  - **Add to Database Card (when not in `tracked_pages`):**
    - Clean bordered card with Workspace dropdown (`Default Workspace`, etc.) and full-width `"Add Page to Database"` button.

- **Ads Tab:**
  - Wrapping status chips with separate format and destination selectors as defined in §4.2.
  - Compact ad cards: `80×80px` rounded media thumbnail on left (or top 16:9 preview), status pill (`• Winner · 47 days`), 2-line truncated ad copy, landing domain pill, and icon buttons for `↓ Download`, `☆ Save`, and `↗ Meta`.

- **Download Tab:**
  - **Segmented Pill Groups** inside a white card:
    - `ADS`: `All` | `Winners` | `Winners + Scaling` | `Scaling` (active pill uses solid `#18181B` fill, white text).
    - `FILES`: `Videos + Images` | `Videos` | `Images`.
    - `SAVE AS`: `Separate files` | `One ZIP file` with helper caption (`"Does your browser ask where to save every single file? Choose One ZIP file: it asks once."`).
  - **Summary & Action Footer:**
    - Key-value rows: `Ads: 126`, `Files: 63 videos · 63 images`.
    - Full-width solid `#18181B` button: `"Download 126 files"` + secondary outline button `"Export Excel (.xlsx)"`.

- **Saved & Settings Tabs:**
  - **Saved:** Same card layout as `Ads` tab, grouped or filterable by brand, with `"Clear Saved"` and `"Export Saved (.xlsx)"`.
  - **Settings:** Grouped form cards for Backend URL, Auth status + `"Lock / Sign Out"` button, Winner/Scaling/Testing day thresholds, and DOM overlay toggle switch.

### 3.5 Meta Ad Library DOM Overlay Design
Follow the [card screenshot](images/badges.png) and [badge specification](uiux.md#library-card-badges). Outline each matched card in its status color. Place status, duration, Download and Save together above Meta’s native header. Put destination and format chips on the second row. Keep the creative and native controls unobstructed.

---

## 4. Functional Requirements

### 4.1 Tab 1: Summary & On-Demand Apify Scan
- **Context Detection:** Automatically reads the active Chrome tab URL (`https://www.facebook.com/ads/library/*`), extracts `view_all_page_id` (or search query / brand name) and country filter.
- **Primary CTA — `Start Apify Scan`:**
  - Triggers an on-demand Apify scan via the backend (`POST /api/extension/scan`).
  - Displays live progress states: `Queued` → `Running Apify Actor` → `Ingesting Results` → `Complete (N ads found)` with elapsed timer and cancel/retry handling.
  - If the page was already scanned recently (e.g., within a configurable freshness window or already in `tracked_pages` with today's `creativeScans`), offers **"Load Cached Scan"** or **"Force Fresh Apify Scan"**.
- **Breakdown KPI Strip (4 Columns):**
  - **All Ads** (Black) | **Winners** (Green) | **Scaling** (Amber) | **Testing** (Blue)
  - Proportional horizontal stacked progress bar underneath (`Winners` / `Scaling` / `Testing`).
  - Metadata line: `✓ N ads found · Active vs Inactive count · Media split (Videos / Images)`.
- **Database Action Card:**
  - If page is **not** in `tracked_pages`:
    - Displays workspace selector (fetched from `/api/workspaces`) and **"Add Page to Database"** button.
    - Clicking it runs duplicate check (`/api/pages/check-duplicate`), inserts into `tracked_pages` via `addSingleUrl` / `POST /api/pages`, and persists the scanned ads into `ads` / `creativeScans` so no Apify credits are wasted re-scanning.
  - If page **is** in `tracked_pages`:
    - Shows Page Name, Workspace, Last Scanned timestamp, and **"Open in Dashboard ↗"** link.

### 4.1.1 Proposed v1 additions after screenshot review

After the tracking card, show ad formats by status, top landing pages and website domains. Selecting a count opens matching Ads. Derive these from the current scan without extra provider calls. Keep unknown destinations visible. Defer catalog and collection claims until verified, and cross-scan comparisons until comparable history is available.

### 4.2 Tab 2: Ads (Filterable List)
- Filter pills: `All`, `Winners`, `Scaling`, `Testing`, plus format (All, Video, Image, Carousel, Unknown), destination and sort (Longest Running, Most Copies, Newest). Include Unknown status when needed.
- Each ad card displays:
  - Status badge (`• Winner · 47 days`, `• Scaling · 17 days`, `• Testing · 4 days`)
  - Media thumbnail (proxied via `/api/spy/image-proxy` or B2 URL if persisted)
  - Ad copy preview (truncated to 2 lines), CTA, landing domain, and copy count
  - Quick actions: **Download**, **Save/Bookmark**, and **Open Ad in Meta Library ↗**.

### 4.3 Meta Ad Library DOM Overlay (Content Script)
- On a completed or cached scan, match visible cards by exact archive ID in the current advertiser context. Render one two-row header per matched card. Keep unmatched cards unchanged.
- Download counts represent distinct eligible files. Save state and classification must agree with the side panel. Hide unverified attributes and omit spend-related chips.
- Uses a `MutationObserver` (debounced) to badge new cards as the user scrolls Meta Ad Library infinite scroll, without making extra API calls.

### 4.4 Tab 3: Download (Bulk Media & Excel Export)
- **Folder Name Input:** Defaults to sanitized brand/page name (e.g., `northwear`), saved under `Downloads/MetaBrandResult/<folder>/`.
- **Filter Controls (Matching Reference UI):**
  - **ADS:** `All` | `Winners` | `Winners + Scaling` | `Scaling`
  - **FILES:** `Videos + Images` | `Videos` | `Images`
  - **SAVE AS:** `Separate files` | `One ZIP file` (using client-side streaming ZIP via `fflate` or `JSZip` to avoid multiple browser "Save As" prompts).
- **Excel Export (`Export .xlsx`):**
  - Generates `<brand>_ads.xlsx` (using `xlsx`, already in `package.json`) with columns:
    `Ad ID`, `Status (Winner/Scaling/Testing)`, `Days Running`, `Copies`, `Start Date`, `Is Active`, `Media Type`, `Ad Text`, `Landing URL`, `Ad Library Link`, `Media URL`.
- **Action Button:** `Download N files` with progress bar and completion summary.

### 4.5 Tab 4: Saved
- Stores bookmarked ads (synced to `chrome.storage.local` + optional backend sync if page is in DB).
- Allows filtering by brand/status, downloading saved creatives, or exporting saved ads to `.xlsx`.

### 4.6 Tab 5: Settings
- **Backend URL:** Production Vercel by default. Development builds may select approved hosted staging only.
- **Authentication:** Current role (`Admin`), token expiration date, and **Sign Out / Lock Extension** button.
- **Classification Thresholds (Configurable, with defaults matching AdCairn):**
  - Winner: `>= 25` days OR `>= 2` copies
  - Scaling: `10–24` days
  - Testing: `< 10` days
- **Overlay Toggle:** Enable/disable Meta Ad Library DOM badges.

---

## 5. Backend API & Infrastructure Integration

All new endpoints MUST comply with `AGENTS.md` egress, projection, and security rules (explicit column projections, no `SELECT *`, no heavy `raw_extract` in list responses, Upstash rate limiting).

### 5.1 New & Updated Endpoints

| Endpoint | Method | Purpose | Auth |
| :--- | :--- | :--- | :--- |
| `/api/extension/auth` | `POST` | Validates `APP_PASSWORD` (Admin only), returns signed Bearer `token` + `expiresAt`. Rate-limited via `loginRateLimiter`. | Public (rate-limited) |
| `/api/extension/page-status` | `GET` | Accepts `?pageId=...&url=...`. Checks `trackedPages` (lean projection: `id, displayName, pageId, status, workspaceId, lastSuccessAt, currentResults`) and latest `creativeScans` status. | Admin Bearer |
| `/api/extension/scan` | `POST` | Accepts `{ workspaceId, pageId, url, country, forceRefresh }` and Idempotency-Key. The dedicated cloud-only adapter caches normalized results in Upstash Redis for 24 hours for both tracked and untracked advertisers. | Admin Bearer (`scanRateLimiter`) |
| `/api/extension/scan/[scanId]` | `GET` | Polls scan progress (`queued` / `running` / `succeeded` / `failed`) and returns lean projected ad list (`adArchiveId`, `pageName`, `startDate`, `daysRunning`, `copiesCount`, `isActive`, `mediaType`, `mediaUrl`, `thumbnailUrl`, `captionPrefix`, `landingUrl`). | Admin Bearer |
| `/api/extension/add-page` | `POST` | Runs duplicate check, creates `trackedPages` row (`addSingleUrl` / `POST /api/pages`) in chosen `workspaceId`, and if `scanId` is provided from an ephemeral scan, persists those ads into `ads` & `creativeScans` immediately. | Admin Bearer |

### 5.2 Database & Egress Safeguards
- **Lean Projections:** `/api/extension/scan/[scanId]` truncates ad `caption` in SQL/service to `240` chars for list views (full text only if requested or on `.xlsx` export) and never returns `rawExtract` or `rawHtml`.
- **Upstash Redis Caching:** Ephemeral scans (for pages not yet added to `tracked_pages`) live in Upstash Redis with a 24-hour TTL so Postgres disk (`500 MB` limit) is never bloated by one-off lookups.
- **Media Downloads:** Download URLs use existing `/api/spy/b2-media` or `/api/spy/image-proxy` when needed to bypass CORS/expired FB CDN tokens.

---

## 6. Chrome Extension Technical Architecture

### 6.1 Tech Stack
- **Manifest:** Chrome Extension Manifest V3 (`manifest_version: 3`)
- **Build Tool:** Shared repository esbuild + TypeScript + React 19, with extension-scoped CSS. Use only the root dependency installation and Git repository.
- **Permissions:**
  - `sidePanel`, `storage`, `downloads`, `activeTab`, `tabs`
  - `host_permissions`: `https://www.facebook.com/ads/library/*`, `https://<your-vercel-domain>/*`

### 6.2 Directory Structure (see [implementation phases](implementation-phases.md))
```text
Chrome extension/
├── manifest.json
├── src/
│   ├── background/
│   │   └── service-worker.ts      # Auth token management, API proxy, download manager
│   ├── content/
│   │   ├── meta-ad-library.ts     # URL/pageId detection + MutationObserver DOM overlay
│   │   └── overlay.css            # Scoped badge & download pill styles
│   ├── sidepanel/
│   │   ├── App.tsx                # Auth gate + 5-tab shell + theme provider
│   │   ├── components/
│   │   │   ├── Header.tsx
│   │   │   ├── SummaryTab.tsx     # Apify scan trigger, KPI strip, Add to DB card
│   │   │   ├── AdsTab.tsx         # Filterable ad cards
│   │   │   ├── DownloadTab.tsx    # ZIP & XLSX exporter
│   │   │   ├── SavedTab.tsx       # Bookmarked ads
│   │   │   └── SettingsTab.tsx    # Thresholds, backend URL, lock/logout
│   │   └── lib/
│   │       ├── api-client.ts      # Typed fetch wrapper with Bearer token & 401 handling
│   │       ├── classifier.ts      # Winner / Scaling / Testing rules
│   │       └── exporter.ts        # Client-side ZIP (fflate) & Excel (xlsx) builder
```

---

## 7. Non-Functional Requirements & Edge Cases

1. **Performance:** Content script `MutationObserver` must be debounced (`>= 200ms`) and use `WeakSet` / `data-mbr-badged` attributes so scrolling 500+ ads in Meta Ad Library stays at 60fps.
2. **Error Handling:**
   - Apify actor failure/timeout surfaces a clear retry button with the error reason (`rate_limited`, `timeout`, `no_ads_found`).
   - Meta Ad Library URL without a `view_all_page_id` (e.g., keyword search) prompts the user to open a specific advertiser's page or select a page from the current results to scan.
3. **Security:**
   - No `APP_PASSWORD` stored in `chrome.storage.local` or `localStorage`.
   - Strict `manifest.json` CSP; no `eval` or remote script execution.
   - All API requests over HTTPS with `Authorization: Bearer <signed_session_token>`.

---

## 8. Milestones & Delivery Plan

| Phase | Deliverable | Key Acceptance Criteria |
| :--- | :--- | :--- |
| **M1: Backend Extension API** | `/api/extension/auth`, `page-status`, `scan`, `add-page` + Bearer token support in `lib/api-guard.ts` | Admin `APP_PASSWORD` exchanges for signed Bearer token; `STAFF_PASSWORD` rejected (`403`); ephemeral Apify scan caches in Redis and persists on `add-page`. |
| **M2: Extension Shell & Auth** | MV3 scaffold, Side Panel, Login/Lock screen, Settings tab | User can log in with `APP_PASSWORD`, toggle Light/Dark mode, and see live `In Database` / `Not in Database` status for any Meta Ad Library page. |
| **M3: On-Demand Scan & Overlay** | Summary tab, Ads tab, Meta Ad Library DOM overlay | Clicking `Start Apify Scan` streams progress, renders Winner/Scaling/Testing KPIs, and injects matching badges + Download pills onto Meta Ad Library cards. |
| **M4: Add to DB, ZIP & Excel** | One-click `Add to Database`, ZIP bulk download, `.xlsx` export, Saved tab | New page added to `tracked_pages` with scanned ads persisted; bulk ZIP and `.xlsx` export match Summary counts. |
