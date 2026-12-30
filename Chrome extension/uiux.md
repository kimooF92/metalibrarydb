# Side panel and Library overlays

Draft v1 · [PRD and visual references](extension%20PRD.md) · [API states](api.md)

The first screen answers three questions in order. Which advertiser am I looking at? Is it tracked in this workspace? Can I inspect recent results without paying for a new scan?

## Summary at 400 px

Illustrative completed scan for an untracked advertiser. Each line represents a control or group.

```text
[MB] Meta Brand Result             [☀ ☾] [×]
     Ad Library Scout · v1.0.0
● Admin                 Not in Database  [+ Add]
Summary    Ads    Download    Saved    Settings
━━━━━━━
Northwear · US                 [Team West ▾]
Captured 12 min ago · Full scan
[           Force fresh Apify scan          ]
Folder name for downloads       [northwear  ]

   126          24         24          78
 All ads     Winners    Scaling     Testing
 ━━━━━━━╋━━━━━━━╋━━━━━━━━━━━━━━━━━━━━━━━━━━
 98 active · 28 inactive · 63 videos · 63 images

 Add Northwear to Team West
 Include 126 ads from this scan
 [          Add Page to Database           ]
```

The compact Add control focuses the enrollment card. The full button commits once. Changing workspace reruns status and invalidates the prior selection. Show the destination in the button’s accessible description. On success replace both entry points with **In Database ↗**, workspace, last successful scan time and **Open in Dashboard ↗**. If only import failed, show **Page added · Retry importing ads**. Never suggest paying for a second scan as the first recovery step.

## Entry and recovery

When cloud execution is unavailable, show **Cloud service unavailable** and retain the last completed results with their timestamp. Offer **Retry in cloud** only for retryable failures. Mark blocked destinations **Unavailable** and ambiguous prices **Unverified**. Settings never offer a local worker or desktop scraping option.

| Situation | What the user sees and can do |
| --- | --- |
| Locked | App password, Show password and Unlock. Clear after submit. Staff sees “An admin password is required.” Rate limits show the next available time. |
| Outside Library | “Open Meta Ad Library to scan an advertiser.” Provide a link. Saved and Settings remain available after login. |
| Keyword search | “Open an advertiser’s page to start.” Offer only unambiguous advertiser links. Never guess from a name. |
| Checking | Reserve space for status. Disable Add until known. On failure offer Retry check. |
| Ready | **Start Apify scan** or primary **Load cached scan** with time, country and coverage plus secondary **Force fresh Apify scan**. Explain that fresh scans use credits. |
| Busy | Replace the CTA with Queued, Running Apify actor or Ingesting results and elapsed time. Show Cancel when supported, otherwise Stop watching with a cost warning. No fabricated percentage. |
| Complete | Show counts and coverage. KPI buttons open Ads with that filter. Label capped results “Showing first N ads”. |
| Empty | “No ads found for this country.” Keep Add available. Disable empty exports and omit the segment bar. |
| Interrupted | Preserve the last complete snapshot with its timestamp. Offer Reconnect for lost polling, Retry scan for confirmed failure and sign-in for expiry. |
| Tab changed | Clear stale results immediately. Restore only matching jobs. Closing the panel never signs out. |

## Summary details below tracking

Follow the [screenshot review](competitor-alignment.md). Pin the five tabs while scrolling. Keep the action area compact so the KPI card remains easy to reach. Show these cards only after loading all pages of a nonempty snapshot.

```text
AD FORMATS       All   Winner   Scaling   Testing
Video              8        3         3         2
Image              7        4         2         1
Total             15        7         5         3

TOP LANDING PAGES                       View all
bizertadeco.tn/product/boud…    5 ads · 3 Winners
bizertadeco.tn/product/1096037  3 ads · 3 Scaling

WEBSITES
bizertadeco.tn                             14 ads
Messenger                                   1 ad
```

Illustrative data. Group non-website destinations separately below the domain list. Hide empty format rows. Include Unknown when needed, switching to stacked rows if columns no longer fit. Each nonzero cell opens Ads with that format and status. Each URL or domain row opens Ads with that exact scope. Show the five most frequent URLs first, break ties alphabetically and expose full paths on focus. Never open a website automatically.

Replace previous Ads filters on drill-down and display removable filter chips. Back restores Summary and focus to the originating control. Reset clears all Ads constraints. Download has independent filters and never silently inherits this selection.

## Ads and overlays

Use wrapping status chips, a format selector (All, Video, Image, Carousel, Unknown), a destination selector (All, Website, Messenger, Other, Unknown) and Longest running / Most copies / Newest sort. Include Unknown status when present. Combine filter groups with AND. Break ties by archive ID, nulls last. Show matching count and **Reset filters** for no matches.

Use an 80 px thumbnail, shrinking to 60 px on narrow panels. Show two lines of copy with automatic text direction. Isolate Arabic, French, domains and numbers so punctuation stays readable. Wrap status, format and destination labels below the text. Show copies, CTA and domain when available. Keep Download, Save and Open in Meta accessible. Use a neutral placeholder when previews expire. Explain Winner with the qualifying days or copies, independently of the dashboard score.

