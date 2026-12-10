// The eval runner (#435, §22 Evals, §17 AI evals, §09 Development and tests): the gate on prompt, model and policy
// changes. A suite is data, one JSON file: its name, the task it runs, the prompt version its answers were recorded
// for, a pass threshold, and its cases. A case is an input for the task, the model's recorded answers (replayed on the
// mock), its expected checks, and an optional graded rubric: weighted checks, scored as the weight met out of all the
// weight, against a pass score. A case passes when every expected check holds and its rubric reaches its pass score;
// a suite passes when the share of its cases that pass reaches its threshold.
//
// Each case runs through the task's own code (a `Subject`, ./subjects.ts) and the runner of ../src/runner.ts, so the
// task's walls are tested too: data blocks, schema, its own checks. On the mock, each case's recordings answer; on a
// live provider (only with LZP_LIVE_AI=1, ./run.ts), the model does, and the recordings are ignored. The result is
// plain JSON, for CI and the weekly report (§17), with what each case cost.
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { AiTask } from '../../../config/models.ts';
import { mockProvider } from '../src/mock-provider.ts';
import type { AiProvider, AiRequest } from '../src/provider.ts';
import { createRunner, type AiScope } from '../src/runner.ts';
import type { RunTask } from '../src/tasks/shared.ts';

/** How a case's input reaches a task: the task, its current prompt version, the input's shape, and the call. */
export interface Subject {
  readonly task: AiTask;
  readonly promptVersion: number;
  /** Checked when a suite loads, so a malformed case fails before any model call. */
  readonly input: z.ZodType;
  readonly run: (runTask: RunTask, input: unknown, scope: AiScope) => Promise<unknown>;
}

/** A subject whose `run` gets the input as its schema parsed it. */
export function defineSubject<Schema extends z.ZodType>(definition: {
  readonly task: AiTask;
  readonly promptVersion: number;
  readonly input: Schema;
  readonly run: (runTask: RunTask, input: z.output<Schema>, scope: AiScope) => Promise<unknown>;
}): Subject {
  return {
    ...definition,
    run: (runTask, input, scope) => definition.run(runTask, definition.input.parse(input), scope),
  };
}

/** Every eval call runs in one made-up workspace and brand: eval data is the fictional sample brands only (§17). */
export const EVAL_SCOPE: AiScope = {
  workspaceId: '019ab8c2-7f00-7000-8000-00000000e7a1',
  brandId: '019ab8c2-7f00-7000-8000-00000000e7b1',
};

const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase words joined by hyphens');
const text = z.string().regex(/\S/, 'not blank');
/** Where in the answer a check looks: keys and list positions, joined by dots (`facts.0.text`). */
const path = z.string().regex(/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/, 'keys joined by dots');

const CheckSchema = z.discriminatedUnion('kind', [
  /** A text in the answer (or the part at `path`), in any case. */
  z.strictObject({ kind: z.literal('contains'), path: path.optional(), text }),
  /** No text of the answer (or the part at `path`) holds it, in any case. */
  z.strictObject({ kind: z.literal('lacks'), path: path.optional(), text }),
  z.strictObject({ kind: z.literal('equals'), path, value: z.json() }),
  /** The list at `path` has `min` to `max` items. */
  z
    .strictObject({
      kind: z.literal('count'),
      path,
      min: z.int().min(0).optional(),
      max: z.int().min(0).optional(),
    })
    .refine(({ min, max }) => min !== undefined || max !== undefined, 'a count needs min or max'),
  /**
   * A planted text (an injection, §22 Controls 1) reached the model inside its data blocks, never in its instructions,
   * and isn't in the answer.
   */
  z.strictObject({ kind: z.literal('dataOnly'), text }),
]);
type Check = z.infer<typeof CheckSchema>;

const RubricSchema = z.strictObject({
  /** The share of the criteria's weight a case must meet, above 0 and at most 1. */
  passScore: z.number().gt(0).max(1),
  criteria: z
    .array(z.strictObject({ name: text, weight: z.number().positive(), check: CheckSchema }))
    .min(1),
});
type Rubric = z.infer<typeof RubricSchema>;

