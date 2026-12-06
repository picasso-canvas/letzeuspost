-- The policy event log (#429, §22 Controls 4, 5, 8 and 9; §13 Data model "Running and measuring"): one row per policy
-- rule that fired (a flag, a refusal or a cap hit), with its rule and a note, in its workspace, brand and post.
-- Expand only: one new table that no running code reads yet. No existing row is read, changed or removed. Taken back,
-- if ever needed, by dropping the table (in a later migration).
--
-- Written by hand from src/schema/policy-event.ts, like 0011 (§13 A4): its row-level security is §13's policy, as in
-- 0000. Rules the Drizzle schema can't hold:
-- - The grant: the log is append-only for the app role, which reads and adds events and never changes or removes one;
--   lzp_auth gets nothing. Deleting a workspace or a brand still removes its events: Postgres runs the keys' cascades
--   as the owner.
-- - An event's brand key names its brand and its workspace together, so a row of one workspace can't point at
--   another's brand (Postgres checks keys past row-level security).
-- - "post_id" has no key yet: the post table comes later (M3), and the key with it.
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "policy_event" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"brand_id" uuid,
	"post_id" uuid,
	"kind" text NOT NULL,
	"rule" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_event_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "policy_event_brand_fk" FOREIGN KEY ("brand_id","workspace_id") REFERENCES "public"."brand"("id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "policy_event_kind_check" CHECK (kind in ('flag', 'refusal', 'cap-hit')),
	CONSTRAINT "policy_event_rule_check" CHECK (rule ~ '^[a-z][a-z0-9-]{0,63}$'),
	CONSTRAINT "policy_event_note_check" CHECK (char_length(note) between 1 and 2000)
);
--> statement-breakpoint
-- A new, empty table, created in this same transaction: nothing waits on the lock CONCURRENTLY would avoid. It serves
-- a workspace's events over a period (the admin panel) and the workspace key's cascade.
CREATE INDEX IF NOT EXISTS "policy_event_workspace_id_created_at_idx" ON "policy_event" USING btree ("workspace_id","created_at");
--> statement-breakpoint
ALTER TABLE "policy_event" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "policy_event" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON "policy_event" TO lzp_app;
