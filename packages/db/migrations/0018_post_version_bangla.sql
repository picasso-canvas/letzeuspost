-- The banglaJudge scores of a post's version (#430, §09 Native Bangla): the five scores of the rubric (naturalness,
-- spelling and grammar, register, cultural fit, clarity, each 1 to 5), the judge's notes and the version of its prompt,
-- kept with the version they judged so the admin panel and the weekly Bangla review (M6) can read them. All seven are
-- empty on a version nobody judged (an English post, a member's edit), or all set; a score below 4 has a note.
-- Expand only: seven new nullable columns with no default, so no row is rewritten and every version that exists stays
-- unjudged; and a check added NOT VALID, so adding it reads no row (0019 validates it apart, as squawk wants). Taken
-- back, if ever needed, by dropping the columns, and the check with them (in a later migration); no running code before
-- this one reads or writes them.
--
-- Written by hand (§13 A4); src/schema/content.ts declares the columns and the check. Grants: 0014 gives the app role
-- SELECT and INSERT on the whole "post_version" table and nothing else, so it adds a version with its scores and can
-- never change them, like the rest of the version (append-only, §13).
--
-- Runs as the owner role, inside the migrator's transaction; SET LOCAL ends with it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '60s';
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_naturalness" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_spelling_grammar" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_register" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_cultural_fit" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_clarity" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_notes" text[];
--> statement-breakpoint
ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_judge_version" bigint;
--> statement-breakpoint
ALTER TABLE "post_version" ADD CONSTRAINT "post_version_bangla_check" CHECK ((bangla_naturalness is null and bangla_spelling_grammar is null and bangla_register is null and bangla_cultural_fit is null and bangla_clarity is null and bangla_notes is null and bangla_judge_version is null) or (bangla_naturalness is not null and bangla_spelling_grammar is not null and bangla_register is not null and bangla_cultural_fit is not null and bangla_clarity is not null and bangla_notes is not null and bangla_judge_version is not null and bangla_naturalness between 1 and 5 and bangla_spelling_grammar between 1 and 5 and bangla_register between 1 and 5 and bangla_cultural_fit between 1 and 5 and bangla_clarity between 1 and 5 and bangla_judge_version >= 1 and cardinality(bangla_notes) <= 10 and array_position(bangla_notes, null) is null and length(array_to_string(bangla_notes, '')) <= 6000 and (least(bangla_naturalness, bangla_spelling_grammar, bangla_register, bangla_cultural_fit, bangla_clarity) >= 4 or cardinality(bangla_notes) >= 1))) NOT VALID;
