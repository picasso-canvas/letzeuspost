// The content tables (#450; §13 Data model, Content; §07 Posts; §11 Post statuses): a batch (one run of a job, §04),
// the ideas its plan holds, the posts made from them, every version of each post, and the renders the versions share.
//
// Written by hand in ../../migrations/0014_content.sql (§13 A4), like ./brands.ts, and `post_version`'s banglaJudge
// scores in 0018 and 0019 (#430). Change both together. Rules that live only there:
// - the app role's grants: it reads and adds a post's versions and the renders, and never changes or removes one
//   (`post_version` is append-only, §13); it never moves a batch, idea or post to another workspace, brand or batch;
// - the post status guard: a trigger that lets `post.status` move only along @lzp/core's moves (§11) for the brand's
//   approval mode, refuses a change with no actor named, and writes the `audit_event` for each change (./audit-event.ts);
// - a member leaving sets only the column that named them to null (`ON DELETE SET NULL (column)`), which keeps the row
//   in its workspace; Drizzle can't declare the column list, so its schema says `set null`.
//
// Each key to a parent names the workspace too, so a row of one workspace can't point at another's batch, idea, post or
// brand: Postgres checks keys past row-level security.
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { member, workspace } from './accounts.ts';
import { brand, brandKitVersion } from './brands.ts';

/** §04's jobs J1–J4 (a month's calendar, a one-off post, posts from a link, the holidays), and §23's sample batch. */
export const batchJobs = ['calendar', 'one-off', 'link', 'holidays', 'sample'] as const;
export type BatchJob = (typeof batchJobs)[number];

/** An idea in a batch's plan: still planned, dropped by the editor, or made into its posts. */
export const ideaStatuses = ['planned', 'dropped', 'generated'] as const;
export type IdeaStatus = (typeof ideaStatuses)[number];

/** §11's statuses, as @lzp/core's `POST_STATUSES` holds them (./content.test.ts checks they match). */
export const postStatuses = [
  'generating',
  'needs-fix',
  'in-review',
  'with-client',
  'changes-requested',
  'approved',
  'exported',
  'failed',
] as const;
export type PostStatusValue = (typeof postStatuses)[number];

/** A post is written in English or in Bangla (principle 6: Bangla is written natively, as its own post). */
export const postLanguages = ['en', 'bn'] as const;
export type PostLanguage = (typeof postLanguages)[number];

/** Who made a version: a member editing, or an AI task (§09) writing or rewriting. */
export const postVersionAuthorKinds = ['member', 'ai'] as const;
export type PostVersionAuthorKind = (typeof postVersionAuthorKinds)[number];

/** §13 File storage: `ws/<workspace>/renders/<hash>.{png,jpg,pdf,webp}`. */
export const renderFormats = ['png', 'jpg', 'pdf', 'webp'] as const;
export type RenderFormat = (typeof renderFormats)[number];

const time = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);
const scope = sql.raw("workspace_id = current_setting('app.workspace_id')::uuid");
/** §13's policy, as §13 writes it. */
const workspaceScope = () =>
  pgPolicy('workspace_scope', { for: 'all', using: scope, withCheck: scope });
const listed = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

export const batch = pgTable(
  'batch',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    brandId: uuid('brand_id').notNull(),
    job: text('job', { enum: batchJobs }).notNull(),
    /** The days the batch's posts fall in (a month for a calendar); both empty for a job with no period. */
    periodStart: date('period_start', { mode: 'string' }),
    periodEnd: date('period_end', { mode: 'string' }),
    /** The member it belongs to (replies and alerts go to them, §11); empty once they leave the workspace. */
    ownerId: uuid('owner_id'),
    /** The page a job from a link (J3) was made from. */
    sourceUrl: text('source_url'),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'batch_brand_fk',
      columns: [t.brandId, t.workspaceId],
      foreignColumns: [brand.id, brand.workspaceId],
    }).onDelete('cascade'),
    // The owner is a member of the batch's workspace; the migration sets only `owner_id` to null when they leave.
    foreignKey({
      name: 'batch_owner_fk',
      columns: [t.workspaceId, t.ownerId],
      foreignColumns: [member.workspaceId, member.userId],
    }).onDelete('set null'),
    // What an idea's key points at, and a post's (which names the brand too, so a post's brand is its batch's).
    unique('batch_id_workspace_id_unique').on(t.id, t.workspaceId),
    unique('batch_id_brand_id_workspace_id_unique').on(t.id, t.brandId, t.workspaceId),
    index('batch_brand_id_workspace_id_idx').on(t.brandId, t.workspaceId),
    index('batch_workspace_id_owner_id_idx').on(t.workspaceId, t.ownerId),
    check('batch_job_check', sql.raw(`job in (${listed(batchJobs)})`)),
    check(
      'batch_period_check',
      sql.raw('(period_start is null) = (period_end is null) and period_end >= period_start'),
    ),
    check(
      'batch_source_url_check',
      sql.raw("source_url ~ '^https?://' and length(source_url) <= 2000"),
    ),
    workspaceScope(),
  ],
);

