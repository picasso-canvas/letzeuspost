-- The content tables (#450, §13 Data model, Content; §07; §11 Post statuses): a batch, its ideas, its posts with every
-- version of each, the renders the versions share, and the audit log (§13 Running and measuring) that every change of a
-- post's status writes to.
-- Expand only: six new tables, a trigger function and its trigger, that no running code reads yet, and a key on
-- "policy_event"."post_id" to the new post table (the last statement). No existing row is read, changed or removed.
-- Taken back, if ever needed, by dropping the key, the trigger, its function and the six tables (in a later migration:
-- nothing else uses them yet).
--
-- Written by hand from src/schema/content.ts and src/schema/audit-event.ts, like 0007 and 0008 (§13 A4): the keys
-- inline, and the app role's grants. Each table's row-level security is §13's policy, as in 0000. Rules the Drizzle
-- schema can't hold, or holds only in part:
-- - "post_version", "render" and "audit_event" are append-only (§13): the app role reads and adds rows, and holds no
--   UPDATE or DELETE, so it can't change or remove one. Deleting a post, a brand or a workspace still removes what
--   belongs to it: Postgres runs a key's action as the table's owner.
-- - The app role changes only what the app changes: never a row's id, workspace, brand, batch or post (no grant on
--   those columns), so nothing moves to another workspace or batch.
-- - Each key to a parent names the workspace too, so a row of one workspace can't point at another's batch, idea, post,
--   brand or member (Postgres checks keys past row-level security). A post's key to its batch names the brand as well:
--   a post's brand is its batch's, and its kit version is that brand's.
-- - A post's key to its kit version is checked when the transaction commits (DEFERRABLE INITIALLY DEFERRED). Deleting
--   a brand or a workspace removes its kit versions and its posts by separate cascades, and each cascade's own checks
--   run when that cascade ends, in an order Postgres doesn't promise: checked at once, the key would refuse the kit
--   version's removal while the posts were still there. At commit the posts are gone too. A kit version a post still
--   uses can't be deleted on its own: that is refused at commit.
-- - When a member leaves, an idea or a post is deleted, only the column that named it is set to null
--   (`ON DELETE SET NULL (column)`), which keeps the row in its workspace: Drizzle's schema says `set null`. An audit
--   event outlives its post and its actor.
-- - "post"."status" moves only along @lzp/core's moves (§11) for the brand's approval mode, and a new post starts as
--   generating (the trigger, a second wall behind packages/db's `movePostStatus`). Each change writes its audit event in
--   the same statement, naming the actor the unit of work set (`app.actor_kind`, `app.actor_id`); a change with no
--   actor is refused. src/schema/content.test.ts checks the list below against @lzp/core's.
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "batch" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	"job" text NOT NULL,
	"period_start" date,
	"period_end" date,
	"owner_id" uuid,
	"source_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batch_brand_fk" FOREIGN KEY ("brand_id","workspace_id") REFERENCES "public"."brand"("id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "batch_owner_fk" FOREIGN KEY ("workspace_id","owner_id") REFERENCES "public"."member"("workspace_id","user_id") ON DELETE SET NULL ("owner_id") ON UPDATE no action,
	CONSTRAINT "batch_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "batch_id_brand_id_workspace_id_unique" UNIQUE("id","brand_id","workspace_id"),
	CONSTRAINT "batch_job_check" CHECK (job in ('calendar', 'one-off', 'link', 'holidays', 'sample')),
	CONSTRAINT "batch_period_check" CHECK ((period_start is null) = (period_end is null) and period_end >= period_start),
	CONSTRAINT "batch_source_url_check" CHECK (source_url ~ '^https?://' and length(source_url) <= 2000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "idea" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"layout" text NOT NULL,
	"pillar" text,
	"hook" text NOT NULL,
	"networks" text[] NOT NULL,
	"languages" text[] NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idea_batch_fk" FOREIGN KEY ("batch_id","workspace_id") REFERENCES "public"."batch"("id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "idea_id_batch_id_workspace_id_unique" UNIQUE("id","batch_id","workspace_id"),
	CONSTRAINT "idea_networks_check" CHECK (cardinality(networks) >= 1),
	CONSTRAINT "idea_languages_check" CHECK (languages <@ array['en', 'bn']::text[] and cardinality(languages) between 1 and 2),
	CONSTRAINT "idea_status_check" CHECK (status in ('planned', 'dropped', 'generated'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	"idea_id" uuid,
	"language" text NOT NULL,
	"linked_post_id" uuid,
	"networks" text[] NOT NULL,
	"date" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'generating' NOT NULL,
	"status_reason" text,
	"current_version" bigint,
	"kit_version" bigint NOT NULL,
	"flags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_batch_fk" FOREIGN KEY ("batch_id","brand_id","workspace_id") REFERENCES "public"."batch"("id","brand_id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "post_idea_fk" FOREIGN KEY ("idea_id","batch_id","workspace_id") REFERENCES "public"."idea"("id","batch_id","workspace_id") ON DELETE SET NULL ("idea_id") ON UPDATE no action,
	CONSTRAINT "post_linked_post_fk" FOREIGN KEY ("linked_post_id","workspace_id") REFERENCES "public"."post"("id","workspace_id") ON DELETE SET NULL ("linked_post_id") ON UPDATE no action,
	CONSTRAINT "post_kit_version_fk" FOREIGN KEY ("brand_id","kit_version") REFERENCES "public"."brand_kit_version"("brand_id","version") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "post_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "post_language_check" CHECK (language in ('en', 'bn')),
	CONSTRAINT "post_linked_post_check" CHECK (linked_post_id <> id),
	CONSTRAINT "post_networks_check" CHECK (cardinality(networks) >= 1),
	CONSTRAINT "post_status_check" CHECK (status in ('generating', 'needs-fix', 'in-review', 'with-client', 'changes-requested', 'approved', 'exported', 'failed')),
	CONSTRAINT "post_status_reason_check" CHECK (length(status_reason) <= 2000),
	CONSTRAINT "post_current_version_check" CHECK (current_version >= 1),
	CONSTRAINT "post_kit_version_check" CHECK (kit_version >= 1),
	CONSTRAINT "post_flags_check" CHECK (jsonb_typeof(flags) = 'object')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post_version" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"version" bigint NOT NULL,
	"content" jsonb NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" uuid,
	"author_task" text,
	"reason" text,
	"changed_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_version_post_fk" FOREIGN KEY ("post_id","workspace_id") REFERENCES "public"."post"("id","workspace_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "post_version_author_fk" FOREIGN KEY ("workspace_id","author_id") REFERENCES "public"."member"("workspace_id","user_id") ON DELETE SET NULL ("author_id") ON UPDATE no action,
	CONSTRAINT "post_version_post_id_workspace_id_version_unique" UNIQUE("post_id","workspace_id","version"),
	CONSTRAINT "post_version_version_check" CHECK (version >= 1),
	CONSTRAINT "post_version_content_check" CHECK (jsonb_typeof(content) = 'object'),
	CONSTRAINT "post_version_author_check" CHECK ((author_kind = 'member' and author_task is null) or (author_kind = 'ai' and author_id is null and author_task ~ '^[a-zA-Z][a-zA-Z0-9.-]{0,63}$')),
	CONSTRAINT "post_version_reason_check" CHECK (length(reason) <= 2000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "render" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"size" text NOT NULL,
	"format" text NOT NULL,
	"storage_key" text NOT NULL,
	"fit_report" jsonb,
	"renderer_version" text NOT NULL,
	"look_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "render_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "render_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "render_content_hash_check" CHECK (content_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "render_size_check" CHECK (size ~ '^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$'),
	CONSTRAINT "render_format_check" CHECK (format in ('png', 'jpg', 'pdf', 'webp')),
	CONSTRAINT "render_storage_key_check" CHECK (storage_key = 'ws/' || workspace_id::text || '/renders/' || content_hash || '.' || format)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "audit_event" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" uuid,
	"review_link_id" uuid,
	"post_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_event_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "audit_event_actor_fk" FOREIGN KEY ("workspace_id","actor_user_id") REFERENCES "public"."member"("workspace_id","user_id") ON DELETE SET NULL ("actor_user_id") ON UPDATE no action,
	CONSTRAINT "audit_event_post_fk" FOREIGN KEY ("post_id","workspace_id") REFERENCES "public"."post"("id","workspace_id") ON DELETE SET NULL ("post_id") ON UPDATE no action,
	CONSTRAINT "audit_event_action_check" CHECK (action ~ '^[a-z][a-z0-9.-]{0,63}$'),
	CONSTRAINT "audit_event_actor_kind_check" CHECK (actor_kind in ('member', 'reviewer', 'system')),
	CONSTRAINT "audit_event_actor_check" CHECK ((actor_kind = 'member' and review_link_id is null) or (actor_kind = 'reviewer' and actor_user_id is null) or (actor_kind = 'system' and actor_user_id is null and review_link_id is null)),
	CONSTRAINT "audit_event_detail_check" CHECK (jsonb_typeof(detail) = 'object')
);
--> statement-breakpoint
-- New, empty tables, created in this same transaction: nothing waits on the lock CONCURRENTLY would avoid. Every key
-- has an index that leads with its columns (a unique constraint above, or one of these), so a cascade or a SET NULL
-- never scans a table; the others serve the Inbox and calendar (posts by status and date) and a post's History.
CREATE INDEX IF NOT EXISTS "batch_brand_id_workspace_id_idx" ON "batch" USING btree ("brand_id","workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "batch_workspace_id_owner_id_idx" ON "batch" USING btree ("workspace_id","owner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idea_batch_id_workspace_id_idx" ON "idea" USING btree ("batch_id","workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_batch_id_brand_id_workspace_id_idx" ON "post" USING btree ("batch_id","brand_id","workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_idea_id_batch_id_workspace_id_idx" ON "post" USING btree ("idea_id","batch_id","workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_linked_post_id_workspace_id_idx" ON "post" USING btree ("linked_post_id","workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_brand_id_kit_version_idx" ON "post" USING btree ("brand_id","kit_version");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_workspace_id_status_date_idx" ON "post" USING btree ("workspace_id","status","date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_version_workspace_id_author_id_idx" ON "post_version" USING btree ("workspace_id","author_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "render_workspace_id_content_hash_idx" ON "render" USING btree ("workspace_id","content_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_event_workspace_id_created_at_idx" ON "audit_event" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_event_post_id_workspace_id_created_at_idx" ON "audit_event" USING btree ("post_id","workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_event_workspace_id_actor_user_id_idx" ON "audit_event" USING btree ("workspace_id","actor_user_id");
--> statement-breakpoint
ALTER TABLE "batch" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "idea" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "post" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "post_version" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "render" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_event" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "batch" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "idea" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "post" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "post_version" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "render" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
CREATE POLICY "workspace_scope" ON "audit_event" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);
--> statement-breakpoint
-- The app role adds, reads and deletes batches, ideas and posts, and changes what the planner, the pipeline and the
-- editor change; never a row's id, workspace, brand, batch, idea, language or kit version.
GRANT SELECT, INSERT, DELETE ON "batch" TO lzp_app;
--> statement-breakpoint
GRANT UPDATE ("period_start", "period_end", "owner_id", "updated_at") ON "batch" TO lzp_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "idea" TO lzp_app;
--> statement-breakpoint
GRANT UPDATE ("date", "kind", "layout", "pillar", "hook", "networks", "languages", "status", "updated_at") ON "idea" TO lzp_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "post" TO lzp_app;
--> statement-breakpoint
GRANT UPDATE ("linked_post_id", "networks", "date", "status", "status_reason", "current_version", "flags", "updated_at") ON "post" TO lzp_app;
--> statement-breakpoint
-- Append-only (§13): read and add, never change or remove.
GRANT SELECT, INSERT ON "post_version" TO lzp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON "render" TO lzp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON "audit_event" TO lzp_app;
--> statement-breakpoint
-- The post status guard. It runs as whoever changes the post (the app role, inside its unit of work, so row-level
-- security still applies to what it reads and writes) and refuses, as a check violation:
-- - a new post that doesn't start as generating;
-- - a change of status that isn't one of the moves below for the brand's approval mode (`*`: every mode, and a brand
--   with no mode yet); the list is @lzp/core's POST_STATUS_MOVES, so an unapproved post can't become exported;
-- - a change with no actor named for this transaction: `app.actor_kind` (member, reviewer or system) and
--   `app.actor_id` (the member's user id or the review link's id; none for the system).
-- Then it writes the change's audit event, in the same statement: if that insert fails, so does the change.
CREATE OR REPLACE FUNCTION "post_status_guard"() RETURNS trigger
	LANGUAGE plpgsql
	SET search_path = pg_catalog
	AS $$
DECLARE
	v_mode text;
	v_actor_kind text;
	v_actor_id uuid;
BEGIN
	IF TG_OP = 'INSERT' THEN
		IF NEW.status IS DISTINCT FROM 'generating' THEN
			RAISE EXCEPTION 'a new post starts as generating, not %', NEW.status
				USING ERRCODE = 'check_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
		RETURN NEW;
	END IF;
	SELECT b.approval_mode INTO v_mode
		FROM public.brand b
		WHERE b.id = NEW.brand_id AND b.workspace_id = NEW.workspace_id;
	IF NOT EXISTS (
		SELECT 1
		FROM (VALUES
			('generating', 'needs-fix', '*'),
			('generating', 'failed', '*'),
			('generating', 'approved', 'none'),
			('generating', 'in-review', 'agency'),
			('generating', 'in-review', 'agency-then-client'),
			('in-review', 'approved', 'agency'),
			('in-review', 'with-client', 'agency-then-client'),
			('with-client', 'approved', 'agency-then-client'),
			('with-client', 'changes-requested', 'agency-then-client'),
			('changes-requested', 'with-client', 'agency-then-client'),
			('approved', 'exported', '*'),
			('approved', 'in-review', 'agency'),
			('approved', 'with-client', 'agency-then-client'),
			('needs-fix', 'generating', '*'),
			('failed', 'generating', '*')
		) AS m (move_from, move_to, move_mode)
		WHERE m.move_from = OLD.status AND m.move_to = NEW.status
			AND (m.move_mode = '*' OR m.move_mode = v_mode)
	) THEN
		RAISE EXCEPTION 'a post can''t go from % to % in approval mode %', OLD.status, NEW.status,
			coalesce(v_mode, '(not chosen)')
			USING ERRCODE = 'check_violation';
	END IF;
	v_actor_kind := nullif(current_setting('app.actor_kind', true), '');
	v_actor_id := nullif(current_setting('app.actor_id', true), '')::uuid;
	IF v_actor_kind IS NULL OR (v_actor_kind = 'system') = (v_actor_id IS NOT NULL) THEN
		RAISE EXCEPTION 'a post''s status changes only with its actor named'
			USING ERRCODE = 'check_violation';
	END IF;
	INSERT INTO public.audit_event
		(workspace_id, action, actor_kind, actor_user_id, review_link_id, post_id, detail)
	VALUES (
		NEW.workspace_id,
		'post.status',
		v_actor_kind,
		CASE WHEN v_actor_kind = 'member' THEN v_actor_id END,
		CASE WHEN v_actor_kind = 'reviewer' THEN v_actor_id END,
		NEW.id,
		jsonb_build_object('from', OLD.status, 'to', NEW.status, 'reason', NEW.status_reason)
	);
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "post_status_guard" BEFORE INSERT OR UPDATE OF "status" ON "post"
	FOR EACH ROW EXECUTE FUNCTION "post_status_guard"();
--> statement-breakpoint
-- "policy_event"."post_id" gets the key 0013 left for the post table (Argus F3 on #495, F1 on #498): it names a post of
-- the event's own workspace, and a post being deleted sets only "post_id" to null, so the event stays in its workspace
-- and brand (a brand's deletion still takes its events, by their brand key). "policy_event" exists and may hold rows,
-- so the key is added NOT VALID: new and changed rows are checked at once, and no scan of the old ones holds the lock.
-- 0015 validates the old ones (squawk wants that in a migration of its own). No row is changed. Taken back, if ever
-- needed, by dropping the key (in a later migration).
ALTER TABLE "policy_event" ADD CONSTRAINT "policy_event_post_fk" FOREIGN KEY ("post_id","workspace_id") REFERENCES "public"."post"("id","workspace_id") ON DELETE SET NULL ("post_id") ON UPDATE no action NOT VALID;
