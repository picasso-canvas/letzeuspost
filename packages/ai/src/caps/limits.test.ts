// The generation limits besides the money caps (#431, §22 Controls 8; Zeus's answer on #431, 2026-12-08): at most 6 posts
// in a batch, and at most 10 regenerations an hour in a workspace, counted through the workspace rate limiter (#403).
import { describe, expect, it } from 'vitest';
import { aiLimits } from '../../../../config/ai-limits.ts';
import {
  BATCH_TOO_BIG_REASON,
  checkBatchSize,
  createRegenerationLimit,
  REGENERATE_BUCKET,
  REGENERATIONS_PAUSED_REASON,
  type RateLimitHit,
} from './limits.ts';

const ctxA = { workspaceId: '019ab8c2-7f00-7000-8000-00000000000a' };
const ctxB = { workspaceId: '019ab8c2-7f00-7000-8000-00000000000b' };

describe("the limits' numbers (config/ai-limits.ts)", () => {
  it('are 6 posts a batch and 10 regenerations an hour in a workspace, as Zeus set them', () => {
    expect(aiLimits.postsPerBatch).toBe(6);
    expect(aiLimits.regenerationsPerHour).toBe(10);
  });
});

describe('checkBatchSize(posts)', () => {
  it.each([1, 5, 6])('lets a batch of %d posts start', (posts) => {
    expect(checkBatchSize(posts)).toEqual({ ok: true });
  });

  it('refuses a batch of 7 posts, one past the limit, with a plain reason', () => {
    expect(checkBatchSize(7)).toEqual({ ok: false, reason: BATCH_TOO_BIG_REASON });
    expect(BATCH_TOO_BIG_REASON).toMatch(/6 posts/);
  });

  it.each([0, -1, 2.5, Number.NaN])('refuses %d posts, which is no batch', (posts) => {
    expect(() => checkBatchSize(posts)).toThrow(/whole number of posts/);
  });
});

/** The workspace rate limiter's rule (a sliding window, per workspace and bucket), over a clock the test moves. */
function inMemoryLimiter() {
  const clock = { seconds: 0 };
  const hits: { workspaceId: string; bucket: string; at: number }[] = [];
  const calls: { bucket: string; limit: number; windowSeconds: number }[] = [];
  const hit: RateLimitHit = (ctx, bucket, limit, windowSeconds) => {
    calls.push({ bucket, limit, windowSeconds });
    const inWindow = hits.filter(
      (row) =>
        row.workspaceId === ctx.workspaceId &&
        row.bucket === bucket &&
        row.at > clock.seconds - windowSeconds,
    );
    if (inWindow.length >= limit) return Promise.resolve(false);
    hits.push({ workspaceId: ctx.workspaceId, bucket, at: clock.seconds });
    return Promise.resolve(true);
  };
  return { hit, clock, calls };
}

describe('createRegenerationLimit(hit)', () => {
  it("lets a workspace's first 10 regenerations in an hour through and pauses the 11th with a plain reason", async () => {
    const { hit, calls } = inMemoryLimiter();
    const regenerate = createRegenerationLimit(hit);
    for (let n = 1; n <= 10; n += 1) expect(await regenerate(ctxA)).toEqual({ ok: true });
    expect(await regenerate(ctxA)).toEqual({ ok: false, reason: REGENERATIONS_PAUSED_REASON });
    expect(calls.at(-1)).toEqual({ bucket: REGENERATE_BUCKET, limit: 10, windowSeconds: 3_600 });
  });

  it('leaves another workspace regenerating, and lets the workspace go on once the hour has passed', async () => {
    const { hit, clock } = inMemoryLimiter();
    const regenerate = createRegenerationLimit(hit);
    for (let n = 1; n <= 10; n += 1) await regenerate(ctxA);
    expect(await regenerate(ctxA)).toMatchObject({ ok: false });
    expect(await regenerate(ctxB)).toEqual({ ok: true });
    clock.seconds = 3_600;
    expect(await regenerate(ctxA)).toEqual({ ok: true });
  });
});
