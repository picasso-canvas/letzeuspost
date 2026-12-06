// A model with no `cacheWrite` price (from #404, Cerberus F1 on #475; #420, Decisions 2 and 4): the runner never
// records the tokens a call wrote to the prompt cache as free; it prices them at the highest token price in the table,
// an upper bound, so the spend still counts towards the caps (Cerberus F1 on #420). claude-opus-5-5 has the price in
// config/models.ts (runner-cache-write.test.ts), so here the price table is given a claude-opus-5-5 without one.
import { describe, expect, it, vi } from 'vitest';
import { ImageRefSchema } from '../../core/src/index.ts';
import { mockProvider } from './mock-provider.ts';
import { createRunner, type UsageRow } from './runner.ts';

// The string form, since the mocked table has a different shape from the `as const` one it replaces.
vi.mock('../../../config/models.ts', async (importOriginal) => {
  const config = await importOriginal<typeof import('../../../config/models.ts')>();
  const { input, output, cacheRead, webSearch } = config.prices['claude-opus-5-5'];
  return { ...config, prices: { 'claude-opus-5-5': { input, output, cacheRead, webSearch } } };
});

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

describe('a model with no cache-write price', () => {
  it('records a call that wrote to the prompt cache at the upper bound, never as free, and returns its answer (Cerberus F1)', async () => {
    const writes = {
      inputTokens: 1_200,
      outputTokens: 800,
      cachedTokens: 9_000,
      cacheWriteTokens: 500,
    };
    const rows: UsageRow[] = [];
    const { runTask } = createRunner({
      providers: {
        anthropic: mockProvider([
          {
            task: 'pickImages',
            promptVersion: 4,
            responses: [{ output: { asset: 'a' }, usage: writes }],
          },
        ]),
      },
      recordUsage: (_ctx, row) => {
        rows.push(row);
        return Promise.resolve();
      },
    });
    const pickPhoto = {
      name: 'pickImages' as const,
      promptVersion: 4,
      instructions: 'Choose the library photo that fits the slide best.',
      output: ImageRefSchema,
    };
    expect(await runTask(pickPhoto, { scope })).toEqual({ asset: 'a' });
    // 1,200 × 4 + 800 × 20 + 9,000 × 0.2 + 500 × 20 (the highest token price, output) = 4,800 + 16,000 + 1,800 + 10,000.
    expect(rows).toEqual([
      expect.objectContaining({ cacheWriteTokens: 500, costMicroUsd: 32_600 }),
    ]);
  });
});
