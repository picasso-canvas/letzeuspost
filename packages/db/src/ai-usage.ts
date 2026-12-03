// The AI usage log's writer (#404, §09 Cost: "every call writes an ai_usage row"; §22 Controls 9): @lzp/ai's runner
// calls it once per AI call, in the workspace the call was scoped to, through `db.forWorkspace`, so row-level security
// keeps each workspace's calls to itself. The app role can only add rows (0011's grant): the log is never rewritten.
import { z } from 'zod';
import { checkedId, type Db, type WorkspaceCtx } from './db.ts';
import { aiUsage } from './schema/ai-usage.ts';

/** One AI call: what it was, what it used and what it cost, for one brand (§22 Controls 7). */
export interface NewAiUsage {
  readonly brandId: string;
  /** The §09 task, a key of config/models.ts. */
  readonly task: string;
  readonly model: string;
  readonly promptVersion: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  /** Integer micro-dollars (§13). */
  readonly costMicroUsd: number;
}

/** A whole, non-negative number a bigint column holds exactly. */
const count = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const newAiUsage = z.strictObject({
  brandId: z.uuidv7(),
  task: z.string().regex(/^[a-z][A-Za-z]{0,63}$/, 'a task name like brandProfile'),
  model: z.string().min(1).max(200),
  promptVersion: count.min(1),
  inputTokens: count,
  outputTokens: count,
  cachedTokens: count,
  cacheWriteTokens: count,
  costMicroUsd: count,
});

/** Writes `call` as a new row of the workspace's AI usage log; a malformed call is refused before any query. */
export async function recordAiUsage(
  db: Db,
  ctx: WorkspaceCtx,
  call: NewAiUsage,
): Promise<{ id: string }> {
  const workspaceId = checkedId('workspace', ctx.workspaceId);
  const row = newAiUsage.parse(call);
  return db.forWorkspace(ctx).transaction(async (tx) => {
    const [written] = await tx
      .insert(aiUsage)
      .values({ ...row, workspaceId })
      .returning({ id: aiUsage.id });
    if (written === undefined) throw new Error('ai_usage: the call was not written');
    return written;
  });
}
