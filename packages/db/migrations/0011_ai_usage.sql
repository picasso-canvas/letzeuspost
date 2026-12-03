-- The AI usage log (#404, §09 Cost, §13 Data model "Running and measuring", §22 Controls 9): one row per AI call, with
-- its task, model, prompt version, tokens and cost in micro-dollars, in its workspace and brand.
-- Expand only: one new table that no running code reads yet. No existing row is read, changed or removed. Taken back,
-- if ever needed, by dropping the table (in a later migration).
--
-- Written by hand from src/schema/ai-usage.ts, like 0008 (§13 A4): its row-level security is §13's policy, as in 0000.
-- Rules the Drizzle schema can't hold:
-- - The grant: the log is append-only for the app role, which reads and adds calls and never changes or removes one;
--   lzp_auth gets nothing. Deleting a workspace still removes its calls: Postgres runs the key's cascade as the owner.
-- - A call's brand key names its brand and its workspace together, so a row of one workspace can't point at another's
--   brand (Postgres checks keys past row-level security), and deleting a brand empties only "brand_id" (as 0008's
--   "uploaded_by"), so the workspace's spend stays counted for its caps (§22 Controls 8).
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ai_usage" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"brand_id" uuid,
	"task" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" bigint NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cached_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"cost_micro_usd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_usage_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "ai_usage_brand_fk" FOREIGN KEY ("brand_id","workspace_id") REFERENCES "public"."brand"("id","workspace_id") ON DELETE SET NULL ("brand_id") ON UPDATE no action,
	CONSTRAINT "ai_usage_prompt_version_check" CHECK (prompt_version >= 1),
	CONSTRAINT "ai_usage_counts_check" CHECK (input_tokens >= 0 and output_tokens >= 0 and cached_tokens >= 0 and cache_write_tokens >= 0 and cost_micro_usd >= 0)
);
--> statement-breakpoint
-- A new, empty table, created in this same transaction: nothing waits on the lock CONCURRENTLY would avoid. It serves
-- a workspace's spend over a period (the caps, the admin panel) and the workspace key's cascade.
CREATE INDEX IF NOT EXISTS "ai_usage_workspace_id_created_at_idx" ON "ai_usage" USING btree ("workspace_id","created_at");
--> statement-breakpoint
ALTER TABLE "ai_usage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "ai_usage" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON "ai_usage" TO lzp_app;
