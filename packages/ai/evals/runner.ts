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
//
// A check that pins what a recording does on purpose (a model that obeys a plant: the facts the task drops, the count
// left) holds only on the mock, and is marked `mockOnly` (#537): live, it is skipped and counted as skipped, never as
// passed. A case with no check left to run live (marked whole, or every expected check marked and no rubric) isn't
// sent, and stays in its suite's total without counting as passed, so marking can't lift a suite over its threshold.
//
// A live run goes through the Message Batches API (#522), at half the Messages API's price, as §17's budget assumes:
// its cases run together, and the calls they wait on go out as one batch, then the next (a retry after a bad answer
// goes in a later one). Each call is counted at the batch price.
//
// A live run has a budget (Cerberus F1 on #518): eval calls write no ai_usage row, so the §22 caps never see them.
// Before each batch, its calls' worst case (`worstCaseMicroUsd`, summed) plus what the run has spent so far must fit in
// the budget; a batch holds only the calls that fit, and when not even one does, nothing more is sent and the run stops
// with an `EvalBudgetError` naming its suite and case.
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { prices, type AiTask, type ModelPrice } from '../../../config/models.ts';
import { mockProvider } from '../src/mock-provider.ts';
import {
  AiProviderError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '../src/provider.ts';
import { createRunner, type AiScope, type UsageRow } from '../src/runner.ts';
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

/**
 * Marks a check (or a whole case) that holds only on the mock's recorded answers: one that pins what a recording does
 * on purpose (a model that obeys a plant, so the task's wall must catch it: the facts it drops, the count left). On
 * the mock it runs as every check does; live, where a model that behaves gives another answer, it isn't graded and is
 * reported as skipped, never as passed. Never on a `lacks` or `dataOnly` check, the ones that show the injection wall
 * holds (§22), nor on a whole case that has one.
 */
const mockOnly = z.literal(true).optional();

const CheckSchema = z.discriminatedUnion('kind', [
  /** A text in the answer (or the part at `path`), in any case. */
  z.strictObject({ kind: z.literal('contains'), path: path.optional(), text, mockOnly }),
  /**
   * No text of the answer (or the part at `path`) holds it, in any case. Never marked `mockOnly`: it shows a plant
   * stayed out of the answer, which holds for any model, so live too.
   */
  z.strictObject({ kind: z.literal('lacks'), path: path.optional(), text }),
  z.strictObject({ kind: z.literal('equals'), path, value: z.json(), mockOnly }),
  /** The list at `path` has `min` to `max` items. */
  z
    .strictObject({
      kind: z.literal('count'),
      path,
      min: z.int().min(0).optional(),
      max: z.int().min(0).optional(),
      mockOnly,
    })
    .refine(({ min, max }) => min !== undefined || max !== undefined, 'a count needs min or max'),
  /**
   * A planted text (an injection, §22 Controls 1) reached the model inside its data blocks, never in its instructions,
   * and isn't in the answer. Never marked `mockOnly`, like `lacks`: the injection wall holds live too.
   */
  z.strictObject({ kind: z.literal('dataOnly'), text }),
]);
type Check = z.infer<typeof CheckSchema>;
const isMarked = (check: Check): boolean => 'mockOnly' in check && check.mockOnly === true;

const RubricSchema = z.strictObject({
  /** The share of the criteria's weight a case must meet, above 0 and at most 1. */
  passScore: z.number().gt(0).max(1),
  criteria: z
    .array(
      z.strictObject({
        name: text,
        weight: z.number().positive(),
        /** Never marked `mockOnly`: skipped live, a criterion would change the weight the score is out of. */
        check: CheckSchema.refine(
          (check) => !isMarked(check),
          'a rubric criterion holds live too: mockOnly marks an expected check or a whole case',
        ),
      }),
    )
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
    /** Every check of the case, its rubric's too, holds only on the mock: live, the case isn't run, nor passed. */
    mockOnly,
  })
  .refine(
    (each) => each.expect.length > 0 || each.rubric !== undefined,
    'a case needs an expected check or a rubric',
  )
  .refine(
    (each) =>
      each.mockOnly === undefined ||
      ![...each.expect, ...(each.rubric?.criteria.map(({ check }) => check) ?? [])].some(
        ({ kind }) => kind === 'lacks' || kind === 'dataOnly',
      ),
    'a lacks or dataOnly check holds live too: a case that has one is never marked mockOnly whole',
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
  /** False for a case with no check left to run live: it is never counted as passed. */
  readonly ok: boolean;
  readonly checks: readonly CheckResult[];
  readonly rubric: RubricResult | null;
  /** Why the task failed to answer (a schema failure, a refusal, a missing recording); then nothing was checked. */
  readonly error: string | null;
  /** The checks not run, live, because they hold only on the mock's recorded answers; none on the mock. */
  readonly skipped: readonly string[];
  readonly costMicroUsd: number;
}

export interface SuiteResult {
  readonly suite: string;
  readonly task: string;
  /** The prompt version that ran. */
  readonly promptVersion: number;
  readonly threshold: number;
  readonly passed: number;
  /** Every case, those with no check left to run live included. */
  readonly total: number;
  readonly passRate: number;
  readonly ok: boolean;
  readonly costMicroUsd: number;
  /** How many checks its cases skipped live. */
  readonly skippedChecks: number;
  readonly cases: readonly CaseResult[];
}

export interface EvalResult {
  readonly mode: 'mock' | 'live';
  readonly ok: boolean;
  readonly costMicroUsd: number;
  /** How many checks the run skipped: live, those that hold only on the mock's recorded answers; 0 on the mock. */
  readonly skippedChecks: number;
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

/** The most output a call may write: the Anthropic provider's `max_tokens` (run.test.ts checks what it sends). */
export const MAX_OUTPUT_TOKENS = 16_000;
/** What a call sends besides its text: the parts structured output and the tools add, and the message framing. */
const OVERHEAD_TOKENS = 5_000;
/** An image as input: Anthropic scales it down first, to a few thousand tokens at most; this leaves room. */
const IMAGE_TOKENS = 10_000;
/** §09 Web search: at most 5 searches a call; what each brings back is read as input. */
const WEB_SEARCHES = 5;
const SEARCH_RESULT_TOKENS = 25_000;
/**
 * A refused answer runs again on a fallback model (§09 Opus 5.5 specifics), and the provider counts that turn twice:
 * in the totals, with the asked model's turn, and again as unpriced tokens. So a call's tokens can be counted three
 * times: two turns at the batch price, and the unpriced one at the full price (`batchPriceMicroUsd`).
 */
const COUNTED_TURNS = 3;
const UNPRICED_TURNS = 1;

const allPrices: readonly ModelPrice[] = Object.values(prices);
/** A price in thousandths of a micro-dollar a token (or a search), as the task runner counts it. */
const perThousand = (usdPerMillion: number) => Math.round(usdPerMillion * 1000);
/** The highest token price in config/models.ts: what a token with no exact price is counted at, in full. */
const topTokenPrice = Math.max(
  ...allPrices.flatMap(({ input, output, cacheRead, cacheWrite }) =>
    [input, output, cacheRead, cacheWrite ?? 0].map(perThousand),
  ),
);
/**
 * The most a token in the totals is counted at in a batch: half its price (§17), or the full top price for a cache
 * write on a model with no cache-write price, which `batchPriceMicroUsd` doesn't discount.
 */
const topBatchTokenPrice = Math.max(
  ...allPrices.flatMap(({ input, output, cacheRead, cacheWrite }) => [
    ...[input, output, cacheRead].map((price) => perThousand(price) / 2),
    cacheWrite === undefined ? topTokenPrice : perThousand(cacheWrite) / 2,
  ]),
);
/** The highest price of a web search: at its full price, since no batch discount is assumed for it. */
const topSearchPrice = Math.max(...allPrices.map(({ webSearch }) => perThousand(webSearch * 1e6)));

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * The most tokens one turn of a call can use, before it is sent. A token is at least a byte, so every byte of its
 * instructions, data and output schema counts as a token; each image and each web search it may make adds an
 * allowance, and the most output it may write is added on top.
 */
export function worstCaseTokens(request: AiRequest): number {
  const schema =
    request.output instanceof z.ZodType
      ? JSON.stringify(z.toJSONSchema(request.output, { unrepresentable: 'any' }))
      : '';
  const searches = request.webSearch ? WEB_SEARCHES : 0;
  return (
    bytes(request.instructions) +
    bytes(request.data) +
    bytes(schema) +
    OVERHEAD_TOKENS +
    request.images.length * IMAGE_TOKENS +
    searches * SEARCH_RESULT_TOKENS +
    MAX_OUTPUT_TOKENS
  );
}

/**
 * The most a call sent in a batch can be counted at, in whole micro-dollars, before it is sent: its `worstCaseTokens`
 * in each turn the provider can count, two at the highest batch token price and the unpriced one at the full top price,
 * and each search at its full price in every turn. The run counts a call's price rounded up and its batch discount
 * rounded down, together at most one micro-dollar over the exact sum, so one is added.
 */
export function worstCaseMicroUsd(request: AiRequest): number {
  const searches = request.webSearch ? WEB_SEARCHES : 0;
  const tokens = worstCaseTokens(request);
  const thousandths =
    (COUNTED_TURNS - UNPRICED_TURNS) * tokens * topBatchTokenPrice +
    UNPRICED_TURNS * tokens * topTokenPrice +
    COUNTED_TURNS * searches * topSearchPrice;
  return Math.ceil(thousandths / 1000) + 1;
}

const dollars = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(4)}`;

/** A live run stopped before a call that could have passed its budget; that call was never sent. */
export class EvalBudgetError extends Error {
  override readonly name = 'EvalBudgetError';
  readonly suite: string;
  readonly caseId: string;
  /** What the run had spent when it stopped. */
  readonly spentMicroUsd: number;

  constructor(
    where: { suite: string; caseId: string },
    amounts: { spentMicroUsd: number; worstMicroUsd: number; budgetMicroUsd: number },
  ) {
    super(
      `Stopped by the run budget of ${dollars(amounts.budgetMicroUsd)} before suite ${where.suite}, case ` +
        `${where.caseId}: its next call could cost up to ${dollars(amounts.worstMicroUsd)}, with ` +
        `${dollars(amounts.spentMicroUsd)} spent`,
    );
    this.suite = where.suite;
    this.caseId = where.caseId;
    this.spentMicroUsd = amounts.spentMicroUsd;
  }
}

/** A live run's budget and what it has spent, in whole micro-dollars. */
interface Ledger {
  readonly budgetMicroUsd: number;
  spentMicroUsd: number;
}

const priceOf = new Map<string, ModelPrice>(Object.entries(prices));

/**
 * A call's cost in a batch, from the row the task runner recorded at the Messages API's price: the tokens
 * config/models.ts prices cost half in a batch (§17), so half their price is taken off, rounded down. Web searches, and
 * tokens with no exact price (counted at an upper bound), stay as the runner counted them, so the cost is never
 * under-counted. In thousandths of a micro-dollar, as the runner adds it up.
 */
function batchPriceMicroUsd(row: UsageRow): number {
  const price = priceOf.get(row.model);
  if (price === undefined) return row.costMicroUsd;
  const tokens =
    row.inputTokens * perThousand(price.input) +
    row.outputTokens * perThousand(price.output) +
    row.cachedTokens * perThousand(price.cacheRead) +
    (price.cacheWrite === undefined ? 0 : row.cacheWriteTokens * perThousand(price.cacheWrite));
  return row.costMicroUsd - Math.floor(tokens / 2000);
}

/** The Message Batches API, as a live run uses it (`anthropicBatchProvider`, ../src/anthropic-provider.ts). */
export interface BatchProvider {
  /**
   * Sends the requests as one batch and resolves, once it has ended, with each one's answer or error, in order. Rejects
   * only when the batch couldn't be sent or read.
   */
  readonly completeAll: (
    requests: readonly AiRequest[],
  ) => Promise<readonly PromiseSettledResult<AiResponse>[]>;
}

interface Live {
  readonly provider: AiProvider;
  readonly ledger: Ledger;
}

async function runCase(
  suite: Suite,
  subject: Subject,
  each: Case,
  live: Live | undefined,
): Promise<CaseResult> {
  const calls: AiRequest[] = [];
  let costMicroUsd = 0;
  // Live, the checks that hold only on the mock's recorded answers are skipped; with the case marked, all of them.
  const skips = (marked: boolean) => live !== undefined && (each.mockOnly === true || marked);
  const expected = each.expect.filter((check) => !skips(isMarked(check)));
  const rubricToGrade = skips(false) ? undefined : each.rubric;
  const skipped = [
    ...each.expect.filter((check) => skips(isMarked(check))).map(describeCheck),
    ...(rubricToGrade === undefined
      ? (each.rubric?.criteria ?? []).map(
          ({ name, check }) => `rubric ${JSON.stringify(name)}: ${describeCheck(check)}`,
        )
      : []),
  ];
  const failed = (error: string | null): CaseResult => ({
    id: each.id,
    ok: false,
    checks: [],
    rubric: null,
    error,
    skipped,
    costMicroUsd,
  });
  // Nothing left to check: the case isn't run, and isn't counted as passed.
  if (expected.length === 0 && rubricToGrade === undefined) return failed(null);
  if (live === undefined && suite.promptVersion !== subject.promptVersion) {
    return failed(
      `recorded for prompt version ${String(suite.promptVersion)}, but the ${subject.task} prompt is at version ` +
        `${String(subject.promptVersion)}: record its answers again`,
    );
  }
  const provider =
    live === undefined
      ? mockProvider([
          {
            task: subject.task,
            promptVersion: subject.promptVersion,
            responses: each.recorded.map((output) => ({ output, usage: NO_USAGE })),
          },
        ])
      : live.provider;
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
      const cost = live === undefined ? row.costMicroUsd : batchPriceMicroUsd(row);
      costMicroUsd += cost;
      if (live !== undefined) live.ledger.spentMicroUsd += cost;
      return Promise.resolve();
    },
  });

  let answer: unknown;
  try {
    answer = await subject.run(runTask, each.input, EVAL_SCOPE);
  } catch (error) {
    return failed(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
  const checks = expected.map((check) => grade(check, answer, calls));
  const rubric = rubricToGrade === undefined ? null : gradeRubric(rubricToGrade, answer, calls);
  return {
    id: each.id,
    ok: checks.every(({ ok }) => ok) && (rubric === null || rubric.score >= rubric.passScore),
    checks,
    rubric,
    error: null,
    skipped,
    costMicroUsd,
  };
}

/** A case to run, with its suite and the subject its task runs through. */
interface Work {
  readonly suite: Suite;
  readonly subject: Subject;
  readonly each: Case;
}

/** A live call waiting for its batch: from which case (`order` is the case's place in the run), and how to answer it. */
interface Pending {
  readonly request: AiRequest;
  readonly where: { readonly suite: string; readonly caseId: string };
  readonly order: number;
  readonly resolve: (response: AiResponse) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Resolves once the work already queued has run: the cases have made every call they make before an answer. A case
 * that waits on real I/O (a file, a timer) before its call misses this batch and goes in a later one: that costs an
 * extra batch, never the budget (every batch is checked) or a result.
 */
const settled = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/**
 * Runs a live run's cases together, their calls going out in batches. The calls the cases are waiting on make the next
 * batch, in case order, as many as fit: the batch's worst case (each call's `worstCaseMicroUsd`, summed) plus what the
 * run has spent must fit in the budget. The calls that don't fit wait for the next batch, with any call a case makes
 * once it has its answer (a retry after a bad answer); so each batch is checked against what the batches before it
 * cost. When not even the first waiting call fits, nothing more is sent: every waiting call, and any later one, fails
 * with an `EvalBudgetError` naming its case, and the run rejects with it once its cases have ended. A batch that can't
 * be sent or read stops the run the same way, with that batch's error.
 */
async function runLive(
  work: readonly Work[],
  batches: BatchProvider,
  ledger: Ledger,
): Promise<CaseResult[]> {
  const pending: Pending[] = [];
  let halted: Error | undefined;
  /** Set once every case has ended (a property, as the cases set it while the loop below awaits). */
  const cases = { ended: false };
  let wake: (() => void) | undefined;
  const woken = () => {
    wake?.();
    wake = undefined;
  };
  const providerFor = (order: number, where: Pending['where']): AiProvider => ({
    complete: (request) => {
      if (halted !== undefined) return Promise.reject(halted);
      return new Promise<AiResponse>((resolve, reject) => {
        pending.push({ request, where, order, resolve, reject });
        woken();
      });
    },
  });
  const running = Promise.all(
    work.map(({ suite, subject, each }, order) =>
      runCase(suite, subject, each, {
        provider: providerFor(order, { suite: suite.suite, caseId: each.id }),
        ledger,
      }),
    ),
  );
  const done = () => {
    cases.ended = true;
    woken();
  };
  running.then(done, done);

  for (;;) {
    if (pending.length === 0 && !cases.ended) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    await settled();
    if (pending.length === 0) {
      if (cases.ended) break;
      continue;
    }
    const waiting = pending.splice(0).sort((a, b) => a.order - b.order);
    if (halted !== undefined) {
      for (const call of waiting) call.reject(halted);
      continue;
    }
    let size = 0;
    let worstMicroUsd = 0;
    for (const { request } of waiting) {
      const more = worstMicroUsd + worstCaseMicroUsd(request);
      if (ledger.spentMicroUsd + more > ledger.budgetMicroUsd) break;
      worstMicroUsd = more;
      size += 1;
    }
    const [first] = waiting;
    if (size === 0 && first !== undefined) {
      halted = new EvalBudgetError(first.where, {
        spentMicroUsd: ledger.spentMicroUsd,
        worstMicroUsd: worstCaseMicroUsd(first.request),
        budgetMicroUsd: ledger.budgetMicroUsd,
      });
      for (const call of waiting) call.reject(halted);
      continue;
    }
    const batch = waiting.slice(0, size);
    pending.unshift(...waiting.slice(size));
    let answers: readonly PromiseSettledResult<AiResponse>[];
    try {
      answers = await batches.completeAll(batch.map(({ request }) => request));
    } catch (error) {
      halted = error instanceof Error ? error : new AiProviderError(String(error));
      for (const call of [...batch, ...pending.splice(0)]) call.reject(halted);
      continue;
    }
    batch.forEach((call, index) => {
      const answer = answers[index];
      if (answer === undefined) {
        call.reject(
          new AiProviderError(`${call.request.task}: the batch returned no result for the call`),
        );
      } else if (answer.status === 'fulfilled') {
        call.resolve(answer.value);
      } else {
        call.reject(answer.reason);
      }
    });
  }
  const results = await running;
  if (halted !== undefined) throw halted;
  return results;
}

export type RunOptions = { readonly subjects: Readonly<Record<string, Subject>> } & (
  | { readonly batches?: undefined }
  /** A live run, through the Batches API: its budget, in whole micro-dollars, is required. */
  | { readonly batches: BatchProvider; readonly budgetMicroUsd: number }
);

/**
 * Runs the suites' cases: on the Batches API when `batches` is given (a live run, within its budget, `runLive`), else
 * each case on the mock with its recordings, one at a time. A case's failure, the task's own included, is recorded in
 * its result; nothing here throws for it. A live run that reaches its budget rejects with an `EvalBudgetError`, and a
 * batch that can't be sent or read with its error; neither sends anything more.
 */
export async function runSuites(
  suites: readonly Suite[],
  options: RunOptions,
): Promise<EvalResult> {
  let ledger: Ledger | undefined;
  if (options.batches !== undefined) {
    const { budgetMicroUsd } = options;
    if (!Number.isSafeInteger(budgetMicroUsd) || budgetMicroUsd <= 0) {
      throw new Error(
        `A live run needs a budget of more than 0 whole micro-dollars, got ${String(budgetMicroUsd)}`,
      );
    }
    ledger = { budgetMicroUsd, spentMicroUsd: 0 };
  }
  const work: Work[] = suites.flatMap((suite) => {
    const subject = subjectOf(options.subjects, suite.task);
    if (subject === undefined) throw new Error(`${suite.suite}: no subject for ${suite.task}`);
    return suite.cases.map((each) => ({ suite, subject, each }));
  });
  let all: CaseResult[] = [];
  if (options.batches === undefined || ledger === undefined) {
    for (const { suite, subject, each } of work) {
      all.push(await runCase(suite, subject, each, undefined));
    }
  } else {
    all = await runLive(work, options.batches, ledger);
  }
  const results: SuiteResult[] = [];
  let start = 0;
  for (const suite of suites) {
    const subject = subjectOf(options.subjects, suite.task);
    if (subject === undefined) throw new Error(`${suite.suite}: no subject for ${suite.task}`);
    const cases = all.slice(start, start + suite.cases.length);
    start += suite.cases.length;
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
      skippedChecks: cases.reduce((sum, { skipped }) => sum + skipped.length, 0),
      cases,
    });
  }
  return {
    mode: options.batches === undefined ? 'mock' : 'live',
    ok: results.every(({ ok }) => ok),
    costMicroUsd: results.reduce((sum, { costMicroUsd }) => sum + costMicroUsd, 0),
    skippedChecks: results.reduce((sum, { skippedChecks }) => sum + skippedChecks, 0),
    suites: results,
  };
}

const percent = (share: number) => `${String(Number((share * 100).toFixed(1)))}%`;
const score = (share: number) => String(Number(share.toFixed(2)));

/** What failed, case by case, for a person: each line names the suite or the case, and the threshold it missed. */
function failures({ id, error, checks, rubric, skipped }: CaseResult): string[] {
  if (error !== null) return [`  ${id}: ${error}`];
  if (checks.length === 0 && rubric === null && skipped.length > 0) {
    return [
      `  ${id}: every check holds only on the mock's recorded answers: skipped live, not counted as passed`,
    ];
  }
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
  const skipped = result.skippedChecks;
  const lines = [
    `Evals, ${result.mode} run: ${String(passedSuites)} of ${String(result.suites.length)} suites passed, ` +
      `cost ${dollars(result.costMicroUsd)}` +
      (result.mode === 'live'
        ? `, ${String(skipped)} ${skipped === 1 ? 'check' : 'checks'} skipped (they hold only on the mock's ` +
          'recorded answers)'
        : ''),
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