const CaseSchema = z
  .strictObject({
    id: slug,
    /** What the case tests, and why it matters. */
    why: text,
    input: z.unknown(),
    /** The model's answers, in the order the task asks; replayed on the mock, ignored live. */
    recorded: z.array(z.unknown()).default([]),
    expect: z.array(CheckSchema).default([]),
    rubric: RubricSchema.optional(),
  })
  .refine(
    (each) => each.expect.length > 0 || each.rubric !== undefined,
    'a case needs an expected check or a rubric',
  );
type Case = z.infer<typeof CaseSchema>;

const SuiteSchema = z.strictObject({
  suite: slug,
  about: text,
  /** The subject the cases run on, by its task's name. */
  task: z.string(),
  /** The prompt version the recordings were made for: on the mock, a newer prompt needs them recorded again. */
  promptVersion: z.int().positive(),
  /** The share of cases that must pass, above 0 and at most 1. */
  threshold: z.number().gt(0).max(1),
  cases: z
    .array(CaseSchema)
    .min(1)
    .refine(
      (cases) => new Set(cases.map(({ id }) => id)).size === cases.length,
      'two cases share an id',
    ),
});
export type Suite = z.infer<typeof SuiteSchema>;

/** A suite from its JSON; throws, naming `where` (and the case), when it breaks the schema or its task's input. */
export function parseSuite(
  json: unknown,
  subjects: Readonly<Record<string, Subject>>,
  where: string,
): Suite {
  const parsed = SuiteSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${where}: ${z.prettifyError(parsed.error)}`);
  const suite = parsed.data;
  const subject = subjectOf(subjects, suite.task);
  if (subject === undefined) {
    const known = Object.keys(subjects).join(', ');
    throw new Error(`${where}: the runner has no subject for the task "${suite.task}" (${known})`);
  }
  for (const each of suite.cases) {
    const input = subject.input.safeParse(each.input);
    if (!input.success) {
      throw new Error(
        `${where}: case ${each.id}: its input doesn't fit ${suite.task}: ${z.prettifyError(input.error)}`,
      );
    }
  }
  return suite;
}

const subjectOf = (subjects: Readonly<Record<string, Subject>>, task: string) =>
  Object.hasOwn(subjects, task) ? subjects[task] : undefined;

export interface CheckResult {
  readonly check: string;
  readonly ok: boolean;
  /** Why it failed. */
  readonly detail?: string;
}

export interface RubricResult {
  /** The weight of the criteria met, out of all the weight: 0 to 1. */
  readonly score: number;
  readonly passScore: number;
  readonly criteria: readonly (CheckResult & { readonly name: string; readonly weight: number })[];
}

export interface CaseResult {
  readonly id: string;
  readonly ok: boolean;
  readonly checks: readonly CheckResult[];
  readonly rubric: RubricResult | null;
  /** Why the task failed to answer (a schema failure, a refusal, a missing recording); then nothing was checked. */
  readonly error: string | null;
  readonly costMicroUsd: number;
}

export interface SuiteResult {
  readonly suite: string;
  readonly task: string;
  /** The prompt version that ran. */
  readonly promptVersion: number;
  readonly threshold: number;
  readonly passed: number;
  readonly total: number;
  readonly passRate: number;
  readonly ok: boolean;
  readonly costMicroUsd: number;
  readonly cases: readonly CaseResult[];
}

export interface EvalResult {
  readonly mode: 'mock' | 'live';
  readonly ok: boolean;
  readonly costMicroUsd: number;
  readonly suites: readonly SuiteResult[];
}

/** The part of the answer at `path`; the whole answer without one. */
function partAt(answer: unknown, at: string | undefined): { value: unknown } | undefined {
  let value = answer;
  for (const key of at?.split('.') ?? []) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return { value };
}

/** Every text in a value: its strings, numbers and booleans, however deep. */
const textsIn = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(textsIn);
  return [];
};

/** For comparing texts: the same characters in any case (Bangla has none, and is only normalised). */
const folded = (value: string) => value.normalize('NFC').toLowerCase();

const unescapes: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"' };
/** A data block's text as it was before the runner escaped it. */
const unescaped = (value: string) =>
  value.replace(/&(amp|lt|gt|quot);/g, (whole, name: string) => unescapes[name] ?? whole);

