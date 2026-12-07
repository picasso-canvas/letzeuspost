// `fitFix` (#428, §09 The tasks; §08 The shortening loop): shortens the words of a slide that doesn't fit. Stub: the tests
// come first.
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import type { FitReport } from '../../../render/src/fit/report.ts';
import type { AiScope } from '../runner.ts';
import type { TaskPrompt } from '../prompts/load.ts';
import type { RunTask } from './shared.ts';

/** §08 The shortening loop: `fitFix` runs at most twice for a post. */
export const MAX_FIT_TRIES = 2;

export class FitFixInputError extends Error {
  override readonly name = 'FitFixInputError';
}

export const fitFixPrompt: TaskPrompt = {
  task: 'fitFix',
  version: 1,
  text: '',
  rules: { version: 1, text: '' },
};

export interface FitFixInput {
  readonly scope: AiScope;
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  readonly language: 'en' | 'bn';
  readonly networks: readonly NetworkName[];
  readonly content: PostContent;
  readonly reports: readonly FitReport[];
  readonly attempt: number;
}

export function fitFix(_runTask: RunTask, _input: FitFixInput): Promise<PostContent> {
  return Promise.reject(new Error('fitFix is not built yet'));
}
