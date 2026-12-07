// The policy event log (#429, §22 Controls 4, 5, 8 and 9; §13 Data model "Running and measuring"): one row per policy
// rule that fired: a flag for a human (a political topic, a health claim), a refusal (election content, an unmarked
// restricted industry, a fact without a source) or a cap hit (§22 Controls 8), with the rule's name and a note, in the
// workspace, brand and post it was about. `qc` (@lzp/ai) writes its rows through `recordPolicyEvent`; Zeus's admin
// panel reads them later (§15, M6).
//
// Written by hand in ../../migrations/0013_policy_event.sql (§13 A4), like ./ai-usage.ts. Change both together. Rules
// that live only there: the app role's grants (it reads and adds events, and never changes or removes one: it is a
// log); and the post's key, which came with the post table (0014, validated in 0015, #450): a post being deleted sets
// only `post_id` to null (`ON DELETE SET NULL (post_id)`), so the event stays in its workspace and brand.
import { sql } from 'drizzle-orm';
import {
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
import { post } from './content.ts';

/** §22 Controls 9: "every policy event (policy_events: flag, refusal, cap hit)". */
export const policyEventKinds = ['flag', 'refusal', 'cap-hit'] as const;
export type PolicyEventKind = (typeof policyEventKinds)[number];

/** A rule's name: lowercase words joined by hyphens (`election`, `health-claim`, `monthly-cap`). */
export const POLICY_RULE_PATTERN = '^[a-z][a-z0-9-]{0,63}$';
export const MAX_POLICY_NOTE = 2000;

const scope = sql.raw("workspace_id = current_setting('app.workspace_id')::uuid");
const listed = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

export const policyEvent = pgTable(
  'policy_event',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    /** The brand the event was about; none for a workspace's cap hit. */
    brandId: uuid('brand_id'),
    /** The post the event was about; none for a cap hit. */
    postId: uuid('post_id'),
    kind: text('kind', { enum: policyEventKinds }).notNull(),
    /** The policy rule that fired (`election`, `health-claim`, `restricted-industry`). */
    rule: text('rule').notNull(),
    /** What fired it, in words a person reads in the admin panel. */
    note: text('note').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The event's brand is in the event's own workspace: Postgres checks keys past row-level security. A brand's
    // events go with it, as its posts do (§13 Data model: deleting a brand deletes its posts).
    foreignKey({
      name: 'policy_event_brand_fk',
      columns: [t.brandId, t.workspaceId],
      foreignColumns: [brand.id, brand.workspaceId],
    }).onDelete('cascade'),
    // The event's post, in the event's own workspace too; the migration sets only `post_id` to null when it is deleted.
    foreignKey({
      name: 'policy_event_post_fk',
      columns: [t.postId, t.workspaceId],
      foreignColumns: [post.id, post.workspaceId],
    }).onDelete('set null'),
    // A workspace's events over a period (the admin panel), and the workspace key's cascade.
    index('policy_event_workspace_id_created_at_idx').on(t.workspaceId, t.createdAt),
    check('policy_event_kind_check', sql.raw(`kind in (${listed(policyEventKinds)})`)),
    check('policy_event_rule_check', sql.raw(`rule ~ '${POLICY_RULE_PATTERN}'`)),
    check(
      'policy_event_note_check',
      sql.raw(`char_length(note) between 1 and ${String(MAX_POLICY_NOTE)}`),
    ),
    // §13's policy, as §13 writes it.
    pgPolicy('workspace_scope', { for: 'all', using: scope, withCheck: scope }),
  ],
);
