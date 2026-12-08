// The policy event log's writer (#429, §22 Controls 9: "every policy event (policy_events: flag, refusal, cap hit) is
// logged"): @lzp/ai's `qc` calls it once per policy rule that fired, in the workspace the post belongs to, through
// `db.forWorkspace`, so row-level security keeps each workspace's events to itself. The app role can only add rows
// (0013's grant): the log is never rewritten.
import { z } from 'zod';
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

/** A cost cap that paused a call (#431). Not written yet: the failing tests come first. */
export interface NewCapHit {
  readonly rule: string;
  readonly note: string;
  readonly since: Date;
}

export function recordCapHit(
  db: Db,
  ctx: WorkspaceCtx,
  _hit: NewCapHit,
): Promise<{ recorded: boolean }> {
  return db.forWorkspace(ctx).transaction(() => Promise.resolve({ recorded: false }));
}
