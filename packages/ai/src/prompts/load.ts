// The prompt framework's files (§09 How prompts are built). Not built yet: the tests come first.
import type { AiTask } from '../../../../config/models.ts';
import type { Prompt } from '../tasks/prompt.ts';

export interface ProductRules {
  readonly version: number;
  readonly text: string;
}

export interface TaskPrompt extends Prompt {
  readonly task: AiTask;
  readonly rules: ProductRules;
}

export function parseProductRules(file: string): ProductRules {
  throw new Error(`not built yet (${String(file.length)})`);
}

export function loadProductRules(): ProductRules {
  throw new Error('not built yet');
}

export function parseTaskPrompt(
  task: AiTask,
  file: string,
  rules: ProductRules,
  fill: Readonly<Record<string, string>> = {},
): TaskPrompt {
  throw new Error(
    `not built yet (${task} ${String(file.length + rules.version + Object.keys(fill).length)})`,
  );
}

export function loadTaskPrompt(
  task: AiTask,
  fill: Readonly<Record<string, string>> = {},
): TaskPrompt {
  throw new Error(`not built yet (${task} ${String(Object.keys(fill).length)})`);
}
