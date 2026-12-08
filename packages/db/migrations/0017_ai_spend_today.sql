-- The global daily AI cap's read (#431, §22 Controls 8; Zeus's answer on #431, 2026-12-08): "ai_spend_today()", one
-- number, what every workspace's AI calls have cost so far today (the UTC day, by the database's clock), in
-- micro-dollars. The app role reads "ai_usage" only through row-level security, one workspace at a time, so the sum
-- across workspaces is a definer function owned by the owner role (which owns "ai_usage", without FORCE ROW LEVEL
-- SECURITY, so it reads every row). It takes no argument and returns one bigint: the app role learns the day's total
-- and nothing else, no row, no workspace, no other period.
-- Expand only: one new function no running code calls yet; no table, row or policy changes. Taken back, if ever needed,
-- by dropping the function (in a later migration).
--
-- Written by hand (§13 A4); Drizzle's schema holds no functions, so meta/0017_snapshot.json is 0016's.
-- - search_path is pinned to pg_catalog and the table named with its schema, so no object a caller creates is found
--   in its place.
-- - EXECUTE goes from PUBLIC (which every new function grants it to) and only to lzp_app; lzp_auth gets nothing.
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."ai_spend_today"() RETURNS bigint
	LANGUAGE sql
	STABLE
	SECURITY DEFINER
	SET search_path = pg_catalog
	AS $$
	SELECT coalesce(sum(cost_micro_usd), 0)::bigint
	  FROM public.ai_usage
	 WHERE created_at >= date_trunc('day', now(), 'UTC')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."ai_spend_today"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."ai_spend_today"() TO lzp_app;
