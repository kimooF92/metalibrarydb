CREATE TABLE IF NOT EXISTS "product_transcription_queue" (
  "product_id" uuid PRIMARY KEY REFERENCES "scraped_products"("id") ON DELETE CASCADE,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "video_count" integer NOT NULL,
  "next_check_at" timestamptz NOT NULL DEFAULT now(),
  "after_ad_id" uuid,
  "has_video" boolean NOT NULL DEFAULT false,
  "has_unfinished_video" boolean NOT NULL DEFAULT false,
  "latest_transcript_at" timestamptz,
  "first_completed_at" timestamptz
);
--> statement-breakpoint
ALTER TABLE "product_transcription_queue" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_product_transcription_due" ON "product_transcription_queue" ("next_check_at", "product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_product_transcription_completed" ON "product_transcription_queue" ("first_completed_at", "workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_script_admissions_date" ON "script_transcription_admissions" ("admitted_at");
