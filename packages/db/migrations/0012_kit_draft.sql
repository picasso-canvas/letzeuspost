-- The kit draft (#407, §06 Every way to start a kit; Zeus's decisions 1 and 2 on #407): a brand's answers to §06's 8
-- questions, and one draft kit per brand, which the `kit-draft` job writes and the editor shows as suggestions.
-- Expand only: two nullable columns on "brand" that the running code neither reads nor writes, and one new table that
-- no running code reads yet. No existing row is read, changed or removed. Taken back, if ever needed, by dropping the
-- table and the two columns (in a later migration: nothing else uses them yet).
--
-- Written by hand from src/schema/brands.ts, like 0007 (§13 A4): the keys inline, and the app role's grants. The new
-- table's row-level security is §13's policy, as in 0000. Rules the Drizzle schema can't hold:
-- - The grants: the app role writes a brand's answers, and reads, adds and replaces its draft (the job's upsert), but
--   never moves a draft to another brand or workspace, and doesn't remove one (deleting the brand does: Postgres runs
--   the key's cascade as the table's owner).
-- - A draft's key names its brand and its workspace together, so a row of one workspace can't point at another's brand
--   (Postgres checks keys past row-level security).
-- - The answers and the draft's kit are checked by their zod schemas before every write (packages/db's `kitDrafts`).
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "brand" ADD COLUMN IF NOT EXISTS "answers" jsonb, ADD COLUMN IF NOT EXISTS "answers_on" date;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "brand_kit_draft" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	"kit" jsonb NOT NULL,
	"needs_you" text[] DEFAULT '{}'::text[] NOT NULL,
	"failed" text[] DEFAULT '{}'::text[] NOT NULL,
	"temporary_wordmark" boolean DEFAULT false NOT NULL,
	"look_fonts" jsonb,
	"drafted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brand_kit_draft_brand_fk" FOREIGN KEY ("brand_id","workspace_id") REFERENCES "public"."brand"("id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "brand_kit_draft_brand_id_unique" UNIQUE("brand_id")
);
--> statement-breakpoint
ALTER TABLE "brand_kit_draft" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "brand_kit_draft" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
GRANT UPDATE ("answers", "answers_on") ON "brand" TO lzp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON "brand_kit_draft" TO lzp_app;
--> statement-breakpoint
GRANT UPDATE ("kit", "needs_you", "failed", "temporary_wordmark", "look_fonts", "drafted_at") ON "brand_kit_draft" TO lzp_app;
