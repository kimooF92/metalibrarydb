# Practical Chrome Extension Improvements

Help someone reviewing one advertiser answer three questions from a completed scan. Which pages attract the most active ads? Which newer ads deserve a closer look? Has the team already saved the product?

The connected build already groups landing pages, opens filtered ads, looks up saved products and imports scans. The proposed changes below build on those controls. See [implementation phases](implementation-phases.md) for the current rollout status.

## 1. Show how heavily each landing page is promoted

**First priority.** Add the age of the oldest active ad and the product match to the existing **Summary → Top landing pages** list. Keep the five most active destinations visible and use **View all pages** for the rest.

Example after selecting **Find existing products** for a scan of shop.example

| Landing page | Active ads | Oldest active ad | Product |
| --- | ---: | ---: | --- |
| /products/massage-gun | 18 | 32 days | Saved |
| /products/neck-pillow | 9 | 7 days | Unmatched |
| /products/back-belt | 2 | 4 days | Saved |

The neck pillow is worth reviewing because nine active ads point to the same page and the oldest is only seven days old. Select the destination to inspect those nine ads in **Ads**. Select **Saved** separately to open a matched product in the app.

- Group by the scan's normalized `landingPath`, including the host and any retained product parameters. Skip ads without a website path. Keep them available in **Ads**.
- Count each active `adArchiveId` once per destination. A single ad reporting six copies contributes one ad to the row.
- Show the largest known `daysRunning` among those active ads at capture time. Show a dash if every age is unknown.
- Sort by active ad count, highest first. Keep the scan's **First 100 records** notice visible when coverage is capped.
- On a narrow panel, put age and product status below the path. Keep the active count visible at the right.

**Done when** selecting a destination shows exactly the active ads counted in its row, with previous filters cleared. Grouping and filtering use the loaded snapshot and make no network requests.

## 2. Highlight newer ads with several copies

**Second priority.** Add a **Fresh Signal** badge to qualifying cards in **Ads** and a matching filter. Keep the existing Winner, Scaling and Testing classifications so their totals still reconcile.

Use one rule for the badge and filter. At capture time the ad must be active, have run for **3 to 14 days inclusive**, and have **at least 3 reported copies**. Hide the badge if any required value is unknown.

| Active ad at capture | Reported copies | Show badge |
| --- | ---: | --- |
| 2 days | 8 | No |
| 3 days | 3 | Yes |
| 14 days | 4 | Yes |
| 15 days | 6 | No |
| 7 days | 2 | No |
| 7 days | Unknown | No |

Show the reason on the card, for example **Fresh Signal · 7 days · 4 copies**. Use the individual ad's `copiesCount`. Nine ads sharing a destination do not establish that any one ad has three copies.

These thresholds are a proposed research shortcut. The scan cannot establish profitability, growth over time or whether every reported copy is active.

**Done when** the filter returns exactly the badged ads within the selected landing page and format. Clearing it restores the previous selection. Reopening the same snapshot keeps the same ages and badges.

## 3. Show saved products beside their landing pages

Keep the existing **Find existing products** button. Use its single workspace lookup to update all landing page rows, including those behind **View all pages**.

| Row state | Meaning and action |
| --- | --- |
| Not checked | No successful lookup yet for this scan and workspace. |
| Saved | An exact normalized URL matched. Open the existing product in the app. |
| Unmatched | The lookup checked this URL and found no exact match. Older URL variants may still be saved. |
| Unavailable | The lookup failed. Offer one retry for the whole scan. |

**Done when** switching between Summary and Ads retains matches for the same scan. Changing workspace or scan clears them. Opening Summary, expanding the list and filtering ads never trigger a lookup or website scrape.

## 4. Make the existing scan import clear

Keep **Add brand and import scan** as the final step for users who decide to track the advertiser. Show the capture time and total number of ads before saving. Keep **Enable daily cloud scans** off by default.

For example, if the scan captured 29 ads and the user is viewing nine neck pillow ads, show **Import all 29 captured ads**. Filters only affect what the user sees.

**Done when** enrollment reuses the completed snapshot, shows the actual imported count and lets the user open the brand. A retry creates no duplicate brand or second Apify run. If the snapshot expired, explain that a fresh scan is required and let the user decide whether to start one.
## 5. Add quick opportunity filters

Add a small row of one-tap filters to the Ads tab. Start with **Fresh Signal** from section 2, **Long-running** for active ads running at least 30 days, and **High copies** for ads with at least 5 reported copies. Show each filter's result count when the inputs are known. Do not add a configurable filter builder.

Filters should combine with the selected landing page and format. Make the active filters visible and provide a **Clear filters** action. Unknown ages or copy counts do not qualify for the corresponding filter.

**Done when** each filter returns the expected ads from the current snapshot, counts match the visible results, and clearing filters restores the full scan.

## 6. Show landing-page ad share

For each destination in **Top landing pages**, show its share of captured active ads with a website destination. For example, **42 ads · 60%** means 42 of the 70 captured active website ads point to that page.

Calculate the denominator from the current scan snapshot only. Exclude ads without a usable website `landingPath`, count each active archive ID once, and keep the capped-scan notice visible. This is a share of observed ads, not a measure of spend, impressions or sales.

**Done when** destination shares add up to approximately 100% across all listed website destinations, allowing for rounding. The same denominator is used for every row.

## 7. Copy a compact research summary

Add a **Copy research summary** button to Summary. Copy plain text with the advertiser name, scan capture time, coverage, active ad count, existing classification counts, Fresh Signal count, and up to five top landing pages with active ad counts and shares. Include the Meta Ad Library URL when available.

Use values from the displayed snapshot only. If coverage is capped, say the summary covers the first 100 records. Do not include full ad captions or require another API request. Show a brief copied confirmation and a readable error if clipboard access fails.

Example

```text
Example Store · Meta Ad Library research
Captured: 2026-03-15 14:20 UTC · Coverage: first 100 records
Active ads: 70 · Winners: 12 · Scaling: 18 · Testing: 40
Fresh signals: 8

Top landing pages
1. shop.example/products/massage-gun · 42 ads (60%)
2. shop.example/products/neck-pillow · 21 ads (30%)
3. shop.example/products/back-belt · 7 ads (10%)

Meta Ad Library: https://www.facebook.com/ads/library/...
```

**Done when** copied text reflects the active scan and workspace, uses the same counts and shares shown in the panel, and handles denied clipboard access without losing the research results.
