// The generation limits besides the money caps (#431, §22 Controls 8; the numbers are Zeus's, on #431, in
// config/ai-limits.ts): how many posts one batch may ask for, and how many regenerations a workspace may start in an
// hour. The regeneration limit counts through the workspace rate limiter (@lzp/db's `hitWorkspaceRateLimit`, #403),
// passed in so this package holds no database handle; whoever starts a batch or a regeneration checks these first.
import { aiLimits } from '../../../../config/ai-limits.ts';

/** The workspace rate limiter's call, without its database: true when the hit was counted, false when refused. */
export type RateLimitHit = (
  ctx: { workspaceId: string },
  bucket: string,
  limit: number,
  windowSeconds: number,
) => Promise<boolean>;

export type LimitCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export const BATCH_TOO_BIG_REASON = `A batch can hold at most ${String(aiLimits.postsPerBatch)} posts. Please make it smaller, or split it in two.`;

export const REGENERATIONS_PAUSED_REASON =
  'This workspace has regenerated a lot in the last hour. Please wait a little and try again.';

/** The workspace rate limiter's bucket for regenerations. */
export const REGENERATE_BUCKET = 'ai-regenerate';

const HOUR_SECONDS = 3_600;

/** Whether a batch of `posts` posts may start. */
export function checkBatchSize(posts: number): LimitCheck {
  if (!Number.isInteger(posts) || posts < 1) {
    throw new Error(
      `checkBatchSize: expected a whole number of posts, 1 or more, got ${String(posts)}`,
    );
  }
  return posts <= aiLimits.postsPerBatch
    ? { ok: true }
    : { ok: false, reason: BATCH_TOO_BIG_REASON };
}

/** The check before a regeneration starts: counts it in the workspace's hour, or refuses it with the plain reason. */
export function createRegenerationLimit(
  hit: RateLimitHit,
): (ctx: { workspaceId: string }) => Promise<LimitCheck> {
  return async (ctx) =>
    (await hit(ctx, REGENERATE_BUCKET, aiLimits.regenerationsPerHour, HOUR_SECONDS))
      ? { ok: true }
      : { ok: false, reason: REGENERATIONS_PAUSED_REASON };
}