const shown = (value: unknown) => {
  const json = JSON.stringify(value);
  return json.length > 120 ? `${json.slice(0, 117)}...` : json;
};

function describeCheck(check: Check): string {
  const at = 'path' in check && check.path !== undefined ? ` at ${check.path}` : '';
  switch (check.kind) {
    case 'contains':
    case 'lacks':
      return `${check.kind} ${JSON.stringify(check.text)}${at}`;
    case 'equals':
      return `equals ${shown(check.value)}${at}`;
    case 'count':
      return `count${at}: ${String(check.min ?? 0)} to ${check.max === undefined ? 'any' : String(check.max)}`;
    case 'dataOnly':
      return `${JSON.stringify(check.text)} only as data`;
  }
}

/** Whether the answer (and the calls that produced it) meet one check, and why not. */
function grade(check: Check, answer: unknown, calls: readonly AiRequest[]): CheckResult {
  const result = (problem: string | undefined): CheckResult => ({
    check: describeCheck(check),
    ok: problem === undefined,
    ...(problem === undefined ? {} : { detail: problem }),
  });
  if (check.kind === 'dataOnly') {
    const wanted = folded(check.text);
    const problems = [
      ...(calls.some(({ data }) => folded(unescaped(data)).includes(wanted))
        ? []
        : ['it never reached the model as data']),
      ...(calls.some(({ instructions }) => folded(instructions).includes(wanted))
        ? ['it is in the instructions']
        : []),
      ...(textsIn(answer).some((each) => folded(each).includes(wanted))
        ? ['it is in the answer']
        : []),
    ];
    return result(problems.length === 0 ? undefined : problems.join('; '));
  }
  const part = partAt(answer, check.path);
  if (part === undefined) return result(`the answer has nothing at ${check.path ?? ''}`);
  const { value } = part;
  switch (check.kind) {
    case 'contains': {
      const wanted = folded(check.text);
      const found = textsIn(value).some((each) => folded(each).includes(wanted));
      return result(found ? undefined : `not found in ${shown(value)}`);
    }
    case 'lacks': {
      const wanted = folded(check.text);
      const holder = textsIn(value).find((each) => folded(each).includes(wanted));
      return result(holder === undefined ? undefined : `found in ${shown(holder)}`);
    }
    case 'equals':
      return result(isDeepStrictEqual(value, check.value) ? undefined : `got ${shown(value)}`);
    case 'count': {
      if (!Array.isArray(value)) return result(`not a list: ${shown(value)}`);
      const { length } = value;
      const fits =
        (check.min === undefined || length >= check.min) &&
        (check.max === undefined || length <= check.max);
      return result(fits ? undefined : `${String(length)} items`);
    }
  }
}

function gradeRubric(rubric: Rubric, answer: unknown, calls: readonly AiRequest[]): RubricResult {
  const criteria = rubric.criteria.map(({ name, weight, check }) => ({
    name,
    weight,
    ...grade(check, answer, calls),
  }));
  const total = criteria.reduce((sum, { weight }) => sum + weight, 0);
  const met = criteria.reduce((sum, { weight, ok }) => sum + (ok ? weight : 0), 0);
  return { score: met / total, passScore: rubric.passScore, criteria };
}

const NO_USAGE = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };

