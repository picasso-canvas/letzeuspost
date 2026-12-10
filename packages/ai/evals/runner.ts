import type { z } from 'zod';
import type { AiTask } from '../../../config/models.ts';
import type { AiProvider } from '../src/provider.ts';
import type { AiScope } from '../src/runner.ts';
import type { RunTask } from '../src/tasks/shared.ts';

export interface Subject {
  readonly task: AiTask;
  readonly promptVersion: number;
  readonly input: z.ZodType;
  readonly run: (runTask: RunTask, input: unknown, scope: AiScope) => Promise<unknown>;
}

export interface Suite {
  readonly suite: string;
  readonly task: string;
  readonly threshold: number;
  readonly cases: readonly { readonly id: string }[];
}

export interface CaseResult {
  readonly id: string;
  readonly ok: boolean;
  readonly checks: readonly {
    readonly check: string;
    readonly ok: boolean;
    readonly detail?: string;
  }[];
  readonly rubric: {
    readonly score: number;
    readonly passScore: number;
    readonly criteria: readonly { readonly name: string; readonly ok: boolean }[];
  } | null;
  readonly error: string | null;
  readonly costMicroUsd: number;
}

export interface SuiteResult {
  readonly suite: string;
  readonly ok: boolean;
  readonly cases: readonly CaseResult[];
  readonly costMicroUsd: number;
}

export interface EvalResult {
  readonly mode: 'mock' | 'live';
  readonly ok: boolean;
  readonly costMicroUsd: number;
  readonly suites: readonly SuiteResult[];
}

export function defineSubject<Schema extends z.ZodType>(definition: {
  readonly task: AiTask;
  readonly promptVersion: number;
  readonly input: Schema;
  readonly run: (runTask: RunTask, input: z.output<Schema>, scope: AiScope) => Promise<unknown>;
}): Subject {
  return { ...definition, run: () => Promise.reject(new Error('not built yet')) };
}

export function parseSuite(
  _json: unknown,
  _subjects: Readonly<Record<string, Subject>>,
  _where: string,
): Suite {
  throw new Error('not built yet');
}

export function runSuites(
  _suites: readonly Suite[],
  _options: { subjects: Readonly<Record<string, Subject>>; provider?: AiProvider },
): Promise<EvalResult> {
  return Promise.reject(new Error('not built yet'));
}

export function summary(_result: EvalResult): string {
  throw new Error('not built yet');
}