export const idea = pgTable(
  'idea',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    /** When the post goes out (§07). */
    date: time('date').notNull(),
    /** The post kind and layout (§07, §08), checked by @lzp/core's schemas when written. */
    kind: text('kind').notNull(),
    layout: text('layout').notNull(),
    /** The brand's content pillar it serves (§06), if any. */
    pillar: text('pillar'),
    hook: text('hook').notNull(),
    networks: text('networks').array().notNull(),
    languages: text('languages').array().notNull(),
    status: text('status', { enum: ideaStatuses }).notNull().default('planned'),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'idea_batch_fk',
      columns: [t.batchId, t.workspaceId],
      foreignColumns: [batch.id, batch.workspaceId],
    }).onDelete('cascade'),
    // What a post's key points at: an idea of the post's own batch.
    unique('idea_id_batch_id_workspace_id_unique').on(t.id, t.batchId, t.workspaceId),
    index('idea_batch_id_workspace_id_idx').on(t.batchId, t.workspaceId),
    check('idea_networks_check', sql.raw('cardinality(networks) >= 1')),
    check(
      'idea_languages_check',
      sql.raw(
        `languages <@ array[${listed(postLanguages)}]::text[] and cardinality(languages) between 1 and 2`,
      ),
    ),
    check('idea_status_check', sql.raw(`status in (${listed(ideaStatuses)})`)),
    workspaceScope(),
  ],
);