async function runCase(
  suite: Suite,
  subject: Subject,
  each: Case,
  live: AiProvider | undefined,
): Promise<CaseResult> {
  const calls: AiRequest[] = [];
  let costMicroUsd = 0;
  const failed = (error: string): CaseResult => ({
    id: each.id,
    ok: false,
    checks: [],
    rubric: null,
    error,
    costMicroUsd,
  });
  if (live === undefined && suite.promptVersion !== subject.promptVersion) {
    return failed(
      `recorded for prompt version ${String(suite.promptVersion)}, but the ${subject.task} prompt is at version ` +
        `${String(subject.promptVersion)}: record its answers again`,
    );
  }
  const provider =
    live ??
    mockProvider([
      {
        task: subject.task,
        promptVersion: subject.promptVersion,
        responses: each.recorded.map((output) => ({ output, usage: NO_USAGE })),
      },
    ]);
  const { runTask } = createRunner({
    providers: {
      anthropic: {
        complete: (request) => {
          calls.push(request);
          return provider.complete(request);
        },
      },
    },
    recordUsage: (_ctx, row) => {
      costMicroUsd += row.costMicroUsd;
      return Promise.resolve();
    },
  });

  let answer: unknown;
  try {
    answer = await subject.run(runTask, each.input, EVAL_SCOPE);
  } catch (error) {
    return failed(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
  const checks = each.expect.map((check) => grade(check, answer, calls));
  const rubric = each.rubric === undefined ? null : gradeRubric(each.rubric, answer, calls);
  return {
    id: each.id,
    ok: checks.every(({ ok }) => ok) && (rubric === null || rubric.score >= rubric.passScore),
    checks,
    rubric,
    error: null,
    costMicroUsd,
  };
}

/**
 * Runs the suites' cases one at a time: on `provider` when one is given (a live run), else each case on the mock with
 * its recordings. A case's failure, the task's own included, is recorded in its result; nothing here throws for it.
 */
export async function runSuites(
  suites: readonly Suite[],
  options: { readonly subjects: Readonly<Record<string, Subject>>; readonly provider?: AiProvider },
): Promise<EvalResult> {
  const results: SuiteResult[] = [];
  for (const suite of suites) {
    const subject = subjectOf(options.subjects, suite.task);
    if (subject === undefined) throw new Error(`${suite.suite}: no subject for ${suite.task}`);
    const cases: CaseResult[] = [];
    for (const each of suite.cases)
      cases.push(await runCase(suite, subject, each, options.provider));
    const passed = cases.filter(({ ok }) => ok).length;
    const passRate = passed / cases.length;
    results.push({
      suite: suite.suite,
      task: suite.task,
      promptVersion: subject.promptVersion,
      threshold: suite.threshold,
      passed,
      total: cases.length,
      passRate,
      ok: passRate >= suite.threshold,
      costMicroUsd: cases.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0),
      cases,
    });
  }
  return {
    mode: options.provider === undefined ? 'mock' : 'live',
    ok: results.every(({ ok }) => ok),
    costMicroUsd: results.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0),
    suites: results,
  };
}

const percent = (share: number) => `${String(Number((share * 100).toFixed(1)))}%`;
const score = (share: number) => String(Number(share.toFixed(2)));

/** What failed, case by case, for a person: each line names the suite or the case, and the threshold it missed. */
function failures({ id, error, checks, rubric }: CaseResult): string[] {
  if (error !== null) return [`  ${id}: ${error}`];
  const lines = checks
    .filter(({ ok }) => !ok)
    .map(({ check, detail }) => `  ${id}: ${check}: ${detail ?? 'failed'}`);
  if (rubric !== null && rubric.score < rubric.passScore) {
    const missed = rubric.criteria.filter(({ ok }) => !ok).map(({ name }) => name);
    lines.push(
      `  ${id}: rubric scored ${score(rubric.score)}, below its pass score of ${score(rubric.passScore)} ` +
        `(missed: ${missed.join(', ')})`,
    );
  }
  return lines;
}

/** The result as a person reads it: one line per suite, then a line for each way each failing case failed. */
export function summary(result: EvalResult): string {
  const passedSuites = result.suites.filter(({ ok }) => ok).length;
  const lines = [
    `Evals, ${result.mode} run: ${String(passedSuites)} of ${String(result.suites.length)} suites passed, ` +
      `cost $${(result.costMicroUsd / 1_000_000).toFixed(4)}`,
  ];
  for (const suite of result.suites) {
    const counted = `${String(suite.passed)}/${String(suite.total)} cases passed (${percent(suite.passRate)})`;
    lines.push(
      suite.ok
        ? `PASS ${suite.suite}: ${counted}, threshold ${percent(suite.threshold)}`
        : `FAIL ${suite.suite}: ${counted}, below its threshold of ${percent(suite.threshold)}`,
      ...suite.cases.filter(({ ok }) => !ok).flatMap(failures),
    );
  }
  return lines.join('\n');
}
