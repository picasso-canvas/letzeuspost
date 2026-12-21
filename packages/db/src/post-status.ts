// The one door a post's status goes through (#450; §13 Data model: "Statuses change in one place: packages/core holds
// the post status machine. Every change goes through it, writes an audit_event, and is refused if the move isn't
// allowed"). `movePostStatus` locks the post, asks @lzp/core's machine about the move for the brand's approval mode
// (passed in as `check`, as `brandKits` takes the kit's schema: this package doesn't depend on @lzp/core), names who is
// acting for this transaction, and changes the status. 0014's trigger then checks the same move again and writes the
// change's audit event in the same statement, so a change that skips this door is refused or still recorded.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkedId, type Db, type WorkspaceCtx } from './db.ts';
import { brand, type ApprovalMode } from './schema/brands.ts';
import { post, postStatuses, type PostStatusValue } from './schema/content.ts';

/** Who changes the status: a member, a client's reviewer through their review link (§11), or the app itself (a job). */
export type StatusActor =
  | { readonly kind: 'member'; readonly userId: string }
  | { readonly kind: 'reviewer'; readonly reviewLinkId: string }
  | { readonly kind: 'system' };

export interface PostStatusChange {
  readonly postId: string;
  readonly to: PostStatusValue;
  /** Why, in plain words (§11: Failed "with a plain reason"); the post shows it until its next change. */
  readonly reason?: string | null;
  readonly actor: StatusActor;
}

/** @lzp/core's `checkStatusMove`: whether the move is allowed in the mode, and if not, why. */
export type CheckStatusMove = (move: {
  readonly from: PostStatusValue;
  readonly to: PostStatusValue;
  readonly mode: ApprovalMode | null;
}) => { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Why a move didn't happen: no such post in this workspace, or a move the machine refuses (its reason, to show). */
export class PostStatusError extends Error {
  readonly code: 'not-found' | 'refused';

  constructor(code: 'not-found' | 'refused', message: string) {
    super(message);
    this.name = 'PostStatusError';
    this.code = code;
  }
}

/** As 0014's check on `post.status_reason`: at most 2000 characters. */
const MAX_REASON = 2000;

const change = z.strictObject({
  postId: z.uuidv7(),
  to: z.enum(postStatuses),
  // Counted in code points, as Postgres's length counts them.
  reason: z
    .string()
    .regex(/\S/, 'not blank')
    .refine(
      (reason) => (reason.match(/./gsu) ?? []).length <= MAX_REASON,
      `at most ${String(MAX_REASON)} characters`,
    )
    .nullish(),
  actor: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('member'), userId: z.uuidv7() }),
    z.strictObject({ kind: z.literal('reviewer'), reviewLinkId: z.uuidv7() }),
    z.strictObject({ kind: z.literal('system') }),
  ]),
});

const actorId = (actor: StatusActor): string =>
  actor.kind === 'member' ? actor.userId : actor.kind === 'reviewer' ? actor.reviewLinkId : '';

/**
 * Moves the post to `change.to` in the workspace's unit of work, if `check` allows the move from its status now in its
 * brand's approval mode. A malformed change is refused before any query; a post of another workspace is not found.
 */
export async function movePostStatus(
  db: Db,
  ctx: WorkspaceCtx,
  input: PostStatusChange,
  check: CheckStatusMove,
): Promise<{ from: PostStatusValue; to: PostStatusValue }> {
  checkedId('workspace', ctx.workspaceId);
  const { postId, to, reason, actor } = change.parse(input);
  return db.forWorkspace(ctx).transaction(async (tx) => {
    // Locked until the change commits, so two moves of one post can't both start from the same status.
    const [found] = await tx
      .select({ status: post.status, mode: brand.approvalMode })
      .from(post)
      .innerJoin(brand, and(eq(brand.id, post.brandId), eq(brand.workspaceId, post.workspaceId)))
      .where(eq(post.id, postId))
      .for('update', { of: post });
    if (found === undefined) {
      throw new PostStatusError('not-found', 'post: not found in this workspace');
    }
    const answer = check({ from: found.status, to, mode: found.mode });
    if (!answer.ok) throw new PostStatusError('refused', answer.reason);
    await tx.execute(
      sql`select set_config('app.actor_kind', ${actor.kind}, true), set_config('app.actor_id', ${actorId(actor)}, true)`,
    );
    await tx
      .update(post)
      .set({ status: to, statusReason: reason ?? null, updatedAt: sql`now()` })
      .where(eq(post.id, postId));
    return { from: found.status, to };
  });
}
