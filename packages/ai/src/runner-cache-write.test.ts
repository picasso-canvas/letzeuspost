// The cache-write price (#420, Decision 2 on the issue; from #404, Cerberus F1 on #475): config/models.ts prices the
// 5-minute prompt-cache write for claude-opus-5-5 at $5 per million tokens, so the tokens a call writes to the cache
// are priced from the real price table (no mock here), not refused. A model without a `cacheWrite` price has them
// recorded at an upper bound (runner-unpriced-cache-write.test.ts, #420 Decision 4).
import { describe, expect, it } from 'vitest';
import { modelConfigSchema, models, prices } from '../../../config/models.ts';
import { ImageRefSchema } from '../../core/src/index.ts';
import type { AiUsage } from './provider.ts';
import { mockProvider } from './mock-provider.ts';
import { createRunner, type UsageRow } from './runner.ts';

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

const pickPhoto = {
  name: 'pickImages' as const,
  promptVersion: 1,
  instructions: 'Choose the library photo that fits the slide best.',
  output: ImageRefSchema,
};

/** The usage row the runner records for one pickImages call on claude-opus-5-5 that reported `usage`. */
async function recordedRow(usage: AiUsage): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
  const { runTask } = createRunner({
    providers: {
      anthropic: mockProvider([
        { task: 'pickImages', promptVersion: 1, responses: [{ output: { asset: 'a' }, usage }] },
      ]),
    },
    recordUsage: (_ctx, row) => {
      rows.push(row);
      return Promise.resolve();
    },
  });
  await runTask(pickPhoto, { scope });
  return rows;
}

describe('the cache-write price in config/models.ts', () => {
  it('is $5 per million tokens for claude-opus-5-5, and the schema refuses a negative one', () => {
    expect(models.pickImages.model).toBe('claude-opus-5-5');
    expect(prices['claude-opus-5-5'].cacheWrite).toBe(5);
    expect(modelConfigSchema.safeParse({ models, prices }).success).toBe(true);
    const negative = { 'claude-opus-5-5': { ...prices['claude-opus-5-5'], cacheWrite: -1 } };
    expect(modelConfigSchema.safeParse({ models, prices: negative }).success).toBe(false);
  });

  it('prices a 501-token cache write on claude-opus-5-5 at 2,505 micro-dollars', async () => {
    const writeOnly = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 501 };
    expect(await recordedRow(writeOnly)).toEqual([
      expect.objectContaining({
        model: 'claude-opus-5-5',
        cacheWriteTokens: 501,
        costMicroUsd: 2_505,
      }),
    ]);
  });

  it('adds the cache write to the rest of the call and records it', async () => {
    const usage = {
      inputTokens: 1_200,
      outputTokens: 800,
      cachedTokens: 9_000,
      cacheWriteTokens: 501,
    };
    // 1,200 × 4 + 800 × 20 + 9,000 × 0.2 + 501 × 5 = 4,800 + 16,000 + 1,800 + 2,505.
    expect(await recordedRow(usage)).toEqual([
      expect.objectContaining({ cacheWriteTokens: 501, costMicroUsd: 25_105 }),
    ]);
  });
});
