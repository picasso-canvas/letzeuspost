// `writePost` (#425): not built yet; the tests in packages/ai/fixtures/write-post/ come first.
import type { TaskPrompt } from '../prompts/load.ts';

export const FACT_LAYOUTS = [] as const;
export const MAX_EXAMPLES = 0;
export const PICK_LATER = '';
export const writePostPrompt: TaskPrompt = {
  task: 'writePost',
  version: 0,
  text: '',
  rules: { version: 0, text: '' },
};

export function writePost(): Promise<never> {
  return Promise.reject(new Error('writePost is not built yet'));
}
