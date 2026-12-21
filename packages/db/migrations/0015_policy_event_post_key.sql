-- Validates the key 0014 added NOT VALID on "policy_event"."post_id" (#450; Argus F3 on #495, F1 on #498), so the rows
-- that were there before it are checked too and Postgres counts the key as whole.
-- Expand only: no row is changed. VALIDATE CONSTRAINT reads "policy_event" under a SHARE UPDATE EXCLUSIVE lock, which
-- lets reads and writes go on (squawk wants it in a migration apart from the one that added the key). The migrator runs
-- every pending file in one transaction, so a deploy that applies 0014 and 0015 together holds 0014's lock until both
-- are done: the table is one row per policy rule that fired, and the read is short. Before 0014 no
-- running code wrote a "post_id" (no job runs qc yet), so every row it reads names no post; one that named a post that
-- doesn't exist would fail the migration whole, and nothing would be applied. Taken back, if ever needed, with the key
-- (0014).
--
-- Written by hand (§13 A4); src/schema/policy-event.ts declares the key, and meta/0015_snapshot.json is 0014's.
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "policy_event" VALIDATE CONSTRAINT "policy_event_post_fk";
