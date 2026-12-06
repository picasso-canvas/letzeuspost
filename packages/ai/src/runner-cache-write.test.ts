// The cache-write price (#420, Decision 2 on the issue; from #404, Cerberus F1 on #475): a model with a `cacheWrite`
// price in config/models.ts has the tokens written to the prompt cache priced, not refused; a model without one keeps
// the refusal (runner.test.ts). Here config/models.ts's price table is given the 5-minute cache-write price for
// claude-opus-5-5 the decision names ($5 per million tokens), so the priced path is tested before the value itself
// lands in config/models.ts (which needs config/models.test.ts, outside this task's Areas: see the PR's needs-zeus).
import { describe, expect, it, vi } from 'vitest';
import { ImageRefSchema } from '../../core/src/index.ts';
import { mockProvider } from './mock-provider.ts';
import { createRunner, type UsageRow } from './runner.ts';

vi.mock(import('../../../config/models.ts'), async (importOriginal) => {
  const config = await importOriginal();
  return {
    ...config,
    prices: { 'claude-opus-5-5': { ...config.prices['claude-opus-5-5'], cacheWrite: 5 } },
  };
});

const { modelConfigSchema, models, prices } = await import('../../../config/models.ts');

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

describe('a cache-write price in config/models.ts', () => {
  it('passes the config schema, and a negative one does not', () => {
    expect(modelConfigSchema.safeParse({ models, prices }).success).toBe(true);
    const negative = { 'claude-opus-5-5': { ...prices['claude-opus-5-5'], cacheWrite: -1 } };
    expect(modelConfigSchema.safeParse({ models, prices: negative }).success).toBe(false);
  });

  it('prices the tokens written to the prompt cache, rounded up, and records them', async () => {
    const usage = {
      inputTokens: 1_200,
      outputTokens: 800,
      cachedTokens: 9_000,
      cacheWriteTokens: 501,
    };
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
    const pickPhoto = {
      name: 'pickImages' as const,
      promptVersion: 1,
      instructions: 'Choose the library photo that fits the slide best.',
      output: ImageRefSchema,
    };
    await runTask(pickPhoto, { scope });
    // 1,200 × 4 + 800 × 20 + 9,000 × 0.2 + 501 × 5 = 4,800 + 16,000 + 1,800 + 2,505.
    expect(rows).toEqual([
      expect.objectContaining({ cacheWriteTokens: 501, costMicroUsd: 25_105 }),
    ]);
  });
});
