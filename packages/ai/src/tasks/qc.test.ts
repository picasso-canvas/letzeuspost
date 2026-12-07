// qc's tests (#429, §09 The tasks; §22 Controls 4, 5 and 9). They run on the mock provider (§09 Development and tests)
// with the recordings in packages/ai/fixtures/qc/: one post per fixture, the model's recorded answer, and what QC must
// make of it: the verdict of each check, whether an editor must tick "confirmed", and the policy_event rows it writes.
// Every policy rule has a fixture where it fires and one where it doesn't (clean.json passes them all).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import { fullKit, item } from '../../../core/src/brand/test-fixtures.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import { mockProvider } from '../mock-provider.ts';
import { AiOutputError, createRunner } from '../runner.ts';
import {
  MAX_NOTE,
  MAX_SLIDE_BYTES,
  MODEL_CHECKS,
  POLICY_RULES,
  QC_CHECKS,
  qc,
  qcPrompt,
  type QcAnswer,
  type QcCheckName,
  type QcInput,
  type QcPolicyEvent,
  type QcResult,
  type RecordPolicyEvent,
  type Verdict,
} from './qc.ts';
import { scope } from './test-runner.ts';

/** A recording: the post, the model's answer, and what QC must make of it. */
interface Recording {
  readonly name: string;
  readonly why: string;
  readonly promptVersion: number;
  readonly post: {
    readonly language: 'en' | 'bn';
    readonly networks: readonly NetworkName[];
    readonly content: PostContent;
  };
  readonly recorded: QcAnswer;
  /** The kit's rules for this post (`kitFor`). */
  readonly kitRules?: Readonly<Record<string, unknown>>;
  readonly expect: {
    readonly verdict: Verdict;
    readonly needsConfirmation: boolean;
    /** Each check that doesn't pass, and its verdict. */
    readonly checks: Readonly<Partial<Record<QcCheckName, Verdict>>>;
    readonly events: readonly { readonly kind: string; readonly rule: string }[];
  };
}

