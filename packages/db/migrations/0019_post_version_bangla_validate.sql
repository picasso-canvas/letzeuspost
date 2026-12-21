-- Validates the check 0018 added NOT VALID on "post_version"'s banglaJudge scores (#430), so the rows that were there
-- before it are checked too and Postgres counts the check as whole.
-- Expand only: no row is changed. VALIDATE CONSTRAINT reads "post_version" under a SHARE UPDATE EXCLUSIVE lock, which
-- lets reads and writes go on (squawk wants it in a migration apart from the one that added the check). The migrator
-- runs every pending file in one transaction, so a deploy that applies 0018 and 0019 together holds 0018's lock until
-- both are done. Every row written before 0018 has its seven columns empty, which the check accepts; one that didn't
-- would fail the migration whole, and nothing would be applied. Taken back, if ever needed, with the check (0018).
--
-- Written by hand (§13 A4); src/schema/content.ts declares the check, and meta/0019_snapshot.json is 0018's.
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "post_version" VALIDATE CONSTRAINT "post_version_bangla_check";
