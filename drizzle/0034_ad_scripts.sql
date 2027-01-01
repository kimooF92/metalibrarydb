CREATE TABLE IF NOT EXISTS "ad_scripts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces" ("id") ON DELETE CASCADE,
  "ad_id" uuid NOT NULL REFERENCES "ads" ("id") ON DELETE CASCADE,
  "transcript_id" uuid NOT NULL REFERENCES "ad_transcripts" ("id") ON DELETE CASCADE,
  "transcript_revision" numeric NOT NULL,
  "classification_status" text NOT NULL DEFAULT 'pending',
  "classification_attempt" uuid,
  "classification_started_at" timestamptz,
  "language" text,
  "hook" text,
  "summary" text,
  "hook_type" text,
  "format" text,
  "angle" text,
  "breakdown" jsonb,
  "saved" boolean NOT NULL DEFAULT false,
  "tags" text[] NOT NULL DEFAULT '{}'::text[],
  "notes" text NOT NULL DEFAULT '',
  "winner_score" integer NOT NULL,
  "winner_tier" text NOT NULL,
  "copies" integer NOT NULL,
  "is_breakout" boolean NOT NULL,
  "days_running" integer NOT NULL,
  "metrics_at" timestamptz NOT NULL
);--> statement-breakpoint
ALTER TABLE "ad_scripts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_ad_scripts_workspace_ad" ON "ad_scripts" ("workspace_id", "ad_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_workspace_score" ON "ad_scripts" ("workspace_id", "winner_score" DESC, "id" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_workspace_tier" ON "ad_scripts" ("workspace_id", "winner_tier", "winner_score" DESC, "id" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_saved" ON "ad_scripts" ("workspace_id", "winner_score" DESC, "id" DESC) WHERE "saved";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_transcript" ON "ad_scripts" ("transcript_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_recovery" ON "ad_scripts" ("workspace_id", "transcript_revision" DESC) WHERE "classification_status" <> 'completed';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_hook_search" ON "ad_scripts" USING gin ("hook" extensions.gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_scripts_summary_search" ON "ad_scripts" USING gin ("summary" extensions.gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_transcripts_completed_revision" ON "ad_transcripts" ("updated_at" DESC, "id" DESC) WHERE "status" = 'completed';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ad_transcripts_media_model" ON "ad_transcripts" ("media_hash", "model_version");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "script_transcription_admissions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces" ("id") ON DELETE CASCADE,
  "transcript_id" uuid REFERENCES "ad_transcripts" ("id") ON DELETE SET NULL,
  "media_key" text NOT NULL,
  "waiting_ad_ids" uuid[] NOT NULL DEFAULT '{}'::uuid[],
  "status" text NOT NULL DEFAULT 'queued',
  "admitted_at" timestamptz NOT NULL DEFAULT now(),
  "started_at" timestamptz
);--> statement-breakpoint
ALTER TABLE "script_transcription_admissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_script_admissions_workspace_date" ON "script_transcription_admissions" ("workspace_id", "admitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_script_admissions_one_active" ON "script_transcription_admissions" ((true)) WHERE "status" in ('queued', 'running');