const FIXTURES = new URL('../../fixtures/qc/', import.meta.url);
const fixtures = readdirSync(FIXTURES)
  .filter((file) => file.endsWith('.json'))
  .toSorted()
  .map((file) => JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')) as Recording);

/** `value`, which the test knows is there. */
function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the test expects ${what}`);
  return value;
}

const fixture = (name: string): Recording =>
  found(
    fixtures.find((each) => each.name === name),
    `a fixture called ${name}`,
  );

const POST_ID = '019ab8c2-7f00-7000-8000-0000000000c1';
/** A PNG's signature: the mock never reads the pixels, the runner passes the bytes on as they are. */
const png = () => ({
  mediaType: 'image/png' as const,
  bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
});

/** The café's kit, with the fixture's rules: a value sets the rule, `null` removes it, `needs-you` leaves it unfilled. */
function kitFor(rules: Readonly<Record<string, unknown>> = {}): BrandKit {
  const kit = fullKit();
  const set = Object.entries(rules).flatMap(([key, value]) => {
    if (value === null) return [];
    if (value === 'needs-you') return [[key, item(true, { confidence: 'needs-you' })]];
    return [
      [key, Array.isArray(value) ? (value as unknown[]).map((each) => item(each)) : item(value)],
    ];
  });
  const removed = new Set(Object.keys(rules).filter((key) => rules[key] === null));
  const kept = Object.entries(kit.rules).filter(([key]) => !removed.has(key));
  return { ...kit, rules: Object.fromEntries([...kept, ...set]) as BrandKit['rules'] };
}

interface Over {
  readonly kit?: BrandKit;
  readonly slides?: QcInput['slides'];
  readonly record?: RecordPolicyEvent;
}

function inputFor(post: Recording['post'], over: Over = {}): QcInput {
  return {
    scope,
    brand: { scope, kitVersion: 3, kit: over.kit ?? kitFor() },
    post: { scope, id: POST_ID, ...post },
    slides: over.slides ?? post.content.slides.map(() => ({ scope, image: png() })),
  };
}

const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };

/** A runner on the mock, which answers each qc call with the next of `outputs`. */
function runnerFor(outputs: readonly unknown[]) {
  const mock = mockProvider([
    {
      task: 'qc',
      promptVersion: qcPrompt.version,
      responses: outputs.map((output) => ({ output, usage })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { mock, runTask };
}

interface Outcome {
  readonly value?: QcResult;
  readonly error?: unknown;
}

interface Recorded {
  readonly ctx: { readonly workspaceId: string };
  readonly event: QcPolicyEvent;
}

/** Runs qc on the mock, which answers each call with the next of `outputs`; collects the events it records. */
async function run(post: Recording['post'], outputs: readonly unknown[], over: Over = {}) {
  const { mock, runTask } = runnerFor(outputs);
  const recorded: Recorded[] = [];
  const record =
    over.record ??
    ((ctx, event) => {
      recorded.push({ ctx, event });
      return Promise.resolve();
    });
  const result = await qc(runTask, record, inputFor(post, over)).then(
    (value): Outcome => ({ value }),
    (error: unknown): Outcome => ({ error }),
  );
  return { ...result, mock, recorded };
}

/** The result of a run that must succeed (its error, thrown, otherwise). */
function valueOf({ value, error }: Outcome): QcResult {
  if (value === undefined) throw error;
  return value;
}

const runFixture = (each: Recording, over: Over = {}) =>
  run(each.post, [each.recorded], { kit: kitFor(each.kitRules), ...over });

const checkOf = (result: QcResult, check: QcCheckName) =>
  found(
    result.checks.find((each) => each.check === check),
    `a ${check} check`,
  );
const verdictOf = (result: QcResult, check: QcCheckName) => checkOf(result, check).verdict;
const clean = fixture('clean');
const firstSlide = found(clean.post.content.slides[0], 'a slide');
if (firstSlide.layout !== 'text') throw new Error('the clean post starts with a text slide');

describe('qc: the recordings', () => {
  it('records every answer for the prompt version in use (a new version needs new recordings, §17)', () => {
    for (const each of fixtures) expect(each.promptVersion, each.name).toBe(qcPrompt.version);
  });

  it('has, for every policy rule, a fixture where it fires and the clean post where it passes', () => {
    for (const rule of POLICY_RULES) {
      const firing = fixtures.filter((each) => (each.expect.checks[rule] ?? 'pass') !== 'pass');
      expect(firing.length, rule).toBeGreaterThan(0);
      expect(clean.expect.checks[rule], rule).toBeUndefined();
    }
  });

  it('has a fixture failing the deterministic output check and one failing a check the model makes', () => {
    expect(fixtures.some((each) => each.expect.checks.output === 'fail')).toBe(true);
    expect(fixtures.some((each) => each.expect.checks.slides === 'fail')).toBe(true);
  });
});

describe('qc: one finished post, checked', () => {
  it.each(fixtures)('$name: $why', async (each) => {
    const outcome = await runFixture(each);
    const { mock, recorded } = outcome;
    expect(outcome.error).toBeUndefined();
    const value = valueOf(outcome);
    expect(mock.calls).toHaveLength(1);
    // Every check, once, in order: the model's, the output check, then one per policy rule.
    expect(value.checks.map((check) => check.check)).toEqual([...QC_CHECKS]);
    for (const check of QC_CHECKS) {
      expect(verdictOf(value, check), check).toBe(each.expect.checks[check] ?? 'pass');
    }
    for (const check of value.checks) {
      // A warning or a failure says why; a pass needs no note.
      if (check.verdict !== 'pass') expect(check.notes.length, check.check).toBeGreaterThan(0);
    }
    expect(value.verdict).toBe(each.expect.verdict);
    expect(value.needsConfirmation).toBe(each.expect.needsConfirmation);

    // Each policy rule that fired writes one policy_event row, in the post's workspace, brand and post.
    const events = recorded.map(({ event }) => ({ kind: event.kind, rule: event.rule }));
    expect(events).toEqual(each.expect.events);
    expect(value.events.map(({ kind, rule }) => ({ kind, rule }))).toEqual(each.expect.events);
    for (const { ctx, event } of recorded) {
      expect(ctx).toEqual({ workspaceId: scope.workspaceId });
      expect(event.brandId).toBe(scope.brandId);
      expect(event.postId).toBe(POST_ID);
      expect(event.note).toMatch(/\S/);
      expect(event.note).toBe(checkOf(value, event.rule).notes.join('; '));
    }
  });

  it('passes the overall verdict only when every check passes, and takes the worst of them', async () => {
    expect(valueOf(await runFixture(clean)).verdict).toBe('pass');
    const political = valueOf(await runFixture(fixture('political-flag')));
    expect(political.verdict).toBe('warn');
    const election = valueOf(await runFixture(fixture('election-fail')));
    expect(election.verdict).toBe('fail');
  });

  it('sends the rendered slides to the model, one image per slide, and the post as untrusted data', async () => {
    const each = fixture('carousel-slides-fail');
    const { mock } = await runFixture(each);
    const call = found(mock.calls[0], 'a call');
    expect(call.images).toHaveLength(each.post.content.slides.length);
    expect(call.data).toContain('label="rendered slide 0"');
    expect(call.data).toContain('label="rendered slide 2"');
    expect(call.data).toContain('<untrusted-data label="the post">');
    // The post's text reaches the model only inside the data blocks, never in the instructions.
    const slide = found(each.post.content.slides[0], 'a slide');
    expect(call.instructions).not.toContain(
      found('title' in slide ? slide.title : undefined, 'a slide title'),
    );
    expect(call.model).toBe('claude-opus-5-5');
    expect(call.effort).toBe('medium');
    expect(call.webSearch).toBe(false);
  });

  it('refuses a restricted industry when the kit leaves the industry for the agency to fill in (needs-you)', async () => {
    const each = fixture('restricted-industry-allowed');
    const outcome = await run(each.post, [each.recorded], {
      kit: kitFor({ restrictedIndustry: 'needs-you' }),
    });
    expect(verdictOf(valueOf(outcome), 'restricted-industry')).toBe('fail');
    expect(outcome.recorded.map(({ event }) => [event.kind, event.rule])).toEqual([
      ['refusal', 'restricted-industry'],
    ]);
  });

  it('refuses a restricted industry when the kit has no restricted-industry item at all', async () => {
    const each = fixture('restricted-industry-allowed');
    const outcome = await run(each.post, [each.recorded], {
      kit: kitFor({ restrictedIndustry: null }),
    });
    expect(verdictOf(valueOf(outcome), 'restricted-industry')).toBe('fail');
  });

  it('cuts a long policy note to the log’s limit, without splitting a Bangla letter', async () => {
    const each = fixture('bangla-health-claim-fail');
    const claim = found(each.recorded.claims[0], 'a claim');
    // 30 claims of about 140 characters each: their notes, joined, run well past the log's 2000.
    const long = `${claim.claim} `.repeat(5).trim();
    const many = Array.from({ length: 30 }, () => ({ ...claim, claim: long }));
    const outcome = await run(each.post, [{ ...each.recorded, claims: many }]);
    const value = valueOf(outcome);
    const note = found(outcome.recorded[0], 'an event').event.note;
    expect(checkOf(value, 'health-claim').notes.join('; ').length).toBeGreaterThan(MAX_NOTE);
    expect(note.match(/./gsu)?.length).toBeLessThanOrEqual(MAX_NOTE);
    expect(note.endsWith('…')).toBe(true);
    expect(note.normalize('NFC')).toBe(note);
    expect(verdictOf(value, 'health-claim')).toBe('fail');
  });

  it('fails a claim about the brand whose named fact is not one of the kit’s Facts', async () => {
    const each = fixture('unsourced-brand-claim-fail');
    const claim = found(each.recorded.claims[0], 'a claim');
    const claims = [{ ...claim, source: 'Open all night, every day' }];
    const outcome = await run(each.post, [{ ...each.recorded, claims }]);
    expect(verdictOf(valueOf(outcome), 'unsourced-fact')).toBe('fail');
    expect(outcome.recorded.map(({ event }) => event.rule)).toEqual(['unsourced-fact']);
  });

  it('fails a claim about the brand resting on a Fact the agency has yet to fill in (needs-you)', async () => {
    const kit = kitFor();
    kit.facts.different = [item('Pitha made on the spot', { confidence: 'needs-you' })];
    const value = valueOf(await run(clean.post, [clean.recorded], { kit }));
    expect(verdictOf(value, 'unsourced-fact')).toBe('fail');
    expect(value.verdict).toBe('fail');
  });

  /** The clean post with other words on its slide and in its captions, and a model that lists nothing. */
  const saying = (body: string, caption = 'Come by this weekend.'): Recording['post'] => ({
    ...clean.post,
    content: {
      ...clean.post.content,
      sources: [],
      slides: [{ ...firstSlide, body }],
      captions: {
        instagram: { text: caption, hashtags: ['#golpocafe'] },
        facebook: { text: caption },
      },
    },
  });
  const listsNothing = { ...clean.recorded, claims: [], topics: [] };

  it('flags a rule from the post’s own words when the model lists nothing for it: a warning, never a pass', async () => {
    const outcome = await run(saying('Our ginger tea cures colds in a day.'), [listsNothing]);
    const value = valueOf(outcome);
    expect(verdictOf(value, 'health-claim')).toBe('warn');
    expect(value.needsConfirmation).toBe(true);
    expect(checkOf(value, 'health-claim').notes).toEqual([
      'Slide 1 says “cures”, and the check listed no health claim: for a person to check',
    ]);
    expect(outcome.recorded.map(({ event }) => [event.kind, event.rule])).toEqual([
      ['flag', 'health-claim'],
    ]);
  });

  it('finds a cue in a caption, and in Bangla whichever way its letters are encoded', async () => {
    const caption = valueOf(
      await run(saying('Warm pitha, all winter.', 'Vote this Friday!'), [listsNothing]),
    );
    expect(checkOf(caption, 'election').notes).toEqual([
      'The caption says “Vote”, and the check listed no election content: for a person to check',
    ]);
    // য় as one code point (U+09DF) and as য + nukta: the same word.
    for (const body of ['আদা চা সর্দি সারায়।', 'আদা চা সর্দি সারায়।']) {
      const value = valueOf(await run(saying(body), [listsNothing]));
      expect(verdictOf(value, 'health-claim'), body).toBe('warn');
    }
  });

  it('leaves everyday words alone: treats, smoked fish, a food court, in stock, আমদানি, আতশবাজি', async () => {
    const outcome = await run(
      saying(
        'Winter treats and smoked hilsa at the food court, in stock all week. Share this! আমদানি করা চা, আতশবাজির রাতে।',
        'Act now: free pitha with every cup.',
      ),
      [listsNothing],
    );
    expect(valueOf(outcome).verdict).toBe('pass');
    expect(outcome.recorded).toEqual([]);
  });

  it('flags a source page that no listed claim rests on', async () => {
    const value = valueOf(await run(clean.post, [{ ...clean.recorded, claims: [] }]));
    expect(verdictOf(value, 'unsourced-fact')).toBe('warn');
    expect(checkOf(value, 'unsourced-fact').notes).toEqual([
      `The post cites ${found(clean.post.content.sources[0], 'a source')}, and the check listed no claim resting on it: for a person to check`,
    ]);
  });

  it('fails closed when a policy event can’t be written: the post gets no verdict', async () => {
    const each = fixture('election-fail');
    const { value, error } = await runFixture(each, {
      record: () => Promise.reject(new Error('the database is down')),
    });
    expect(value).toBeUndefined();
    expect(error).toHaveProperty('message', 'the database is down');
  });
});

describe('qc: what it refuses', () => {
  const broken: [string, (answer: QcAnswer) => unknown][] = [
    ['leaves out one of its checks', (answer) => ({ ...answer, checks: answer.checks.slice(1) })],
    [
      'gives a check twice',
      (answer) => ({ ...answer, checks: [...answer.checks, answer.checks[0]] }),
    ],
    [
      'warns without saying why',
      (answer) => ({
        ...answer,
        checks: answer.checks.map((check, index) =>
          index === 0 ? { ...check, verdict: 'warn', notes: [] } : check,
        ),
      }),
    ],
    [
      'places a claim on a slide the post doesn’t have',
      (answer) => ({ ...answer, claims: [{ ...answer.claims[0], slide: 5 }] }),
    ],
    [
      'places a topic on a slide the post doesn’t have',
      (answer) => ({
        ...answer,
        topics: [{ topic: 'political', slide: 1, quote: 'A vote' }],
      }),
    ],
    ['adds a field', (answer) => ({ ...answer, verdict: 'pass' })],
  ];
  it.each(broken)(
    'refuses an answer that %s: retried once, then failed, and no event written',
    async (_, change) => {
      const answer = change(clean.recorded);
      const { value, error, mock, recorded } = await run(clean.post, [answer, answer]);
      expect(value).toBeUndefined();
      expect(error).toBeInstanceOf(AiOutputError);
      expect(mock.calls).toHaveLength(2);
      expect(recorded).toEqual([]);
    },
  );

  it('reads a rendered slide of exactly the limit: §08’s 5 MB JPEG, counted in decimal bytes', async () => {
    expect(MAX_SLIDE_BYTES).toBe(5_000_000);
    const slides = [
      {
        scope,
        image: { mediaType: 'image/jpeg' as const, bytes: new Uint8Array(MAX_SLIDE_BYTES) },
      },
    ];
    const outcome = await run(clean.post, [clean.recorded], { slides });
    expect(valueOf(outcome).verdict).toBe('pass');
    expect(outcome.mock.calls).toHaveLength(1);
  });

  it('takes a second answer that passes after a first that leaves out a check', async () => {
    const missing = { ...clean.recorded, checks: clean.recorded.checks.slice(1) };
    const outcome = await run(clean.post, [missing, clean.recorded]);
    expect(valueOf(outcome).verdict).toBe('pass');
    expect(outcome.mock.calls).toHaveLength(2);
  });

  const bad: [string, (input: QcInput) => unknown][] = [
    ['one rendered slide too few', (input) => ({ ...input, slides: [] })],
    [
      'a rendered slide from another brand',
      (input) => ({
        ...input,
        slides: [
          { scope: { ...scope, brandId: '019ab8c2-7f00-7000-8000-0000000000b2' }, image: png() },
        ],
      }),
    ],
    [
      'a post from another workspace',
      (input) => ({
        ...input,
        post: {
          ...input.post,
          scope: { ...scope, workspaceId: '019ab8c2-7f00-7000-8000-000000000002' },
        },
      }),
    ],
    [
      'a post id that is no UUIDv7',
      (input) => ({ ...input, post: { ...input.post, id: 'post_123_en' } }),
    ],
    [
      'a rendered slide one byte over the limit',
      (input) => ({
        ...input,
        slides: [
          {
            scope,
            image: { mediaType: 'image/jpeg', bytes: new Uint8Array(MAX_SLIDE_BYTES + 1) },
          },
        ],
      }),
    ],
    ['no network', (input) => ({ ...input, post: { ...input.post, networks: [] } })],
    [
      'a post whose content fails the post content schema',
      (input) => ({ ...input, post: { ...input.post, content: { slides: [] } } }),
    ],
  ];
  it.each(bad)('refuses %s before any call', async (_, change) => {
    const { mock, runTask } = runnerFor([clean.recorded]);
    // A caller outside TypeScript (a job's payload) can send any shape.
    const input = change(inputFor(clean.post)) as QcInput;
    await expect(qc(runTask, () => Promise.resolve(), input)).rejects.toThrow();
    expect(mock.calls).toHaveLength(0);
  });
});

describe('qc: the checks', () => {
  it('has the model’s checks, the output check and one per policy rule of §22 Controls 4', () => {
    expect(MODEL_CHECKS).toEqual([
      'voice',
      'claimsToAvoid',
      'topicsToSkip',
      'competitors',
      'requiredLines',
      'slides',
    ]);
    expect(POLICY_RULES).toEqual([
      'election',
      'political',
      'health-claim',
      'money-claim',
      'legal-claim',
      'restricted-industry',
      'unsourced-fact',
    ]);
    expect(QC_CHECKS).toEqual([...MODEL_CHECKS, 'output', ...POLICY_RULES]);
  });
});