Apply one rule in this order across every surface. Winner if days ≥25 **or** copies ≥2, otherwise Scaling if days ≥10, otherwise Testing for known days. If days are missing and copies do not establish Winner, show Unknown and count it separately in gray. Never infer profitability. Explain copy-based wins in the badge tooltip. Settings changes recompute from facts without another scan.

## Library card badges

[Reference screenshot](images/badges.png) · Phase 4, M3.2

```text
  [● Winner · 304 days] [↓ Download (3)] [☆]
┌────────────────────────────────────────────┐
│ [Goes to Messenger] [Video]                │
├────────────────────────────────────────────┤
│ ✓ Actif                                ··· │
│ ID dans la bibliothèque : 1327530399137612 │
│ … original Meta card …                     │
└────────────────────────────────────────────┘
```

Use a subtle 1–2 px status outline around the whole matched card. Place both rows in a scoped header above Meta’s native content. Inset 10 px from the left with 4–6 px gaps. Let the first row straddle the top edge only when space permits. Reserve room for both rows in one render. At narrow widths wrap controls within the card. Never cover the previous card, Active label, menu, details button or video controls.

| Element | Appearance and behavior |
| --- | --- |
| Status | Solid 25 px pill with white 12 px semibold text and dot. Use deep green for Winner, amber for Scaling, blue for Testing and gray for Unknown. Omit missing days. For a copy-based Winner, explain the qualifying copies on hover and focus. |
| Download | Charcoal pill beside status. One eligible asset shows **Download**. Multiple show **Download (N)** and open a chooser with individual files and Download all. With zero assets omit the action. Indicate pending and failed transfers on the affected card only. |
| Save | Compact outlined star with an accessible Save or Remove saved ad label. Toggle filled state in sync with Saved. Enable with phase 6 persistence. |
| Destination | Small blue outlined **Goes to website** or violet **Goes to Messenger** chip. Omit the chip for unknown destinations. |
| Format | Rose **Video**, teal **Image** or purple **Carousel** chip. For a carousel, keep the card format separate from individual file types. |
| Optional metadata | Show tan **Catalog** only after a reliable positive provider signal is available for both scan paths. Omit **Not in spend** because v1 has no spend calculation. |

Use keyboard-accessible buttons with visible focus. Keep decorative borders click-through. Prevent action clicks from opening Meta’s card. Style only extension-owned elements. The Settings overlay switch removes all headers and outlines immediately. Restore from the current scan when re-enabled.

## Download and Saved

```text
Folder                       [northwear     ]
ADS     [All] [Winners] [Winners + Scaling] [Scaling]
FILES   [Videos + Images] [Videos] [Images]
SAVE AS [Separate files] [One ZIP file]
Choose ZIP for a single save prompt.
Ads                                        3
Files                    2 videos · 2 images
[             Download 4 files             ]
[             Export Excel (.xlsx)         ]
```

Wrap groups on narrow panels. Share the folder with Summary. Sanitize separators, reserved names and traversal, preview the final Downloads/MetaBrandResult/<folder>/ path and use archive ID plus asset index to avoid collisions. Freeze selection on start. Show completed, failed and skipped counts and **Retry failed files**. Warn before closing during panel-owned ZIP or workbook creation.

Proposed counting rule: ADS selects unique ads for Excel. FILES narrows media downloads only. An ad with no usable asset still gets a spreadsheet row. Show both counts before either action. For multiple assets put all media URLs in one line-separated cell. Use the eleven columns in PRD §4.4 in order and name the file `<brand>_ads.xlsx`.

Saved reuses ad rows with brand and status filters, Download and Export Saved. Store a compact snapshot locally, including capture time and stable IDs. Label unavailable assets and partial exports. Show **No saved ads yet** with a link to Ads. Confirm Clear Saved with the number and workspace affected. It never deletes tracked records.

## Visual system and Settings

Use the paired light and dark tokens in PRD §3.1. Warm canvas, white cards, hairline borders, dark primary actions and a segmented tab bar establish hierarchy. Use system sans, tabular figures, 15 px title, 28 px KPIs, 13 px body and 11 px section labels. At 380–420 px use 14 px gutters, 12 px gaps, 12 px card corners, 10 px button corners and 42 px primary actions. Keep all four KPIs in one row at 320 px and above. Use 25 px numbers and tighter gutters on narrow panels. Below 320 px use a two-by-two grid. Keep the header and tabs visible without covering keyboard focus.

Persist theme and overlay toggles. Show backend, admin role, expiry and Lock / Sign Out. Development backend changes require sign-in again. Validate integer thresholds with 0 < Scaling days < Winner days and copies ≥1. Preview derived ranges and offer Restore defaults.

Use keyboard-operable tabs and radio groups, visible focus, named icon buttons and polite announcements for phase changes only. Respect reduced motion. Pair color with text. Verify 4.5:1 normal text contrast in both themes, darkening the reference green and muted text where necessary. Exclude estimates, Winning Products, alerts and reports from v1.
