import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  text,
  varchar,
  numeric,
  integer,
  boolean,
  timestamp,
  index,
  uniqueIndex,
  json,
  jsonb,
} from "drizzle-orm/pg-core";

// 0a. Workspaces Table (Multi-Workspace Isolation & Management)
export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    countryCode: text("country_code").notNull().default("TN"),
    currency: text("currency").notNull().default("TND"),
    currencySymbol: text("currency_symbol").notNull().default("DT"),
    flag: text("flag").notNull().default("🇹🇳"),
    isDefault: boolean("is_default").default(false).notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_workspaces_slug").on(table.slug),
    index("idx_workspaces_country_code").on(table.countryCode),
    index("idx_workspaces_is_default").on(table.isDefault),
  ]
);

// 0. Brand Domains Table (Multi-Page Brand Domain Portfolios)
export const brandDomains = pgTable(
  "brand_domains",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    domain: text("domain").notNull().unique(), // e.g. "tuni-go.com" or "mystore.youcan.shop"
    displayName: text("display_name").notNull(),
    profilePicUrl: text("profile_pic_url"),
    category: text("category"),
    storePlatform: text("store_platform"),
    notes: text("notes"),
    isWatchlisted: boolean("is_watchlisted").default(false).notNull(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_brand_domains_domain").on(table.domain),
    index("idx_brand_domains_watchlist").on(table.isWatchlisted),
    index("idx_brand_domains_workspace_id").on(table.workspaceId),
  ]
);

// 1. Tracked Pages Table
export const trackedPages = pgTable(
  "tracked_pages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    url: text("url").notNull().unique(),
    displayName: text("display_name"),
    searchType: text("search_type"),
    pageId: text("page_id"),
    currentResults: integer("current_results"),
    lastChecked: timestamp("last_checked", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    status: text("status").default("pending"), // pending | scanning | success | failed | unclear
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),

    // Future-proof fields (nullable, reserved for future expansion — PRD §23)
    profilePicUrl: text("profile_pic_url"),
    country: text("country"),
    landingPage: text("landing_page"),
    adCount: integer("ad_count"),
    videoCount: integer("video_count"),
    imageCount: integer("image_count"),
    notes: text("notes"),
    tags: text("tags").array(),
    aiSummary: text("ai_summary"),
    lastCreativeScan: timestamp("last_creative_scan", { withTimezone: true }),
    creativeHash: text("creative_hash"),
    isWatchlisted: boolean("is_watchlisted").default(false),
    discoveredPagesCount: integer("discovered_pages_count").default(0),

    // Hold tracking fields (for temporary Meta glitches & ad account pauses)
    holdStatus: text("hold_status").default("active"), // "active" | "on_hold" | "inactive"
    lastKnownValidResults: integer("last_known_valid_results"),
    holdStartedAt: timestamp("hold_started_at", { withTimezone: true }),
    consecutiveZeroScans: integer("consecutive_zero_scans").default(0),
    autoCreativeScan: boolean("auto_creative_scan").default(true).notNull(),

    // Multi-page domain linking fields
    brandDomainId: uuid("brand_domain_id").references(() => brandDomains.id, { onDelete: "set null" }),
    pageRole: text("page_role").default("primary"), // "primary" | "satellite" | "backup"
    canonicalDomain: text("canonical_domain"), // cached apex/tenant domain for fast lookup
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("idx_tracked_pages_status").on(table.status),
    index("idx_tracked_pages_page_id").on(table.pageId),
    index("idx_tracked_pages_watchlist").on(table.isWatchlisted),
    index("idx_tracked_pages_hold_status").on(table.holdStatus),
    index("idx_tracked_pages_auto_creative_scan").on(table.autoCreativeScan),
    index("idx_tracked_pages_brand_domain_id").on(table.brandDomainId),
    index("idx_tracked_pages_canonical_domain").on(table.canonicalDomain),
    index("idx_tracked_pages_workspace_id").on(table.workspaceId),
    index("idx_tracked_pages_display_name_trgm").using("gin", sql`${table.displayName} extensions.gin_trgm_ops`),
    index("idx_tracked_pages_canonical_domain_trgm").using("gin", sql`${table.canonicalDomain} extensions.gin_trgm_ops`),
    index("idx_tracked_pages_landing_page_trgm").using("gin", sql`${table.landingPage} extensions.gin_trgm_ops`),
    uniqueIndex("idx_tracked_pages_unique_primary")
      .on(table.brandDomainId)
      .where(sql`page_role = 'primary'`),
  ]
);

