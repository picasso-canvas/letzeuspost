import { z } from 'zod';
import type { AiScope, createRunner, TaskDefinition, UntrustedImage } from '../runner.ts';
import type { ExtractedSource } from './extract-source.ts';

type RunTask = ReturnType<typeof createRunner>['runTask'];

export const ANSWER_KEYS = [] as const;
export const QUESTIONS: Readonly<Record<AnswerKey, string>> = {} as never;
export type AnswerKey =
  | 'sells'
  | 'customers'
  | 'location'
  | 'languages'
  | 'toneWords'
  | 'neverWords'
  | 'goals'
  | 'colours';
export type Answers = Readonly<Record<AnswerKey, string | null>>;

export const AnswersSchema = z.never();
export const BrandProfileOutputSchema = z.never();
export const BrandProfileSchema = z.never();

interface Suggestion {
  value: unknown;
  confidence: string;
  source: string | null;
  ref: string | null;
}

export interface BrandProfile {
  voice: Record<string, Suggestion>;
  facts: {
    sells: Suggestion[];
    prices: (Suggestion & { value: { checkedOn: string } })[];
    openingHours: Suggestion | null;
    locations: Suggestion[];
    contacts: Suggestion[];
    founded: Suggestion | null;
    different: Suggestion[];
  };
  palette: Record<string, Suggestion>;
  fonts: { en: Record<string, Suggestion>; bn: Record<string, Suggestion> };
  needsYou: string[];
  dropped: number;
}

export interface BrandProfileInput {
  readonly scope: AiScope;
  readonly extracted: readonly ExtractedSource[];
  readonly screenshots: readonly UntrustedImage[];
  readonly logo: UntrustedImage | null;
  readonly answers: Answers;
  readonly answeredOn: string;
}

export const brandProfileTask: TaskDefinition<unknown> = {
  name: 'brandProfile',
  promptVersion: 0,
  instructions: '',
  output: BrandProfileOutputSchema,
};

export function brandProfile(_runTask: RunTask, _input: BrandProfileInput): Promise<BrandProfile> {
  return Promise.reject(new Error('not built yet'));
}
