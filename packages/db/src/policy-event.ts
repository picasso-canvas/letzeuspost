// The policy event log's writer (#429, §22 Controls 9: "every policy event (policy_events: flag, refusal, cap hit) is
// logged"): @lzp/ai's `qc` calls it once per policy rule that fired, in the workspace the post belongs to, through
// `db.forWorkspace`, so row-level security keeps each workspace's events to itself. The app role can only add rows
// (0013's grant): the log is never rewritten. The cost caps (@lzp/ai's `createCostCap`, #431) write their cap hits
// through `recordCapHit`, one per cap and period.
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkedTime } from './ai-spend.ts';
import { checkedId, type Db, type WorkspaceCtx } from './db.ts';
import {
  MAX_POLICY_NOTE,
  POLICY_RULE_PATTERN,
  policyEvent,
  policyEventKinds,
  type PolicyEventKind,
} from './schema/policy-event.ts';

/** One policy event: what fired, about which brand and post (none for a workspace's cap hit). */
export interface NewPolicyEvent {
  readonly brandId: string | null;
  readonly postId: string | null;
  readonly kind: PolicyEventKind;
  /** The rule's name, lowercase words joined by hyphens (`election`, `health-claim`). */
  readonly rule: string;
  /** What fired it, in plain words: 1 to 2000 characters, not blank. */
  readonly note: string;
}

const newPolicyEvent = z.strictObject({
  brandId: z.uuidv7().nullable(),
  postId: z.uuidv7().nullable(),
  kind: z.enum(policyEventKinds),
  rule: z.string().regex(new RegExp(POLICY_RULE_PATTERN), 'a rule name like health-claim'),
  // Counted in code points, as Postgres's char_length counts them.
  note: z
    .string()
    .regex(/\S/, 'not blank')
    .refine(
      (note) => (note.match(/./gsu) ?? []).length <= MAX_POLICY_NOTE,
      `at most ${String(MAX_POLICY_NOTE)} characters`,
    ),
});

/**
 * The key of a cap hit's advisory lock, (CAP_HIT_LOCK, hashtext(workspace and rule)): the task's number, like
 * ASSET_FINISH_LOCK's, so no other two-key lock uses it.
 */
export const CAP_HIT_LOCK = 431;

/** A cost cap that paused a call (#431, §22 Controls 8): the rule (`monthly-cap`), why, and when its period began. */
export interface NewCapHit {
  readonly rule: string;
  readonly note: string;
  /** The start of the cap's period: the month, or the day. */
  readonly since: Date;
}

/**
 * Writes a `cap-hit` event for `hit.rule` in the workspace, unless the workspace already has one for it since
 * `hit.since`, and says whether it did: one row per cap per period for Zeus's alert, however many calls the cap then
 * pauses. The rule's lock makes two hits at once take turns, so they write one row between them.
 */
export async function recordCapHit(
  db: Db,
  ctx: WorkspaceCtx,
  hit: NewCapHit,
): Promise<{ recorded: boolean }> {
  const workspaceId = checkedId('workspace', ctx.workspaceId);
  const since = checkedTime('recordCapHit: since', hit.since);
  const row = newPolicyEvent.parse({
    brandId: null,
    postId: null,
    kind: 'cap-hit',
    rule: hit.rule,
    note: hit.note,
  });
  return db.forWorkspace(ctx).transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${CAP_HIT_LOCK}, hashtext(${`${workspaceId}:${row.rule}`}))`,
    );
    const [earlier] = await tx
      .select({ id: policyEvent.id })
      .from(policyEvent)
      .where(
        and(
          eq(policyEvent.workspaceId, workspaceId),
          eq(policyEvent.kind, 'cap-hit'),
          eq(policyEvent.rule, row.rule),
          gte(policyEvent.createdAt, since),
        ),
      )
      .limit(1);
    if (earlier !== undefined) return { recorded: false };
    await tx.insert(policyEvent).values({ ...row, workspaceId });
    return { recorded: true };
  });
}

/** Writes `event` as a new row of the workspace's policy event log; a malformed event is refused before any query. */
export async function recordPolicyEvent(
  db: Db,
  ctx: WorkspaceCtx,
  event: NewPolicyEvent,
): Promise<{ id: string }> {
  const workspaceId = checkedId('workspace', ctx.workspaceId);
  const row = newPolicyEvent.parse(event);
  return db.forWorkspace(ctx).transaction(async (tx) => {
    const [written] = await tx
      .insert(policyEvent)
      .values({ ...row, workspaceId })
      .returning({ id: policyEvent.id });
    if (written === undefined) throw new Error('policy_event: the event was not written');
    return written;
  });
}
