// `rewrite` (#428): a stub until the tests that describe it are committed.
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import type { TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import type { Language } from './fit-fix.ts';
import type { RunTask } from './shared.ts';

export const MAX_INSTRUCTION = 500;

export const rewritePrompt: TaskPrompt = {
  task: 'rewrite',
  version: 1,
  text: '',
  rules: { version: 1, text: '' },
};

export class RewriteInputError extends Error {
  override readonly name = 'RewriteInputError';
}

export interface RewriteInput {
  readonly scope: AiScope;
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  readonly language: Language;
  readonly networks: readonly NetworkName[];
  readonly content: PostContent;
  /** The whole post, or one slide of it (1-based). */
  readonly target: 'post' | { readonly slide: number };
  /** What the editor asked for: 'shorter', 'warmer', … */
  readonly instruction: string;
  /** Set when the editor's instruction asks for a fact or a source to change. */
  readonly mayChangeFacts?: boolean;
}

export function rewrite(runTask: RunTask, input: RewriteInput): Promise<PostContent> {
  return Promise.reject(
    new Error(`rewrite: not built yet (${typeof runTask}, ${input.instruction})`),
  );
}
