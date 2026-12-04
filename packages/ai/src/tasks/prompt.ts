import type { AiTask } from '../../../../config/models.ts';

export interface Prompt {
  readonly version: number;
  readonly text: string;
}

export function parsePrompt(
  _task: AiTask,
  _file: string,
  _fill: Readonly<Record<string, string>> = {},
): Prompt {
  throw new Error('not built yet');
}

export function loadPrompt(task: AiTask, fill: Readonly<Record<string, string>> = {}): Prompt {
  return parsePrompt(task, '', fill);
}