export const post = pgTable(
  'post',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    brandId: uuid('brand_id').notNull(),
    /** The idea it was made from; empty for a post that had none, or once the idea is removed. */
    ideaId: uuid('idea_id'),
    language: text('language', { enum: postLanguages }).notNull(),
    /** Its other-language twin (§11 Linked EN + BN posts). */
    linkedPostId: uuid('linked_post_id'),
    networks: text('networks').array().notNull(),
    date: time('date').notNull(),
    /** Moved only along §11's moves (@lzp/core's `checkStatusMove`, and the trigger in 0014). */
    status: text('status', { enum: postStatuses }).notNull().default('generating'),
    /** Why it is where it is, in plain words (§11: Failed "with a plain reason"; a Needs a fix reason). */
    statusReason: text('status_reason'),
    /** The number of the version the post shows; empty until its first version is written. */
    currentVersion: bigint('current_version', { mode: 'number' }),
    /** The brand kit version it was made with (§06), so a later kit change doesn't rewrite it. */
    kitVersion: bigint('kit_version', { mode: 'number' }).notNull(),
    /** QC's and the editor's flags (§09, §11): claims confirmed, consent ticked, warnings acknowledged. */
    flags: jsonb('flags')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    // The batch, its brand and the workspace together: a post's brand is always its batch's.
    foreignKey({
      name: 'post_batch_fk',
      columns: [t.batchId, t.brandId, t.workspaceId],
      foreignColumns: [batch.id, batch.brandId, batch.workspaceId],
    }).onDelete('cascade'),
    // An idea of the same batch; the migration sets only `idea_id` to null when the idea goes.
    foreignKey({
      name: 'post_idea_fk',
      columns: [t.ideaId, t.batchId, t.workspaceId],
      foreignColumns: [idea.id, idea.batchId, idea.workspaceId],
    }).onDelete('set null'),
    // A post of the same workspace; the migration sets only `linked_post_id` to null when it goes.
    foreignKey({
      name: 'post_linked_post_fk',
      columns: [t.linkedPostId, t.workspaceId],
      foreignColumns: [t.id, t.workspaceId],
    }).onDelete('set null'),
    // A saved version of the post's own brand's kit (the brand is the batch's, in the post's workspace, above). The
    // migration checks it at commit (DEFERRABLE INITIALLY DEFERRED), so deleting a brand or a workspace, which removes
    // the kit versions and the posts by separate cascades, succeeds; Drizzle can't declare it.
    foreignKey({
      name: 'post_kit_version_fk',
      columns: [t.brandId, t.kitVersion],
      foreignColumns: [brandKitVersion.brandId, brandKitVersion.version],
    }),
    // What a version's, an audit event's and a linked post's keys point at.
    unique('post_id_workspace_id_unique').on(t.id, t.workspaceId),
    index('post_batch_id_brand_id_workspace_id_idx').on(t.batchId, t.brandId, t.workspaceId),
    index('post_idea_id_batch_id_workspace_id_idx').on(t.ideaId, t.batchId, t.workspaceId),
    index('post_linked_post_id_workspace_id_idx').on(t.linkedPostId, t.workspaceId),
    index('post_brand_id_kit_version_idx').on(t.brandId, t.kitVersion),
    // The Inbox and the calendar: a workspace's posts by status and date (§04).
    index('post_workspace_id_status_date_idx').on(t.workspaceId, t.status, t.date),
    check('post_language_check', sql.raw(`language in (${listed(postLanguages)})`)),
    check('post_linked_post_check', sql.raw('linked_post_id <> id')),
    check('post_networks_check', sql.raw('cardinality(networks) >= 1')),
    check('post_status_check', sql.raw(`status in (${listed(postStatuses)})`)),
    check('post_status_reason_check', sql.raw('length(status_reason) <= 2000')),
    check('post_current_version_check', sql.raw('current_version >= 1')),
    check('post_kit_version_check', sql.raw('kit_version >= 1')),
    check('post_flags_check', sql.raw("jsonb_typeof(flags) = 'object'")),
    workspaceScope(),
  ],
);

/** The columns of a version's `banglaJudge` scores, in the rubric's order (§09). */
const BANGLA_SCORES =
  'bangla_naturalness, bangla_spelling_grammar, bangla_register, bangla_cultural_fit, bangla_clarity';
const banglaColumns = [...BANGLA_SCORES.split(', '), 'bangla_notes', 'bangla_judge_version'];
/**
 * A judgement is whole or absent: every column empty, or every one set (named `is not null`, so a NULL can't make the
 * check pass), each score 1 to 5, at most 10 notes, none of them null and 6000 characters in all, and a note when any
 * score is below 4 (§09: the notes go to the editor). 0018 adds it NOT VALID; 0019 validates it.
 */
const BANGLA_CHECK = [
  `(${banglaColumns.map((column) => `${column} is null`).join(' and ')})`,
  ' or (',
  [
    ...banglaColumns.map((column) => `${column} is not null`),
    ...BANGLA_SCORES.split(', ').map((column) => `${column} between 1 and 5`),
    'bangla_judge_version >= 1',
    'cardinality(bangla_notes) <= 10',
    'array_position(bangla_notes, null) is null',
    "length(array_to_string(bangla_notes, '')) <= 6000",
    `(least(${BANGLA_SCORES}) >= 4 or cardinality(bangla_notes) >= 1)`,
  ].join(' and '),
  ')',
].join('');

