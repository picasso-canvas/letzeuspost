// `banglaJudge` (#430, §09 The tasks, Native Bangla): scores a Bangla post. Not built yet: its tests come first.
import { readFileSync } from 'node:fs';
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import type { RunTask } from './shared.ts';

/** The rubric's criteria (§09), in the order the result and the stored version give them. */
export const BANGLA_CRITERIA = [
  'naturalness',
  'spellingGrammar',
  'register',
  'culturalFit',
  'clarity',
] as const;
export type BanglaCriterion = (typeof BANGLA_CRITERIA)[number];

/** A score below this on any criterion is a warning and one automatic rewrite (§09). */
export const PASS_SCORE = 4;

export const banglaJudgePrompt: TaskPrompt = parseTaskPrompt(
  'banglaJudge',
  readFileSync(new URL('../../prompts/bangla-judge.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

export interface BanglaJudgeInput {
  readonly scope: AiScope;
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  readonly networks: readonly NetworkName[];
  readonly content: PostContent;
}

export interface BanglaJudgement {
  readonly promptVersion: number;
  readonly scores: Readonly<Record<BanglaCriterion, number>>;
  readonly notes: readonly string[];
}

export interface BanglaJudgeResult {
  readonly content: PostContent;
  readonly rewritten: boolean;
  readonly judgement: BanglaJudgement;
  readonly judgements: readonly BanglaJudgement[];
  readonly warning: string | null;
  readonly editorNotes: readonly string[];
}

export class BanglaJudgeInputError extends Error {
  override readonly name = 'BanglaJudgeInputError';
}

export function banglaJudge(runTask: RunTask, input: BanglaJudgeInput): Promise<BanglaJudgeResult> {
  return Promise.reject(
    new Error(`banglaJudge is not built yet (${String(typeof runTask)}, ${input.scope.brandId})`),
  );
}
