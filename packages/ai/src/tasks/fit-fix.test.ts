// fitFix's tests (#428, §09 The tasks, Native Bangla; §08 The fit check and The shortening loop; §22 Controls 1 and 3).
// They run on the mock provider (§09 Development and tests) with the recordings in packages/ai/fixtures/fit-fix/: an
// accepted answer in English and in Bangla for each kind of field (a title, a list's items, a supplied quote, Bangla
// digits), and in rejected/ the answers the task's checks must refuse. A refused answer is retried once by the runner,
// then the task fails with a plain reason; the third try of a post is refused before any call (§08: at most 2 tries).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fullKit } from '../../../core/src/brand/test-fixtures.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import type { FitReport } from '../../../render/src/fit/report.ts';
import { mockProvider } from '../mock-provider.ts';
import { AiOutputError, createRunner } from '../runner.ts';
import {
  FitFixInputError,
  fitFix,
  fitFixPrompt,
  MAX_FIT_TRIES,
  type FitFixInput,
} from './fit-fix.ts';
import { scope } from './test-runner.ts';

/** A recording: the post and the failing fit reports the task is given, and the answer the model gave. */
interface Recording {
  readonly name: string;
  readonly why: string;
  readonly promptVersion: number;
  readonly language: 'en' | 'bn';
  readonly networks: FitFixInput['networks'];
  readonly content: PostContent;
  readonly reports: readonly FitReport[];
  readonly recorded: { readonly fields: readonly { field: string; value: string | string[] }[] };
}

/** An answer the checks must refuse: it reuses the input of the accepted recording named in `base`. */
interface Rejected {
  readonly name: string;
  readonly base: string;
  readonly why: string;
  /** A phrase the refusal says. */
  readonly rejected: string;
  readonly promptVersion: number;
  readonly recorded: unknown;
}

const FIXTURES = new URL('../../fixtures/fit-fix/', import.meta.url);
const read = <T>(dir: URL): T[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .toSorted()
    .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as T);

const accepted = read<Recording>(FIXTURES);
const rejected = read<Rejected>(new URL('rejected/', FIXTURES));