export const postVersion = pgTable(
  'post_version',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    postId: uuid('post_id').notNull(),
    /** 1 for the first, then one more for each (§11: edits within 60 seconds make one version). */
    version: bigint('version', { mode: 'number' }).notNull(),
    /** The post as post.json v2 (§07), checked by @lzp/core's post schema before it is written. */
    content: jsonb('content').notNull(),
    authorKind: text('author_kind', { enum: postVersionAuthorKinds }).notNull(),
    /** The member who made it; empty for an AI task's, or once they leave the workspace. */
    authorId: uuid('author_id'),
    /** The AI task that made it (§09: `writePost`, `rewrite`); empty for a member's. */
    authorTask: text('author_task'),
    /** Why, in words History shows ("AI rewrite: shorter", "Restored version 3", "Typo fixed after approval"). */
    reason: text('reason'),
    /** The fields the version changed (§11: "which fields changed"). */
    changedFields: text('changed_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // `banglaJudge`'s scores of a Bangla version (#430, §09 Native Bangla; added by 0018), each 1 to 5, its notes ("Label:
    // note") and its prompt's version, for the admin panel and the weekly Bangla review (M6). All empty on a version
    // nobody judged (an English post, a member's edit), or all set: `post_version_bangla_check`.
    banglaNaturalness: bigint('bangla_naturalness', { mode: 'number' }),
    banglaSpellingGrammar: bigint('bangla_spelling_grammar', { mode: 'number' }),
    banglaRegister: bigint('bangla_register', { mode: 'number' }),
    banglaCulturalFit: bigint('bangla_cultural_fit', { mode: 'number' }),
    banglaClarity: bigint('bangla_clarity', { mode: 'number' }),
    banglaNotes: text('bangla_notes').array(),
    banglaJudgeVersion: bigint('bangla_judge_version', { mode: 'number' }),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'post_version_post_fk',
      columns: [t.postId, t.workspaceId],
      foreignColumns: [post.id, post.workspaceId],
    }).onDelete('cascade'),
    // The author is a member of the version's workspace; the migration sets only `author_id` to null when they leave.
    foreignKey({
      name: 'post_version_author_fk',
      columns: [t.workspaceId, t.authorId],
      foreignColumns: [member.workspaceId, member.userId],
    }).onDelete('set null'),
    unique('post_version_post_id_workspace_id_version_unique').on(
      t.postId,
      t.workspaceId,
      t.version,
    ),
    index('post_version_workspace_id_author_id_idx').on(t.workspaceId, t.authorId),
    check('post_version_version_check', sql.raw('version >= 1')),
    check('post_version_content_check', sql.raw("jsonb_typeof(content) = 'object'")),
    check(
      'post_version_author_check',
      sql.raw(
        "(author_kind = 'member' and author_task is null) or (author_kind = 'ai' and author_id is null and author_task ~ '^[a-zA-Z][a-zA-Z0-9.-]{0,63}$')",
      ),
    ),
    check('post_version_reason_check', sql.raw('length(reason) <= 2000')),
    check('post_version_bangla_check', sql.raw(BANGLA_CHECK)),
    workspaceScope(),
  ],
);

export const render = pgTable(
  'render',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** Of everything the render was made from, in lowercase hex: every version with the same hash reuses it (§13). */
    contentHash: text('content_hash').notNull(),
    /** Width by height in pixels, like `1080x1350`. */
    size: text('size').notNull(),
    format: text('format', { enum: renderFormats }).notNull(),
    /** `ws/<workspace>/renders/<hash>.<format>` (§13 File storage). */
    storageKey: text('storage_key').notNull(),
    /** What the fit script measured (§08). */
    fitReport: jsonb('fit_report'),
    rendererVersion: text('renderer_version').notNull(),
    lookVersion: text('look_version').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'render_workspace_fk',
      columns: [t.workspaceId],
      foreignColumns: [workspace.id],
    }).onDelete('cascade'),
    unique('render_storage_key_unique').on(t.storageKey),
    index('render_workspace_id_content_hash_idx').on(t.workspaceId, t.contentHash),
    check('render_content_hash_check', sql.raw("content_hash ~ '^[0-9a-f]{64}$'")),
    check('render_size_check', sql.raw("size ~ '^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$'")),
    check('render_format_check', sql.raw(`format in (${listed(renderFormats)})`)),
    check(
      'render_storage_key_check',
      sql.raw(
        "storage_key = 'ws/' || workspace_id::text || '/renders/' || content_hash || '.' || format",
      ),
    ),
    workspaceScope(),
  ],
);
