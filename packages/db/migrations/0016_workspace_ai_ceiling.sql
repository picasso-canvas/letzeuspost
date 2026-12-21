-- The workspace's raised AI cost ceiling (#431, §22 Controls 8: "Zeus can raise a workspace's ceiling"): a nullable
-- "ai_ceiling_micro_usd" on "workspace", in micro-dollars, which replaces the plan's monthly ceiling when it is set.
-- Expand only: one new nullable column with no default, so no row is rewritten and every workspace keeps its plan's
-- ceiling; and a trigger that reads only the row it guards. Taken back, if ever needed, by dropping the trigger, its
-- function and the column (in a later migration); no running code before this one reads them.
--
-- Written by hand (§13 A4); src/schema/accounts.ts declares the column. The rule the Drizzle schema can't hold is who
-- sets it: the app role holds UPDATE on the whole "workspace" table (0000), so a column grant can't keep the column
-- from it. The trigger, like 0000's "user_platform_admin_guard", lets only the table's owner (the owner role, which
-- runs the migrations and Zeus's admin tasks) set or change it, and only to more than 0; any other role that writes a
-- workspace leaves it as it is (null on a new one).
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN IF NOT EXISTS "ai_ceiling_micro_usd" bigint;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "workspace_ai_ceiling_guard"() RETURNS trigger
	LANGUAGE plpgsql
	SET search_path = pg_catalog
	AS $$
BEGIN
	IF TG_OP = 'INSERT' AND NEW.ai_ceiling_micro_usd IS NULL THEN
		RETURN NEW;
	END IF;
	IF TG_OP = 'UPDATE' AND NEW.ai_ceiling_micro_usd IS NOT DISTINCT FROM OLD.ai_ceiling_micro_usd THEN
		RETURN NEW;
	END IF;
	IF NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = TG_RELID), 'USAGE') THEN
		RAISE EXCEPTION 'only the owner role sets "workspace".ai_ceiling_micro_usd' USING ERRCODE = 'insufficient_privilege';
	END IF;
	IF NEW.ai_ceiling_micro_usd IS NOT NULL AND NEW.ai_ceiling_micro_usd <= 0 THEN
		RAISE EXCEPTION '"workspace".ai_ceiling_micro_usd is more than 0' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "workspace_ai_ceiling_guard" BEFORE INSERT OR UPDATE OF "ai_ceiling_micro_usd" ON "workspace"
	FOR EACH ROW EXECUTE FUNCTION "workspace_ai_ceiling_guard"();
