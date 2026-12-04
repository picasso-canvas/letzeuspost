// The kit tasks' tests run on the mock provider (§09 Development and tests): a runner whose model answers with the
// outputs a test recorded, in order.
import type { AiTask } from '../../../../config/models.ts';
import { mockProvider } from '../mock-provider.ts';
import { createRunner } from '../runner.ts';

export const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };

/** A runner whose model answers each call of the task's prompt version with the next of `outputs`. */
export function runnerWith(task: AiTask, promptVersion: number, outputs: readonly unknown[]) {
  const mock = mockProvider([
    { task, promptVersion, responses: outputs.map((output) => ({ output, usage })) },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { runTask, mock };
}