// 2. Scan History Table
export const scanHistory = pgTable(
  "scan_history",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    trackedPageId: uuid("tracked_page_id")
      .notNull()
      .references(() => trackedPages.id, { onDelete: "cascade" }),
    results: integer("results"),
    difference: integer("difference"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow(),
    creativeScannedAt: timestamp("creative_scanned_at", { withTimezone: true }),
    status: text("status"), // success | failed | unclear
    failureReason: text("failure_reason"), // timeout | navigation_error | element_missing | pattern_not_found | captcha | rate_limited
  },
  (table) => [
    index("idx_scan_history_tracked_page_id").on(table.trackedPageId),
    index("idx_scan_history_checked_at").on(table.checkedAt),
    index("idx_scan_history_creative_scanned_at").on(table.creativeScannedAt),
    index("idx_scan_history_page_checked_at").on(
      table.trackedPageId,
      table.checkedAt.desc()
    ),
    index("idx_scan_history_recent_zeros")
      .on(table.checkedAt)
      .where(sql`results = 0`),
  ]
);

// 3. Import Jobs Table
export const importJobs = pgTable(
  "import_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    filename: text("filename").notNull(),
    filePath: text("file_path"), // Supabase Storage path
    totalRows: integer("total_rows").default(0),
    successful: integer("successful").default(0),
    failed: integer("failed").default(0),
    duplicates: integer("duplicates").default(0),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index("idx_import_jobs_workspace_id").on(table.workspaceId),
  ]
);

// 4. Creative Scans Table
export const creativeScans = pgTable(
  "creative_scans",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    trackedPageId: uuid("tracked_page_id")
      .notNull()
      .references(() => trackedPages.id, { onDelete: "cascade" }),
    status: text("status").default("pending").notNull(), // pending | running | completed | partial | failed
    configSnapshot: text("config_snapshot"), // JSON snapshot of scan settings
    outcomeDetails: text("outcome_details"), // Summary / notes
    extractedCount: integer("extracted_count").default(0).notNull(),
    failureReason: text("failure_reason"), // captcha | rate_limited | payload_not_found | parse_error | timeout
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_creative_scans_tracked_page_id").on(table.trackedPageId),
    index("idx_creative_scans_status").on(table.status),
    index("idx_creative_scans_created_at").on(table.createdAt),
  ]
);

// 4b. Scraped Products Table (Landing page extracted products)
export const scrapedProducts = pgTable(
  "scraped_products",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    url: text("url").notNull().unique(), // Normalized destination URL (stripped of UTM/shims)
    domain: text("domain"),
    pageId: text("page_id"), // Associated brand page ID if known
    title: text("title"),
    currentPrice: text("current_price"),
    originalPrice: text("original_price"),
    currency: text("currency"),
    discountOrOffer: text("discount_or_offer"),
    mainImageUrl: text("main_image_url"),
    galleryImages: text("gallery_images").array(),
    allOffers: json("all_offers"),
    rawExtract: json("raw_extract"),
    phoneNumbers: text("phone_numbers").array(),
    whatsappNumbers: text("whatsapp_numbers").array(),
    metaPixelIds: text("meta_pixel_ids").array(),
    storePlatform: text("store_platform"),
    deliveryCost: text("delivery_cost"),
    category: text("category"), // e.g. Electronics & Tech, Beauty, Health & Care
    subCategory: text("sub_category"), // e.g. Smartwatches, Hair Care
    targetAudience: text("target_audience"), // unisex | men | women | kids
    supplierUrls: text("supplier_urls").array(), // Array of supplier sourcing URLs (AliExpress, 1688, Alibaba, CJ, etc.)
    isFavorite: boolean("is_favorite").default(false),
    isFavoriteStaff: boolean("is_favorite_staff").default(false),
    scrapeStatus: text("scrape_status").default("pending").notNull(), // pending | scraping | success | failed
    failureReason: text("failure_reason"),
    lastScrapedAt: timestamp("last_scraped_at", { withTimezone: true }),
    brandDomainId: uuid("brand_domain_id").references(() => brandDomains.id, { onDelete: "set null" }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_scraped_products_url").on(table.url),
    index("idx_scraped_products_domain").on(table.domain),
    index("idx_scraped_products_page_id").on(table.pageId),
    index("idx_scraped_products_brand_domain_id").on(table.brandDomainId),
    index("idx_scraped_products_workspace_id").on(table.workspaceId),
    index("idx_scraped_products_category").on(table.category),
    index("idx_scraped_products_is_favorite").on(table.isFavorite),
    index("idx_scraped_products_is_favorite_staff").on(table.isFavoriteStaff),
    index("idx_scraped_products_status").on(table.scrapeStatus),
    index("idx_scraped_products_store_platform").on(table.storePlatform),
    index("idx_scraped_products_created_at").on(table.createdAt.desc()),
    index("idx_scraped_products_status_created_at").on(
      table.scrapeStatus,
      table.createdAt.desc()
    ),
    index("idx_scraped_products_title_trgm").using("gin", sql`${table.title} extensions.gin_trgm_ops`),
    index("idx_scraped_products_domain_trgm").using("gin", sql`${table.domain} extensions.gin_trgm_ops`),
  ]
);

