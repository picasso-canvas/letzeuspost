// A model with no `cacheWrite` price (from #404, Cerberus F1 on #475; #420, Decision 2): the runner refuses a call that
// wrote to the prompt cache rather than record it as free. claude-opus-5-5 has the price in config/models.ts
// (runner-cache-write.test.ts), so here the price table is given a claude-opus-5-5 without one.
import { describe, expect, it, vi } from 'vitest';
import { ImageRefSchema } from '../../core/src/index.ts';
import { mockProvider } from './mock-provider.ts';
import { AiUsageError, createRunner, type UsageRow } from './runner.ts';

// The string form, since the mocked table has a different shape from the `as const` one it replaces.
vi.mock('../../../config/models.ts', async (importOriginal) => {
  const config = await importOriginal<typeof import('../../../config/models.ts')>();
  const { input, output, cacheRead } = config.prices['claude-opus-5-5'];
  return { ...config, prices: { 'claude-opus-5-5': { input, output, cacheRead } } };
});

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

describe('a model with no cache-write price', () => {
  it('refuses a call that wrote to the prompt cache while that has no price, and never records it as free (Cerberus F1)', async () => {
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
    const failure = runTask(pickPhoto, { scope });
    await expect(failure).rejects.toThrow(AiUsageError);
    await expect(failure).rejects.toThrow(
      'claude-opus-5-5: 500 tokens written to the prompt cache have no price in config/models.ts',
    );
    expect(rows).toEqual([]);
  });
});
