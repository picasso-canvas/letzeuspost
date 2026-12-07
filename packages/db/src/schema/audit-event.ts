// The audit log (§13 Data model, Running and measuring: `audit_event`, append-only: who, what, when, from which
// account or link; §11 What gets recorded). #450 adds it for the first thing it records: every change of a post's
// status, which the post status guard in ../../migrations/0014_content.sql writes in the same statement as the change.
// Approvals, links sent, revoked or replaced, and edits after approval (§11) join it with their features.
//
// Written by hand in 0014 with ./content.ts. Rules that live only there: the app role reads and adds events, and never
// changes or removes one (append-only); a member leaving, or a post being deleted, sets only the column that named them
// to null (`ON DELETE SET NULL (column)`), so the event itself stays.
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { member, workspace } from './accounts.ts';
import { post } from './content.ts';

/** Who acted: a member of the workspace, a client's reviewer through a review link (§11), or the app itself (a job). */
export const auditActorKinds = ['member', 'reviewer', 'system'] as const;
export type AuditActorKind = (typeof auditActorKinds)[number];

const scope = sql.raw("workspace_id = current_setting('app.workspace_id')::uuid");
const listed = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

export const auditEvent = pgTable(
  'audit_event',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    workspaceId: uuid('workspace_id').notNull(),
    /** What happened, as a dotted name: `post.status` for a change of a post's status. */
    action: text('action').notNull(),
    actorKind: text('actor_kind', { enum: auditActorKinds }).notNull(),
    /** The member who acted; empty for a reviewer or the app, or once the member leaves the workspace. */
    actorUserId: uuid('actor_user_id'),
    /** The review link a reviewer acted through (§11). Its key comes with the `review_link` table (E1). */
    reviewLinkId: uuid('review_link_id'),
    /** The post it is about; empty for an event about no post, or once the post is deleted. */
    postId: uuid('post_id'),
    /** The rest, by action: for `post.status`, `{ from, to, reason }`. */
    detail: jsonb('detail')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'audit_event_workspace_fk',
      columns: [t.workspaceId],
      foreignColumns: [workspace.id],
    }).onDelete('cascade'),
    // The actor is a member of the event's workspace; the migration sets only `actor_user_id` to null when they leave.
    foreignKey({
      name: 'audit_event_actor_fk',
      columns: [t.workspaceId, t.actorUserId],
      foreignColumns: [member.workspaceId, member.userId],
    }).onDelete('set null'),
    // A post of the event's workspace; the migration sets only `post_id` to null when the post is deleted.
    foreignKey({
      name: 'audit_event_post_fk',
      columns: [t.postId, t.workspaceId],
      foreignColumns: [post.id, post.workspaceId],
    }).onDelete('set null'),
    // A workspace's log by time, a post's History (§11), and the actor's key when a member leaves.
    index('audit_event_workspace_id_created_at_idx').on(t.workspaceId, t.createdAt),
    index('audit_event_post_id_workspace_id_created_at_idx').on(
      t.postId,
      t.workspaceId,
      t.createdAt,
    ),
    index('audit_event_workspace_id_actor_user_id_idx').on(t.workspaceId, t.actorUserId),
    check('audit_event_action_check', sql.raw("action ~ '^[a-z][a-z0-9.-]{0,63}$'")),
    check('audit_event_actor_kind_check', sql.raw(`actor_kind in (${listed(auditActorKinds)})`)),
    // Each kind names only its own kind of actor (the guard requires the actor's id when it writes one).
    check(
      'audit_event_actor_check',
      sql.raw(
        "(actor_kind = 'member' and review_link_id is null) or (actor_kind = 'reviewer' and actor_user_id is null) or (actor_kind = 'system' and actor_user_id is null and review_link_id is null)",
      ),
    ),
    check('audit_event_detail_check', sql.raw("jsonb_typeof(detail) = 'object'")),
    pgPolicy('workspace_scope', { for: 'all', using: scope, withCheck: scope }),
  ],
);