// 5. Canonical Ads Table
export const ads = pgTable(
  "ads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adArchiveId: text("ad_archive_id").notNull().unique(), // Meta's unique Ad Archive ID
    pageId: text("page_id").notNull(),
    pageName: text("page_name"),
    startedRunningOn: timestamp("started_running_on", { withTimezone: true }),
    caption: text("caption"),
    title: text("title"),
    ctaText: text("cta_text"),
    linkUrl: text("link_url"),
    productId: uuid("product_id").references(() => scrapedProducts.id, { onDelete: "set null" }),
    mediaType: text("media_type"), // 'image' | 'video' | 'carousel' | 'unknown'
    mediaUrls: text("media_urls").array(),
    thumbnailUrl: text("thumbnail_url"),
    thumbnailStoragePath: text("thumbnail_storage_path"),
    storyboardUrls: text("storyboard_urls").array(), // 5-shot timestamp hover preview frames
    mediaHash: text("media_hash"), // SHA-256 binary hash (exact content-addressable key)
    perceptualHash: text("perceptual_hash"), // 64-bit Hex dHash (visual structure fingerprint)
    creativeClusterId: uuid("creative_cluster_id"), // Linked creative cluster identifier
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    isArchived: boolean("is_archived").default(false),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_ads_ad_archive_id").on(table.adArchiveId),
    index("idx_ads_page_id").on(table.pageId),
    index("idx_ads_started_running").on(table.startedRunningOn),
    index("idx_ads_media_type").on(table.mediaType),
    index("idx_ads_is_archived").on(table.isArchived),
    index("idx_ads_product_id").on(table.productId),
    index("idx_ads_product_id_archived").on(table.productId, table.isArchived),
    index("idx_ads_media_hash").on(table.mediaHash),
    index("idx_ads_perceptual_hash").on(table.perceptualHash),
    index("idx_ads_creative_cluster_id").on(table.creativeClusterId),
    index("idx_ads_link_url").on(table.linkUrl),
    index("idx_ads_link_url_lower_trimmed").on(
      sql`LOWER(TRIM(TRAILING '/' FROM ${table.linkUrl}))`
    ),
    index("idx_ads_page_name_trgm").using("gin", sql`${table.pageName} extensions.gin_trgm_ops`),
  ]
);



// 6. Ad Observations Table (Links ad to creative_scan and tracked_page)
export const adObservations = pgTable(
  "ad_observations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    creativeScanId: uuid("creative_scan_id")
      .notNull()
      .references(() => creativeScans.id, { onDelete: "cascade" }),
    adId: uuid("ad_id")
      .notNull()
      .references(() => ads.id, { onDelete: "cascade" }),
    trackedPageId: uuid("tracked_page_id")
      .notNull()
      .references(() => trackedPages.id, { onDelete: "cascade" }),
    isActive: boolean("is_active").default(true),
    duplicationCount: integer("duplication_count").default(1).notNull(),
    collationId: text("collation_id"),
    observedAt: timestamp("observed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_ad_obs_creative_scan_id").on(table.creativeScanId),
    index("idx_ad_obs_ad_id").on(table.adId),
    index("idx_ad_obs_tracked_page_id").on(table.trackedPageId),
    index("idx_ad_obs_duplication").on(table.duplicationCount),
    index("idx_ad_obs_scan_ad").on(table.creativeScanId, table.adId),
    index("idx_ad_obs_ad_observed").on(table.adId, table.observedAt.desc()),
    index("idx_ad_obs_page_observed").on(table.trackedPageId, table.observedAt.desc()),
  ]
);