/** `value`, which the test knows is there. */
function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the test expects ${what}`);
  return value;
}

const base = (name: string): Recording =>
  found(
    accepted.find((each) => each.name === name),
    `a recording called ${name}`,
  );

const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };
const LESSONS = ['Editors shorten headlines to 5 words'];

/** The input of a recording, for the café's kit (it avoids the word "cheap"). */
const inputOf = (fixture: Recording, over: Partial<FitFixInput> = {}): FitFixInput => ({
  scope,
  brand: { scope, kitVersion: 3, kit: fullKit(), lessons: LESSONS },
  language: fixture.language,
  networks: fixture.networks,
  content: structuredClone(fixture.content),
  reports: structuredClone(fixture.reports),
  attempt: 1,
  ...over,
});

/** A runner on the mock, which answers each fitFix call with the next of `outputs`. */
function runnerFor(outputs: readonly unknown[]) {
  const mock = mockProvider([
    {
      task: 'fitFix',
      promptVersion: fitFixPrompt.version,
      responses: outputs.map((output) => ({ output, usage })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { mock, runTask };
}

/** Runs fitFix on the mock answering `outputs`: the post or the error, and the mock. */
async function run(
  input: FitFixInput,
  outputs: readonly unknown[],
): Promise<{ value?: PostContent; error?: unknown; mock: ReturnType<typeof runnerFor>['mock'] }> {
  const { mock, runTask } = runnerFor(outputs);
  const outcome: { value?: PostContent; error?: unknown } = await fitFix(runTask, input).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return { ...outcome, mock };
}

/** Why the runner refused an answer: the cause of an `AiOutputError` (a JSON list of zod issues), or the error. */
const causeOf = (error: unknown): string =>
  error instanceof Error ? String(error.cause) : String(error);

/** A post with the field at `path` (`slides[0].title`) set to `value`, the rest as it was. */
function with_(content: PostContent, path: string, value: unknown): PostContent {
  const [, index, key] = found(
    /^slides\[(\d+)\]\.([A-Za-z]+)$/.exec(path) ?? undefined,
    `a field path: ${path}`,
  );
  const copy = structuredClone(content);
  Object.assign(found(copy.slides[Number(index)], `slide of ${path}`), {
    [found(key, 'a key')]: value,
  });
  return copy;
}

describe('fitFix: shorter words for the fields a fit report names', () => {
  it('has recordings in English and in Bangla', () => {
    expect(new Set(accepted.map(({ language }) => language))).toEqual(new Set(['en', 'bn']));
    expect(accepted.length).toBeGreaterThanOrEqual(4);
    expect(rejected.length).toBeGreaterThanOrEqual(10);
  });

  for (const fixture of accepted) {
    it(`${fixture.name}: ${fixture.why}`, async () => {
      expect(fixture.promptVersion).toBe(fitFixPrompt.version);
      const { value, error, mock } = await run(inputOf(fixture), [fixture.recorded]);
      expect(error).toBeUndefined();
      // The answer's text goes into the named fields and nowhere else.
      const expected = fixture.recorded.fields.reduce(
        (content, { field, value: text }) => with_(content, field, text),
        fixture.content,
      );
      expect(value).toEqual(expected);
      expect(mock.calls).toHaveLength(1);
    });
  }

  it('keeps every other field, the captions, the sources and the image requests as they were', async () => {
    const fixture = base('en-fact-title');
    const { value } = await run(inputOf(fixture), [fixture.recorded]);
    const [before, after] = [fixture.content.slides[0], value?.slides[0]];
    expect({ ...after, title: '' }).toEqual({ ...before, title: '' });
    expect(value?.captions).toEqual(fixture.content.captions);
    expect(value?.sources).toEqual(fixture.content.sources);
    expect(value?.imageRequests).toEqual(fixture.content.imageRequests);
  });

  it('does not change the post it was given', async () => {
    const fixture = base('en-fact-title');
    const input = inputOf(fixture);
    await run(input, [fixture.recorded]);
    expect(input.content).toEqual(fixture.content);
  });

  it('asks for the strictest failing size: the smallest target of a field', async () => {
    const fixture = base('bn-offer-details');
    const { mock } = await run(inputOf(fixture), [fixture.recorded]);
    const [call] = mock.calls;
    expect(fixture.reports).toHaveLength(2);
    expect(call?.data).toContain('&quot;targetGraphemes&quot;:30');
    expect(call?.data).not.toContain('&quot;targetGraphemes&quot;:32');
  });

  it("gives the model the slide and the report as data, and the instructions don't hold either", async () => {
    const fixture = base('en-fact-title');
    const { mock } = await run(inputOf(fixture), [fixture.recorded]);
    const [call] = mock.calls;
    expect(call?.data).toContain('label="slide 1"');
    expect(call?.data).toContain('anything else on earth');
    expect(call?.data).toContain('slides[0].title');
    expect(call?.data).toContain('&quot;language&quot;:&quot;en&quot;');
    expect(call?.instructions).not.toContain('anything else on earth');
    expect(call?.promptVersion).toBe(fitFixPrompt.version);
  });

  it('keeps the instructions byte-identical between two posts, so they stay cached', async () => {
    const first = await run(inputOf(base('en-fact-title')), [base('en-fact-title').recorded]);
    const second = await run(inputOf(base('bn-cover-title')), [base('bn-cover-title').recorded]);
    expect(first.mock.calls[0]?.instructions).toBe(second.mock.calls[0]?.instructions);
  });

  it('has a versioned prompt on the product rules', () => {
    expect(fitFixPrompt.task).toBe('fitFix');
    expect(Number.isInteger(fitFixPrompt.version)).toBe(true);
    expect(fitFixPrompt.version).toBeGreaterThanOrEqual(1);
    expect(fitFixPrompt.rules.version).toBeGreaterThanOrEqual(1);
  });

  it("still fixes a post that already had a problem checkOutput finds, which isn't the answer's", async () => {
    const fixture = base('en-fact-title');
    const content = structuredClone(fixture.content);
    const slide = found(content.slides[0], 'a slide');
    if (slide.layout !== 'fact') throw new Error('the test expects a fact slide');
    slide.body = `${slide.body} Not cheap, not dear.`;
    const { value, error } = await run(inputOf(fixture, { content }), [fixture.recorded]);
    expect(error).toBeUndefined();
    expect(value?.slides[0]).toMatchObject({ title: 'After water, the world drinks *tea*' });
  });
});

describe('fitFix: refuses an answer that is wrong (once more, then fails with the reason)', () => {
  for (const fixture of rejected) {
    it(`${fixture.name}: ${fixture.why}`, async () => {
      const from = base(fixture.base);
      expect(fixture.promptVersion).toBe(fitFixPrompt.version);
      const { value, error, mock } = await run(inputOf(from), [fixture.recorded, fixture.recorded]);
      expect(value).toBeUndefined();
      expect(error).toBeInstanceOf(AiOutputError);
      expect(causeOf(error)).toContain(fixture.rejected);
      // The runner asks once more (§09: a schema failure is retried once), then gives up.
      expect(mock.calls).toHaveLength(2);
    });
  }

  it('takes the second answer when the first was refused and the second is right', async () => {
    const from = base('en-fact-title');
    const wrong = found(
      rejected.find(({ name }) => name === 'over-target'),
      'the over-target recording',
    );
    const { value, error, mock } = await run(inputOf(from), [wrong.recorded, from.recorded]);
    expect(error).toBeUndefined();
    expect(value?.slides[0]).toMatchObject({ title: 'After water, the world drinks *tea*' });
    expect(mock.calls).toHaveLength(2);
  });
});

describe('fitFix: at most 2 tries per post', () => {
  it('allows the first and the second try', async () => {
    const fixture = base('en-fact-title');
    expect(MAX_FIT_TRIES).toBe(2);
    for (const attempt of [1, 2]) {
      const { error } = await run(inputOf(fixture, { attempt }), [fixture.recorded]);
      expect(error).toBeUndefined();
    }
  });

  it('refuses a third try before any call', async () => {
    const fixture = base('en-fact-title');
    const { error, mock } = await run(inputOf(fixture, { attempt: 3 }), [fixture.recorded]);
    expect(error).toBeInstanceOf(FitFixInputError);
    expect(String(error)).toContain('at most 2 tries');
    expect(mock.calls).toHaveLength(0);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a try numbered %s', async (attempt) => {
    const fixture = base('en-fact-title');
    const { error, mock } = await run(inputOf(fixture, { attempt }), [fixture.recorded]);
    expect(error).toBeInstanceOf(FitFixInputError);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('fitFix: refuses what it cannot fix, before any call', () => {
  const refused = async (input: FitFixInput, phrase: string) => {
    const { error, mock } = await run(input, [base('en-fact-title').recorded]);
    expect(error).toBeInstanceOf(FitFixInputError);
    expect(String(error)).toContain(phrase);
    expect(mock.calls).toHaveLength(0);
  };

  it('a report that is out of date: its length is not the field’s length now', async () => {
    const fixture = base('en-fact-title');
    const reports = structuredClone(fixture.reports);
    const field = found(reports[0]?.fields[0], 'a field');
    field.graphemes += 3;
    await refused(inputOf(fixture, { reports }), 'out of date');
  });

  it('reports that all pass: there is nothing to shorten', async () => {
    const fixture = base('en-fact-title');
    const reports = fixture.reports.map((report) => ({
      ...report,
      status: 'pass' as const,
      fields: [],
    }));
    await refused(inputOf(fixture, { reports }), 'nothing to shorten');
  });

  it('no reports at all', async () => {
    await refused(inputOf(base('en-fact-title'), { reports: [] }), 'nothing to shorten');
  });

  it('reports of two different slides', async () => {
    const fixture = base('en-fact-title');
    const [first] = fixture.reports;
    const second = { ...found(first, 'a report'), slide: 2 };
    await refused(inputOf(fixture, { reports: [found(first, 'a report'), second] }), 'one slide');
  });

  it('a report for a slide the post does not have', async () => {
    const fixture = base('en-fact-title');
    const report = found(fixture.reports[0], 'a report');
    const reports = [
      {
        ...report,
        slide: 2,
        fields: report.fields.map((field) => ({ ...field, field: 'slides[1].title' })),
      },
    ];
    await refused(inputOf(fixture, { reports }), 'no slide');
  });

  it('a field whose path is not on its report’s slide', async () => {
    const fixture = base('en-fact-title');
    const report = found(fixture.reports[0], 'a report');
    const reports = [
      { ...report, fields: report.fields.map((field) => ({ ...field, field: 'slides[1].title' })) },
    ];
    await refused(inputOf(fixture, { reports }), 'slide 1');
  });

  it('a field the slide has no text for', async () => {
    const fixture = base('en-fact-title');
    const report = found(fixture.reports[0], 'a report');
    const reports = [
      {
        ...report,
        fields: report.fields.map((field) => ({ ...field, field: 'slides[0].nothing' })),
      },
    ];
    await refused(inputOf(fixture, { reports }), 'no text');
  });

  it('a report that is not a fit report', async () => {
    const fixture = base('en-fact-title');
    const reports = [{ size: 'huge' }] as unknown as FitReport[];
    await refused(inputOf(fixture, { reports }), 'fit report');
  });

  it("a supplied quote's other fields: only the quote itself may be trimmed", async () => {
    const fixture = base('en-quote-trim');
    const report = found(fixture.reports[0], 'a report');
    const reports = [
      {
        ...report,
        fields: [
          { ...found(report.fields[0], 'a field'), field: 'slides[0].customer', graphemes: 12 },
        ],
      },
    ];
    await refused(inputOf(fixture, { reports }), 'only the quote');
  });

  it('a post in a language that is neither English nor Bangla', async () => {
    const fixture = base('en-fact-title');
    await refused(inputOf(fixture, { language: 'fr' as 'en' }), 'language');
  });

  it('a network the app does not know, or no network at all', async () => {
    const fixture = base('en-fact-title');
    await refused(inputOf(fixture, { networks: ['myspace' as 'instagram'] }), 'network');
    await refused(inputOf(fixture, { networks: [] }), 'network');
  });
});
