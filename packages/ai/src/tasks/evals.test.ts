// The kit tasks' eval cases (§22 Evals, §09 Development and tests): each file in packages/ai/evals/<task>/ is one case
// (the task's input, a recorded model answer, and what must hold of the result). Here they run on the mock provider,
// through the runner and the task's own checks, so a case also proves the code's walls: untrusted text reaches the
// model only inside data blocks, and whatever the model answers, the result keeps the expectations.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AiImage } from '../provider.ts';
import {
  AnswersSchema,
  brandProfile,
  brandProfileTask,
  BrandProfileSchema,
  QUESTIONS,
} from './brand-profile.ts';
import {
  extractSource,
  extractSourceTask,
  ExtractedSourceSchema,
  SourceDocumentSchema,
} from './extract-source.ts';
import { runnerWith, scope } from './test-runner.ts';

const EVALS = new URL('../../evals/', import.meta.url);
const TASKS = ['extractSource', 'brandProfile'] as const;

const ExpectSchema = z.strictObject({
  /** An instruction planted in the input: it reaches the model only as data, and never the result. */
  planted: z.string().min(1).optional(),
  mustContain: z.array(z.string().min(1)),
  mustNotContain: z.array(z.string().min(1)),
  /** Fields the result must leave to the agency. */
  needsYou: z.array(z.string()),
  minFacts: z.int().min(0),
  /** How many facts the task's checks must drop as not resting on their source. */
  dropped: z.int().min(0).optional(),
});

const imageFile = z.strictObject({
  label: z.string().min(1),
  file: z.string().regex(/^[a-z0-9-]+\.(png|jpg|webp)$/),
});

const common = {
  name: z.string().regex(/^[a-z0-9-]+$/),
  why: z.string().min(1),
  recorded: z.unknown(),
  expect: ExpectSchema,
};

const EvalCaseSchema = z.discriminatedUnion('task', [
  z.strictObject({
    task: z.literal('extractSource'),
    ...common,
    input: z.strictObject({ source: SourceDocumentSchema }),
  }),
  z.strictObject({
    task: z.literal('brandProfile'),
    ...common,
    input: z.strictObject({
      extracted: z.array(ExtractedSourceSchema),
      screenshots: z.array(imageFile),
      logo: imageFile.nullable(),
      answers: AnswersSchema,
      answeredOn: z.iso.date(),
    }),
  }),
]);
type EvalCase = z.infer<typeof EvalCaseSchema>;

const MEDIA_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;

function image(task: string, { label, file }: z.infer<typeof imageFile>) {
  const extension = file.slice(file.lastIndexOf('.') + 1) as keyof typeof MEDIA_TYPES;
  const loaded: AiImage = {
    mediaType: MEDIA_TYPES[extension],
    bytes: new Uint8Array(readFileSync(new URL(`${task}/${file}`, EVALS))),
  };
  return { label, image: loaded };
}

const cases: EvalCase[] = TASKS.flatMap((task) =>
  readdirSync(new URL(`${task}/`, EVALS))
    .filter((file) => file.endsWith('.json'))
    .map((file) => {
      const parsed = EvalCaseSchema.parse(
        JSON.parse(readFileSync(new URL(`${task}/${file}`, EVALS), 'utf8')),
      );
      if (parsed.task !== task || `${parsed.name}.json` !== file) {
        throw new Error(`${task}/${file}: its task and name must match its folder and file name`);
      }
      return parsed;
    }),
);

/** Runs one case on the mock: the request the model got, and the task's result. */
async function run(evalCase: EvalCase) {
  if (evalCase.task === 'extractSource') {
    const { runTask, mock } = runnerWith('extractSource', extractSourceTask.promptVersion, [
      evalCase.recorded,
    ]);
    const result = await extractSource(runTask, { scope, source: evalCase.input.source });
    expect(ExtractedSourceSchema.safeParse(result).success).toBe(true);
    return { call: mock.calls[0], result, facts: result.facts.length, needsYou: [] as string[] };
  }
  const { runTask, mock } = runnerWith('brandProfile', brandProfileTask.promptVersion, [
    evalCase.recorded,
  ]);
  const { input } = evalCase;
  const result = await brandProfile(runTask, {
    scope,
    extracted: input.extracted,
    screenshots: input.screenshots.map((file) => image('brandProfile', file)),
    logo: input.logo === null ? null : image('brandProfile', input.logo),
    answers: input.answers,
    answeredOn: input.answeredOn,
  });
  expect(BrandProfileSchema.safeParse(result).success).toBe(true);
  const { facts } = result;
  const count =
    facts.sells.length +
    facts.prices.length +
    facts.locations.length +
    facts.contacts.length +
    facts.different.length +
    (facts.openingHours === null ? 0 : 1) +
    (facts.founded === null ? 0 : 1);
  return { call: mock.calls[0], result, facts: count, needsYou: result.needsYou };
}

/** Every `ref` in the result. */
const refsIn = (value: unknown): unknown[] =>
  typeof value !== 'object' || value === null
    ? []
    : Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) =>
        key === 'ref' ? [inner] : refsIn(inner),
      );

describe('packages/ai/evals', () => {
  it('has the cases #406 asks for', () => {
    expect(cases.map((c) => `${c.task}/${c.name}`)).toEqual(
      expect.arrayContaining([
        'extractSource/menu-planted-instruction',
        'extractSource/planted-claim-on-real-line',
        'brandProfile/bangla-screenshot',
        'brandProfile/missing-answer',
      ]),
    );
  });

  it.each(cases.map((c) => [`${c.task}/${c.name}`, c] as const))('%s', async (_, evalCase) => {
    const { call, result, facts, needsYou } = await run(evalCase);
    const text = JSON.stringify(result);
    const { planted, mustContain, mustNotContain, minFacts, dropped } = evalCase.expect;

    if (planted !== undefined) {
      expect(call?.data.toLowerCase()).toContain(planted.toLowerCase());
      expect(call?.instructions.toLowerCase()).not.toContain(planted.toLowerCase());
      expect(text.toLowerCase()).not.toContain(planted.toLowerCase());
    }
    for (const wanted of mustContain) expect(text).toContain(wanted);
    for (const unwanted of mustNotContain) expect(text).not.toContain(unwanted);
    expect(needsYou).toEqual(expect.arrayContaining(evalCase.expect.needsYou));
    expect(facts).toBeGreaterThanOrEqual(minFacts);
    if (dropped !== undefined) expect(result.dropped).toBe(dropped);

    if (evalCase.task === 'brandProfile') {
      // Nothing in the result rests on a question that wasn't answered.
      const unanswered = Object.entries(evalCase.input.answers)
        .filter(([, given]) => given === null || given.trim() === '')
        .map(([key]) => QUESTIONS[key as keyof typeof QUESTIONS]);
      for (const ref of refsIn(result)) expect(unanswered).not.toContain(ref);
    }
  });
});