// 7. Queue Table
export const queue = pgTable(
  "queue",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    trackedPageId: uuid("tracked_page_id").references(() => trackedPages.id, { onDelete: "cascade" }),
    discoveredPageId: uuid("discovered_page_id").references(() => discoveredPages.id, { onDelete: "cascade" }),
    jobType: text("job_type").default("count").notNull(), // count | creative | discovery_count
    priority: integer("priority").default(1).notNull(), // 1 (routine background refresh) | 10 (user-initiated high priority)
    creativeScanId: uuid("creative_scan_id").references(() => creativeScans.id, { onDelete: "set null" }),
    status: text("status").default("pending"), // pending | running | completed | failed
    attempts: integer("attempts").default(0),
    failureReason: text("failure_reason"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_queue_status").on(table.status),
    index("idx_queue_job_type_status").on(table.jobType, table.status),
    index("idx_queue_priority_created_at").on(table.priority.desc(), table.createdAt),
    index("idx_queue_created_at").on(table.createdAt),
    index("idx_queue_workspace_id").on(table.workspaceId),
    index("idx_queue_page_created_at").on(
      table.trackedPageId,
      table.createdAt.desc()
    ),
    index("idx_queue_discovered_page_id").on(table.discoveredPageId),
    index("idx_queue_creative_scan_id").on(table.creativeScanId),
  ]
);

