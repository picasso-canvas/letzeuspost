// The AI usage log (#404, §09 Cost, §13 Data model "Running and measuring", §22 Controls 9): one row per AI call, with
// its task, model, prompt version, input / output / cache-read / cache-write tokens and its cost in micro-dollars (§13: money is integer
// micro-dollars), in the workspace and brand the call was scoped to (§22 Controls 7). Zeus's admin panel and the cost
// caps (§22 Controls 8) read it later; @lzp/ai's runner writes it, through `recordAiUsage`.
//
// Written by hand in ../../migrations/0011_ai_usage.sql (§13 A4), like ./brands.ts. Change both together. Two rules live
// only there: the app role's grants (it reads and adds calls, and never changes or removes one: it is a log); and that
// deleting a brand empties only `brand_id` (Postgres's `ON DELETE SET NULL (column)`, which Drizzle can't declare), so
// a workspace's spend still counts after the brand is gone.
//
// Not here yet: the post a call was for (§09 Cost) comes as a nullable column with its key when the post table exists.
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { workspace } from './accounts.ts';
import { brand } from './brands.ts';

const scope = sql.raw("workspace_id = current_setting('app.workspace_id')::uuid");
/** Counts are bigint, like brand_kit_version's version: squawk prefers it, and no count can outgrow it. */
const count = (name: string) => bigint(name, { mode: 'number' });

export const aiUsage = pgTable(
  'ai_usage',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    /** The brand the call was for; every call names one (`recordAiUsage`), and it empties when the brand is deleted. */
    brandId: uuid('brand_id'),
    /** The §09 task, a key of config/models.ts (`brandProfile`). */
    task: text('task').notNull(),
    /** The model id as Anthropic publishes it (`claude-opus-5-5`). */
    model: text('model').notNull(),
    /** The version of the task's prompt the call used (§09 How prompts are built). */
    promptVersion: count('prompt_version').notNull(),
    inputTokens: count('input_tokens').notNull(),
    outputTokens: count('output_tokens').notNull(),
    /** Tokens read from the prompt cache. */
    cachedTokens: count('cached_tokens').notNull(),
    /** Tokens written to the prompt cache, priced apart from plain input. */
    cacheWriteTokens: count('cache_write_tokens').notNull(),
    /** From config/models.ts's price table, rounded up to a whole micro-dollar. */
    costMicroUsd: bigint('cost_micro_usd', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The call's brand is in the call's own workspace: Postgres checks keys past row-level security.
    foreignKey({
      name: 'ai_usage_brand_fk',
      columns: [t.brandId, t.workspaceId],
      foreignColumns: [brand.id, brand.workspaceId],
    }).onDelete('set null'),
    // A workspace's spend over a period (the caps, the admin panel).
    index('ai_usage_workspace_id_created_at_idx').on(t.workspaceId, t.createdAt),
    check('ai_usage_prompt_version_check', sql.raw('prompt_version >= 1')),
    check(
      'ai_usage_counts_check',
      sql.raw(
        'input_tokens >= 0 and output_tokens >= 0 and cached_tokens >= 0 and cache_write_tokens >= 0 and cost_micro_usd >= 0',
      ),
    ),
    // §13's policy, as §13 writes it.
    pgPolicy('workspace_scope', { for: 'all', using: scope, withCheck: scope }),
  ],
);
