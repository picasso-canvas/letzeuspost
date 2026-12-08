// The generation limits besides the money caps (#431): stubs until the tests that pin them are committed.
export type RateLimitHit = (
  ctx: { workspaceId: string },
  bucket: string,
  limit: number,
  windowSeconds: number,
) => Promise<boolean>;

export type LimitCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export const BATCH_TOO_BIG_REASON = '';
export const REGENERATIONS_PAUSED_REASON = '';
export const REGENERATE_BUCKET = '';

export function checkBatchSize(posts: number): LimitCheck {
  void posts;
  throw new Error('not yet');
}

export function createRegenerationLimit(
  hit: RateLimitHit,
): (ctx: { workspaceId: string }) => Promise<LimitCheck> {
  void hit;
  return () => Promise.reject(new Error('not yet'));
}