// 8. Worker State Table (Single-row table for global worker state & controls)
export const workerState = pgTable("worker_state", {
  id: integer("id").default(1).primaryKey(),
  isPaused: boolean("is_paused").default(false),
  consecutiveFailures: integer("consecutive_failures").default(0),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  backoffUntil: timestamp("backoff_until", { withTimezone: true }),
  scansThisHour: integer("scans_this_hour").default(0),
  hourWindowStart: timestamp("hour_window_start", { withTimezone: true }),
  scansToday: integer("scans_today").default(0),
  dayWindowStart: timestamp("day_window_start", { withTimezone: true }),
  consecutiveZeroPages: integer("consecutive_zero_pages").default(0),
  circuitBreakerTripped: boolean("circuit_breaker_tripped").default(false),
  circuitBreakerReason: text("circuit_breaker_reason"),
  circuitBreakerUntil: timestamp("circuit_breaker_until", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

// 9. Discovery Runs Table
export const discoveryRuns = pgTable(
  "discovery_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    country: text("country").notNull().default("TN"),
    searchUrl: text("search_url").notNull(),
    query: text("query"),
    startDateMin: timestamp("start_date_min", { withTimezone: true }),
    startDateMax: timestamp("start_date_max", { withTimezone: true }),
    status: text("status").default("pending").notNull(), // pending | running | completed | partial | failed
    totalAdsScanned: integer("total_ads_scanned").default(0).notNull(),
    totalPagesDiscovered: integer("total_pages_discovered").default(0).notNull(),
    targetMaxAds: integer("target_max_ads").default(2500),
    maxScrolls: integer("max_scrolls").default(150),
    failureReason: text("failure_reason"),
    outcomeDetails: text("outcome_details"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_discovery_runs_status").on(table.status),
    index("idx_discovery_runs_created_at").on(table.createdAt),
    index("idx_discovery_runs_workspace_id").on(table.workspaceId),
  ]
);

// 10. Discovered Pages Table
export const discoveredPages = pgTable(
  "discovered_pages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => discoveryRuns.id, { onDelete: "cascade" }),
    pageId: text("page_id").notNull(),
    displayName: text("display_name"),
    country: text("country").default("TN"),
    matchingAdCount: integer("matching_ad_count").default(0).notNull(),
    verifiedAdCount: integer("verified_ad_count"),
    sampleAdArchiveIds: text("sample_ad_archive_ids").array(),
    sampleCtas: text("sample_ctas").array(),
    sampleUrls: text("sample_urls").array(),
    status: text("status").default("discovered").notNull(), // discovered | verifying | imported | ignored
    trackedPageId: uuid("tracked_page_id").references(() => trackedPages.id, { onDelete: "set null" }),

    // Ephemeral Staging Columns (Zero-bloat primitive text types)
    previewProductUrl: text("preview_product_url"),
    previewProductTitle: text("preview_product_title"),
    previewProductImage: text("preview_product_image"), // Remote CDN URL string only
    previewProductPrice: text("preview_product_price"),
    previewProductCurrency: text("preview_product_currency").default("TND"),
    previewSource: text("preview_source").default("none"), // 'product_page' | 'homepage_fallback' | 'none'
    previewScrapeStatus: text("preview_scrape_status").default("idle").notNull(), // 'idle' | 'pending' | 'processing' | 'scraped' | 'no_product' | 'failed' | 'promoted' | 'expired' | 'ignored'
    previewScrapeAttempts: integer("preview_scrape_attempts").default(0).notNull(),
    previewScrapedAt: timestamp("preview_scraped_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_discovered_pages_run_id").on(table.runId),
    index("idx_discovered_pages_page_id").on(table.pageId),
    index("idx_discovered_pages_status").on(table.status),
    index("idx_discovered_pages_tracked_page_id").on(table.trackedPageId),
    index("idx_discovered_pages_run_page").on(table.runId, table.pageId),
    // PARTIAL INDEX: Only indexes pending items for quick enrichment fetching
    index("idx_discovered_pages_pending_preview")
      .on(table.runId)
      .where(sql`${table.previewScrapeStatus} = 'pending'`),
  ]
);

// 11. Activity Notifications Table (Unified In-App Notification Center)
export const activityNotifications = pgTable(
  "activity_notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    type: text("type").notNull(), // count_scan | ad_spy | page_merged | multi_page_detected | system_alert
    title: text("title").notNull(),
    message: text("message").notNull(),
    severity: text("severity").default("info").notNull(), // info | success | warning | error
    trackedPageId: uuid("tracked_page_id").references(() => trackedPages.id, { onDelete: "cascade" }),
    adArchiveId: text("ad_archive_id"),
    actionUrl: text("action_url"),
    metadata: json("metadata"),
    isRead: boolean("is_read").default(false).notNull(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_notifications_created_at").on(table.createdAt.desc()),
    index("idx_notifications_is_read").on(table.isRead),
    index("idx_notifications_type").on(table.type),
    index("idx_notifications_tracked_page_id").on(table.trackedPageId),
    index("idx_notifications_workspace_id").on(table.workspaceId),
  ]
);

// 12. Application Settings Table (Dynamic Configuration & Persistent Intelligence Reports)
export const appSettings = pgTable("app_settings", {
  id: text("id").primaryKey().default("default"),
  defaultCountry: text("default_country").default("TN").notNull(),
  autoMerge: boolean("auto_merge").default(true).notNull(),
  autoDomainLink: boolean("auto_domain_link").default(true).notNull(),
  staleHours: integer("stale_hours").default(12).notNull(),
  autoSpyThreshold: integer("auto_spy_threshold").default(1).notNull(),
  discoveryWindowDays: integer("discovery_window_days").default(7).notNull(),
  autoB2Backup: boolean("auto_b2_backup").default(true).notNull(),
  savedOpportunityReport: json("saved_opportunity_report"),
  savedMarketForecast: json("saved_market_forecast"),
  appPasswordHash: text("app_password_hash"),
  appPasswordSalt: text("app_password_salt"),
  appPasswordUpdatedAt: timestamp("app_password_updated_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 13. Opportunity Reports Table (Workspace-Scoped Dedicated Store)
export const opportunityReports = pgTable(
  "opportunity_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .unique()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    reportJson: json("report_json").notNull(),
    schemaVersion: text("schema_version").notNull(),
    generationMode: text("generation_mode").notNull(), // 'ai' | 'offline'
    requestedModel: text("requested_model").notNull(),
    returnedModel: text("returned_model"),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
    telemetryStart: timestamp("telemetry_start", { withTimezone: true }).notNull(),
    telemetryEnd: timestamp("telemetry_end", { withTimezone: true }).notNull(),
    status: text("status").notNull(), // 'ready' | 'failed'
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_opportunity_reports_workspace_id").on(table.workspaceId),
    index("idx_opportunity_reports_status").on(table.status),
    index("idx_opportunity_reports_generated_at").on(table.generatedAt.desc()),
  ]
);

// 14. Suppliers Table (Supplier Facebook Page Monitoring)
export const suppliers = pgTable(
  "suppliers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    facebookUrl: text("facebook_url").notNull(),
    facebookPageId: text("facebook_page_id"),
    avatarUrl: text("avatar_url"),
    phone: text("phone"),
    whatsapp: text("whatsapp"),
    category: text("category").default("general"),
    notes: text("notes"),

    // Status & Cadence
    status: text("status").default("active").notNull(), // 'active' | 'paused' | 'archived'
    lastScrapeStatus: text("last_scrape_status").default("idle").notNull(), // 'idle' | 'scanning' | 'success' | 'failed'
    lastScrapeError: text("last_scrape_error"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),

    // Watermarking & Activity
    lastPostDate: timestamp("last_post_date", { withTimezone: true }),
    lastPostUrl: text("last_post_url"),
    lastPostText: text("last_post_text"),
    lastAlbumUrl: text("last_album_url"),
    lastAlbumTitle: text("last_album_title"),
    lastAlbumPhotoCount: integer("last_album_photo_count").default(0),
    hasUnseenDrop: boolean("has_unseen_drop").default(false).notNull(),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_suppliers_workspace_id").on(table.workspaceId),
    index("idx_suppliers_status").on(table.status),
    index("idx_suppliers_has_unseen_drop").on(table.hasUnseenDrop),
    uniqueIndex("idx_suppliers_workspace_facebook_url").on(table.workspaceId, table.facebookUrl),
  ]
);

// 15. Supplier Photos Table (Targeted Album Product Drops)
export const supplierPhotos = pgTable(
  "supplier_photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    supplierId: uuid("supplier_id")
      .references(() => suppliers.id, { onDelete: "cascade" })
      .notNull(),
    albumUrl: text("album_url"),
    albumTitle: text("album_title"),
    photoUrl: text("photo_url").notNull(),
    rawMetaUrl: text("raw_meta_url"),
    mediaHash: text("media_hash"),
    caption: text("caption"),
    postedAt: timestamp("posted_at", { withTimezone: true }),

    // Linkage to products catalog (promotion)
    isPromotedToProduct: boolean("is_promoted_to_product").default(false).notNull(),
    promotedProductId: uuid("promoted_product_id").references(() => scrapedProducts.id, {
      onDelete: "set null",
    }),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_supplier_photos_supplier_id").on(table.supplierId),
    index("idx_supplier_photos_posted_at").on(table.postedAt.desc()),
    index("idx_supplier_photos_album_url").on(table.albumUrl),
    uniqueIndex("idx_supplier_photos_unique").on(table.supplierId, table.photoUrl),
  ]
);

// 16. Ad Transcripts Table (On-Demand Video Speech-to-Text & Hook Intelligence)
export const adTranscripts = pgTable(
  "ad_transcripts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    adId: uuid("ad_id")
      .references(() => ads.id, { onDelete: "cascade" })
      .notNull(),
    mediaHash: text("media_hash").notNull(),
    modelVersion: varchar("model_version", { length: 50 }).notNull().default("faster-whisper-turbo-int8-v1"),
    status: varchar("status", { length: 20 }).notNull().default("pending"), // 'pending' | 'processing' | 'completed' | 'no_speech' | 'failed'
    language: varchar("language", { length: 10 }),
    languageConfidence: numeric("language_confidence", { precision: 3, scale: 2 }),
    fullText: text("full_text"),
    hookText: text("hook_text"), // Words strictly spoken within t <= 3.2s
    words: jsonb("words"), // [{ word: string, start: number, end: number, prob: number }] (capped at 600)
    segments: jsonb("segments"), // [{ id: number, start: number, end: number, text: string }] (capped at 100)
    durationSeconds: numeric("duration_seconds", { precision: 6, scale: 2 }),
    isTruncated: boolean("is_truncated").default(false),
    errorCode: varchar("error_code", { length: 50 }),
    errorMessage: text("error_message"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("idx_ad_transcripts_ad_media_model").on(table.adId, table.mediaHash, table.modelVersion),
    index("idx_ad_transcripts_ad_id").on(table.adId),
    index("idx_ad_transcripts_status").on(table.status),
    index("idx_ad_transcripts_language").on(table.language),
    index("idx_ad_transcripts_completed_revision").on(table.updatedAt.desc(), table.id.desc()).where(sql`${table.status} = 'completed'`),
    index("idx_ad_transcripts_media_model").on(table.mediaHash, table.modelVersion),
  ]
);


export const adScripts = pgTable("ad_scripts", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  adId: uuid("ad_id").notNull().references(() => ads.id, { onDelete: "cascade" }),
  transcriptId: uuid("transcript_id").notNull().references(() => adTranscripts.id, { onDelete: "cascade" }),
  transcriptRevision: numeric("transcript_revision").notNull(),
  classificationStatus: text("classification_status").notNull().default("pending"),
  classificationAttempt: uuid("classification_attempt"),
  classificationStartedAt: timestamp("classification_started_at", { withTimezone: true }),
  language: text("language"),
  hook: text("hook"),
  summary: text("summary"),
  hookType: text("hook_type"),
  format: text("format"),
  angle: text("angle"),
  breakdown: jsonb("breakdown").$type<import("@/lib/script-taxonomy").ScriptBreakdown>(),
  saved: boolean("saved").default(false).notNull(),
  tags: text("tags").array().default(sql`'{}'::text[]`).notNull(),
  notes: text("notes").default("").notNull(),
  winnerScore: integer("winner_score").notNull(),
  winnerTier: text("winner_tier").notNull(),
  copies: integer("copies").notNull(),
  isBreakout: boolean("is_breakout").notNull(),
  daysRunning: integer("days_running").notNull(),
  metricsAt: timestamp("metrics_at", { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex("idx_ad_scripts_workspace_ad").on(table.workspaceId, table.adId),
  index("idx_ad_scripts_workspace_score").on(table.workspaceId, table.winnerScore.desc(), table.id.desc()),
  index("idx_ad_scripts_workspace_tier").on(table.workspaceId, table.winnerTier, table.winnerScore.desc(), table.id.desc()),
  index("idx_ad_scripts_saved").on(table.workspaceId, table.winnerScore.desc(), table.id.desc()).where(sql`${table.saved}`),
  index("idx_ad_scripts_transcript").on(table.transcriptId),
  index("idx_ad_scripts_recovery").on(table.workspaceId, table.transcriptRevision.desc()).where(sql`${table.classificationStatus} <> 'completed'`),
  index("idx_ad_scripts_hook_search").using("gin", sql`${table.hook} extensions.gin_trgm_ops`),
  index("idx_ad_scripts_summary_search").using("gin", sql`${table.summary} extensions.gin_trgm_ops`),
]);

export const scriptTranscriptionAdmissions = pgTable("script_transcription_admissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  transcriptId: uuid("transcript_id").references(() => adTranscripts.id, { onDelete: "set null" }),
  mediaKey: text("media_key").notNull(),
  waitingAdIds: uuid("waiting_ad_ids").array().default(sql`'{}'::uuid[]`).notNull(),
  status: text("status").notNull().default("queued"),
  admittedAt: timestamp("admitted_at", { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }),
}, (table) => [
  index("idx_script_admissions_workspace_date").on(table.workspaceId, table.admittedAt),
  index("idx_script_admissions_date").on(table.admittedAt),
  uniqueIndex("idx_script_admissions_one_active").on(sql`(true)`).where(sql`${table.status} in ('queued', 'running')`),
]);

export const productTranscriptionQueue = pgTable("product_transcription_queue", {
  productId: uuid("product_id").primaryKey().references(() => scrapedProducts.id, { onDelete: "cascade" }),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  videoCount: integer("video_count").notNull(),
  nextCheckAt: timestamp("next_check_at", { withTimezone: true }).defaultNow().notNull(),
  afterAdId: uuid("after_ad_id"),
  hasVideo: boolean("has_video").default(false).notNull(),
  hasUnfinishedVideo: boolean("has_unfinished_video").default(false).notNull(),
  latestTranscriptAt: timestamp("latest_transcript_at", { withTimezone: true }),
  firstCompletedAt: timestamp("first_completed_at", { withTimezone: true }),
}, (table) => [
  index("idx_product_transcription_due").on(table.nextCheckAt, table.productId),
  index("idx_product_transcription_completed").on(table.firstCompletedAt, table.workspaceId),
]);
