// Stub: the runner's tests come first (#404).
import type { AiImage, AiProvider, AiTask, OutputSchema } from './provider.ts';

export const UNTRUSTED_DATA_RULE = '';

export class AiOutputError extends Error {
  override readonly name = 'AiOutputError';
}

export interface TaskDefinition<Output> {
  readonly name: AiTask;
  readonly promptVersion: number;
  readonly instructions: string;
  readonly output: OutputSchema<Output>;
}

export interface UsageRow {
  readonly brandId: string;
  readonly task: AiTask;
  readonly model: string;
  readonly promptVersion: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly costMicroUsd: number;
}

export interface TaskInput {
  readonly scope: { readonly workspaceId: string; readonly brandId: string };
  readonly data?: readonly { readonly label: string; readonly text: string }[];
  readonly images?: readonly { readonly label: string; readonly image: AiImage }[];
}

export function createRunner(_options: {
  providers: Record<'anthropic', AiProvider>;
  recordUsage: (ctx: { workspaceId: string }, row: UsageRow) => Promise<unknown>;
}) {
  return {
    runTask: <Output>(_task: TaskDefinition<Output>, _input: TaskInput): Promise<Output> =>
      Promise.reject(new Error('not built yet')),
  };
}
