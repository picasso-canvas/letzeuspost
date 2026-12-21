// writePost's tests (#425, #426, §09 The tasks, Web search, Native Bangla, Learning per brand, How a batch runs step 3;
// §22 Controls 1, 2 and 3; §07 one language per post). They run on the mock provider (§09 Development and tests) with
// the recordings in packages/ai/fixtures/write-post/: one English answer per layout that must be accepted, in rejected/
// the answers the task's checks must refuse (an invented claim about the client among them), and in linked/, for each
// of the 3 sample brands (the seed's kits, §17 Test data, each with a Bangla name: `sampleKit` below), one idea written
// in English and in Bangla. A recording of a fact, stat or photo-card post lists in `searched` the pages its web
// searches returned, as the provider reports them (#425 Decision 1). A refused answer is retried once by the runner,
// then the task fails with a plain reason.
//
// A Bangla post needs the brand's Bangla name (Zeus decided 2026-12-07). It is written natively, never translated:
// there is no translate task, neither call of a pair sees the other's answer, and no Bangla recording has the shape a
// translation of its English twin would have.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { models } from '../../../../config/models.ts';
import { networks } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import { fullKit, item } from '../../../core/src/brand/test-fixtures.ts';
import { LAYOUT_NAMES } from '../../../core/src/post/index.ts';
import { sampleBrands } from '../../../db/src/seed/sample-brands.ts';
import { mockProvider } from '../mock-provider.ts';
import { AiOutputError, createRunner } from '../runner.ts';
import { scope } from './test-runner.ts';
import {
  FACT_LAYOUTS,
  MAX_EXAMPLES,
  NoBanglaNameError,
  PICK_LATER,
  writeLinkedPair,
  writePost,
  writePostPrompt,
  type Language,
  type WritePostAnswer,
  type WritePostAnswerSchemas,
  type WritePostIdea,
  type WritePostInput,
} from './write-post.ts';

/** A recording of one post: the idea, the model's answer, and for a refused one what the refusal says. */
interface Recording {
  readonly name: string;
  readonly why: string;
  readonly promptVersion: number;
  readonly idea: WritePostIdea;
  readonly recorded: WritePostAnswer;
  readonly searched?: readonly string[];
  /** The sample brand whose kit the answer is for (the café's `fullKit` when there's none). */
  readonly brand?: string;
  readonly memes?: boolean;
  readonly language?: Language;
  /** What the refusal says, for a recording in rejected/. */
  readonly rejected?: string;
  /** Where the refusal points, as `a.0.b` paths. */
  readonly refusedAt?: readonly string[];
}

/** A linked recording: one sample brand's idea, written in English and in Bangla. */
interface LinkedRecording {
  readonly name: string;
  readonly why: string;
  readonly promptVersion: number;
  readonly brand: string;
  readonly lessons: readonly string[];
  readonly idea: WritePostIdea;
  readonly en: z.infer<(typeof WritePostAnswerSchemas)['en']>;
  readonly bn: z.infer<(typeof WritePostAnswerSchemas)['bn']>;
}

const FIXTURES = new URL('../../fixtures/write-post/', import.meta.url);
const read = <T>(dir: URL): T[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .toSorted()
    .map((file) => JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as T);

const accepted = read<Recording>(FIXTURES);
const rejected = read<Recording>(new URL('rejected/', FIXTURES));
const linked = read<LinkedRecording>(new URL('linked/', FIXTURES));

/** `value`, which the test knows is there. */
function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the test expects ${what}`);
  return value;
}

/** The recording called `name` in `list`. */
const named = <T extends { readonly name: string }>(list: readonly T[], name: string): T =>
  found(
    list.find((each) => each.name === name),
    `a recording called ${name}`,
  );

/** The item at `index` of `list`. */
const nth = <T>(list: readonly T[], index: number): T =>
  found(list[index], `an item ${String(index)}`);

/** Why the runner refused an answer: the cause of an `AiOutputError` (a JSON list of zod issues), or the error. */
const causeOf = (error: unknown): string =>
  error instanceof Error ? String(error.cause) : String(error);

/** The paths of the issues in a refused answer's cause, as `a.0.b`. */
const pathsOf = (cause: string): string[] =>
  (JSON.parse(cause) as { path: (string | number)[] }[]).map((issue) => issue.path.join('.'));

/** The sample brands the seed gives no Bangla name, and the one these tests give them; the seed's kits stay as they are. */
const NAMES_BN: Readonly<Record<string, string>> = {
  'Ironline Studio': 'আয়রনলাইন স্টুডিও',
  'Brightwell Dental': 'ব্রাইটওয়েল ডেন্টাল',
};

/** A fresh copy of the seed's kit for `brand`, without the Bangla name these tests add. */
function seedKit(brand: string): BrandKit {
  return found(
    sampleBrands().find(({ nameEn }) => nameEn === brand),
    `a sample brand ${brand}`,
  ).kit;
}

/** A fresh copy of `brand`'s kit, with a Bangla name: the seed's, or the one these tests give it. */
function sampleKit(brand: string): BrandKit {
  const kit = seedKit(brand);
  const nameBn = NAMES_BN[brand];
  if (nameBn !== undefined) kit.identity.nameBn = item(nameBn);
  return kit;
}

/** The recording's sample brand's kit, or the café's, with memes switched on when the recording asks. */
const kitFor = (fixture: Recording): BrandKit => {
  const kit = fixture.brand === undefined ? fullKit() : sampleKit(fixture.brand);
  if (fixture.memes === true) kit.rules.memes = item(true);
  return kit;
};

const LESSONS = ['Editors shorten headlines to 5 words'];
const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };

/**
 * A runner on the mock, which answers each writePost call with the next of `outputs`. With `searched`, each call's web
 * searches returned those pages (#425 Decision 1); without it, none.
 */
function runnerFor(outputs: readonly unknown[], searched?: readonly string[]) {
  const pages = searched === undefined ? {} : { searchedUrls: searched };
  const mock = mockProvider([
    {
      task: 'writePost',
      promptVersion: writePostPrompt.version,
      responses: outputs.map((output) => ({ output, usage, ...pages })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { mock, runTask };
}

interface Outcome {
  readonly value?: WritePostAnswer;
  readonly error?: unknown;
}

interface Over {
  readonly kit?: BrandKit;
  readonly lessons?: readonly string[];
  readonly examples?: WritePostInput['examples'];
  readonly language?: Language;
  readonly searched?: readonly string[] | undefined;
}

/** Runs writePost for `input` on the mock answering `outputs`. */
async function runInput(
  input: WritePostInput,
  outputs: readonly unknown[],
  searched?: readonly string[],
) {
  const { mock, runTask } = runnerFor(outputs, searched);
  const result = await writePost(runTask, input).then(
    (value): Outcome => ({ value }),
    (error: unknown): Outcome => ({ error }),
  );
  return { ...result, mock };
}

/** Runs writePost for `idea`, for the café's kit in English unless `over` says otherwise. */
const run = (idea: WritePostIdea, outputs: readonly unknown[], over: Over = {}) =>
  runInput(
    {
      scope,
      brand: {
        scope,
        kitVersion: 3,
        kit: over.kit ?? fullKit(),
        lessons: over.lessons ?? LESSONS,
      },
      examples: over.examples ?? [],
      idea,
      language: over.language ?? 'en',
    },
    outputs,
    over.searched,
  );

const cover = named(accepted, 'cover');
const coverIdea = cover.idea;
const coverAnswer = cover.recorded;

describe('writePost: the recordings', () => {
  it('has an accepted recording for every layout', () => {
    expect(accepted.map((fixture) => fixture.idea.layout).toSorted()).toEqual(
      [...LAYOUT_NAMES].toSorted(),
    );
  });

  it('records every answer for the prompt version in use (a new version needs new recordings, §17)', () => {
    for (const fixture of [...accepted, ...rejected, ...linked]) {
      expect(fixture.promptVersion, fixture.name).toBe(writePostPrompt.version);
    }
  });

  it('has an English and a Bangla recording for each of the 3 sample brands', () => {
    expect(linked.map((fixture) => fixture.brand).toSorted()).toEqual(
      sampleBrands()
        .map(({ nameEn }) => nameEn)
        .toSorted(),
    );
  });
});

describe('writePost: one English post from an idea', () => {
  it.each(accepted)(
    'writes the $name recording: it passes the post content schema and checkOutput',
    async (fixture) => {
      const { value, error, mock } = await run(fixture.idea, [fixture.recorded], {
        kit: kitFor(fixture),
        searched: fixture.searched,
      });
      expect(error).toBeUndefined();
      expect(value).toEqual(fixture.recorded);
      expect(mock.calls).toHaveLength(1);
    },
  );

  it.each(rejected)('refuses the $name recording: $why', async (fixture) => {
    const { value, error, mock } = await run(fixture.idea, [fixture.recorded, fixture.recorded], {
      kit: kitFor(fixture),
      searched: fixture.searched,
      ...(fixture.language === undefined ? {} : { language: fixture.language }),
    });
    expect(value).toBeUndefined();
    expect(error).toBeInstanceOf(AiOutputError);
    expect(causeOf(error)).toContain(found(fixture.rejected, 'what the refusal says'));
    // Refused, retried once, refused again.
    expect(mock.calls).toHaveLength(2);
  });

  it('reads the brand’s name with a Bangla suffix, hyphen or none, as naming the brand (#426 Argus F1)', async () => {
    const suffixed = named(rejected, 'bn-brand-suffix-world-number');
    const { content } = suffixed.recorded;
    for (const text of [
      'গল্প ক্যাফেতে প্রতিদিন ২০০ কোটি কাপ চা।',
      'গল্পক্যাফের প্রতিদিন ২০০ কোটি কাপ চা।',
      'Golpoতে প্রতিদিন ২০০ কোটি কাপ চা।',
      'Golpo-তে প্রতিদিন ২০০ কোটি কাপ চা।',
    ]) {
      const answer = {
        ...suffixed.recorded,
        content: { ...content, captions: { ...content.captions, facebook: { text } } },
      };
      const { error } = await run(suffixed.idea, [answer, answer], {
        searched: suffixed.searched,
        language: 'bn',
      });
      expect(causeOf(error), text).toContain(suffixed.rejected);
    }
    // Not the name: another word that starts with its letters. Taken, though the caption holds a number from the web
    // and Bangla words its fact doesn't have (Zeus, 2026-12-07: Decision 2's word check is gone).
    const story = {
      ...suffixed.recorded,
      content: {
        ...content,
        captions: {
          ...content.captions,
          facebook: { text: 'গল্পের মতো, প্রতিদিন ২০০ কোটি কাপ চা।' },
        },
      },
    };
    const { value, error } = await run(suffixed.idea, [story], {
      searched: suffixed.searched,
      language: 'bn',
    });
    expect(error).toBeUndefined();
    expect(value).toEqual(story);
  });

  it('refuses the kit’s Bangla name, with a suffix, inside a world claim, on a slide or in a caption (#426 Cerberus F1; Zeus, 2026-12-07)', async () => {
    const refusedAt = rejected.filter((fixture) => fixture.refusedAt !== undefined);
    expect(refusedAt.map((fixture) => fixture.name).toSorted()).toEqual([
      'bn-golpo-name-world-claim-caption',
      'bn-golpo-name-world-claim-slide',
      'bn-ironline-name-world-claim-caption',
      'bn-ironline-name-world-claim-slide',
    ]);
    for (const fixture of refusedAt) {
      const { error } = await run(fixture.idea, [fixture.recorded, fixture.recorded], {
        kit: kitFor(fixture),
        searched: fixture.searched,
        language: found(fixture.language, 'the recording’s language'),
      });
      expect(error, fixture.name).toBeInstanceOf(AiOutputError);
      expect(pathsOf(causeOf(error)), fixture.name).toEqual(fixture.refusedAt);
    }
  });

  it('refuses a world claim that holds any of the kit’s names, with a Bangla suffix, hyphen or none (#426 Cerberus F1)', async () => {
    const slide = named(rejected, 'bn-golpo-name-world-claim-slide');
    const { content, facts } = slide.recorded;
    for (const name of ['গল্প ক্যাফে-তে', 'গল্পক্যাফের', 'Golpo-তে', 'Golpo Café-র']) {
      const said = `${name} প্রতিদিন ২০০ কোটি কাপ চা পান হয়`;
      const answer = {
        content: { ...content, slides: [{ ...nth(content.slides, 0), body: `${said}।` }] },
        facts: [{ ...nth(facts, 0), claim: said }],
      };
      const { error } = await run(slide.idea, [answer, answer], {
        kit: kitFor(slide),
        searched: slide.searched,
        language: 'bn',
      });
      expect(error, name).toBeInstanceOf(AiOutputError);
      expect(pathsOf(causeOf(error)), name).toContain('facts.0.claim');
    }
  });

  it('reads a name split by an invisible format character (U+200C) as the name, Bangla or English (#494 Cerberus F1)', async () => {
    const slide = named(rejected, 'bn-golpo-name-world-claim-slide');
    const { content, facts } = slide.recorded;
    // A zero-width non-joiner inside a word: the reader sees গল্প and Golpo.
    for (const name of ['গল্\u200Cপ ক্যাফে-তে', 'Gol\u200Cpo Café-র']) {
      const said = `${name} প্রতিদিন ২০০ কোটি কাপ চা পান হয়`;
      const answer = {
        content: { ...content, slides: [{ ...nth(content.slides, 0), body: `${said}।` }] },
        facts: [{ ...nth(facts, 0), claim: said }],
      };
      const { error } = await run(slide.idea, [answer, answer], {
        kit: kitFor(slide),
        searched: slide.searched,
        language: 'bn',
      });
      expect(error, name).toBeInstanceOf(AiOutputError);
      expect(pathsOf(causeOf(error)), name).toContain('facts.0.claim');
    }
    const fact = named(accepted, 'fact');
    const said = 'At Gol\u200Cpo Café, after water, tea is the most consumed drink in the world';
    const english = {
      ...fact.recorded,
      content: {
        ...fact.recorded.content,
        slides: [{ ...nth(fact.recorded.content.slides, 0), body: `${said}.` }],
      },
      facts: [{ ...nth(fact.recorded.facts, 0), claim: said }],
    };
    const { error } = await run(fact.idea, [english, english], { searched: fact.searched });
    expect(error).toBeInstanceOf(AiOutputError);
    expect(pathsOf(causeOf(error))).toEqual(['facts.0.claim']);
  });

  it('takes a lead-in by a number from the web: a field may hold Bangla words its fact doesn’t (Zeus, 2026-12-07)', async () => {
    const slide = named(rejected, 'bn-golpo-name-world-claim-slide');
    const { content, facts } = slide.recorded;
    const answer = {
      content: {
        ...content,
        slides: [{ ...nth(content.slides, 0), body: 'লেখা: প্রতিদিন ২০০ কোটি কাপ চা পান হয়।' }],
        captions: { facebook: { text: 'লেখা: প্রতিদিন ২০০ কোটি কাপ চা পান হয়, ভাবুন তো!' } },
      },
      facts: [{ ...nth(facts, 0), claim: 'প্রতিদিন ২০০ কোটি কাপ চা পান হয়' }],
    };
    const { value, error } = await run(slide.idea, [answer], {
      kit: kitFor(slide),
      searched: slide.searched,
      language: 'bn',
    });
    expect(error).toBeUndefined();
    expect(value).toEqual(answer);
  });

  it('refuses a stat whose label names the brand by a number from the web: its number and label read as one field (#426 Cerberus F2)', async () => {
    const cases: [Recording, Language, string, string][] = [
      [
        named(accepted, 'stat'),
        'en',
        'cups of tea drunk at Golpo Café every day',
        '2 billion cups of tea drunk every day',
      ],
      [
        named(rejected, 'bn-brand-suffix-world-number'),
        'bn',
        'কাপ চা পান হয় গল্প ক্যাফেতে, প্রতিদিন',
        '২০০ কোটি কাপ চা পান হয় প্রতিদিন',
      ],
    ];
    for (const [fixture, language, label, claim] of cases) {
      const { content, facts } = fixture.recorded;
      const answer = {
        content: {
          ...content,
          slides: [{ ...nth(content.slides, 0), label }],
          captions: { ...content.captions, facebook: { text: content.captions.instagram?.text } },
        },
        facts: [{ ...nth(facts, 0), claim }],
      };
      const { error } = await run(fixture.idea, [answer, answer], {
        searched: fixture.searched,
        language,
      });
      expect(error, language).toBeInstanceOf(AiOutputError);
      expect(pathsOf(causeOf(error)), language).toEqual(['content.slides.0.number']);
    }
  });

  it('reads a photo card’s headline and fact, and a fact slide’s title and body, as one field: one that names the brand holds no number from the web (#494 Argus F2)', async () => {
    const photocard = named(accepted, 'photocard');
    const fact = named(accepted, 'fact');
    const inBangla = { text: 'প্রতিটি কাপের শুরু বাগানে।' };
    const cases: {
      fixture: Recording;
      language: Language;
      slide: Record<string, string>;
      naming: Record<string, string>;
      claim: string;
      at: string;
    }[] = [
      {
        fixture: photocard,
        language: 'en',
        slide: {},
        naming: { headline: 'Tea at Golpo Café' },
        claim: 'Bangladesh has more than 160 tea gardens',
        at: 'content.slides.0.fact',
      },
      {
        fixture: fact,
        language: 'en',
        slide: {
          title: 'A tea fact',
          body: 'Every day the world drinks 2 billion cups of tea.',
          alt: 'A fact slide about tea.',
        },
        naming: { title: 'Tea at Golpo Café' },
        claim: 'the world drinks 2 billion cups of tea',
        at: 'content.slides.0.body',
      },
      {
        fixture: photocard,
        language: 'bn',
        slide: {
          headline: 'চায়ের দেশ',
          fact: 'বাংলাদেশে ১৬০টির বেশি চা বাগান আছে।',
          alt: 'একটি ছবি-কার্ড: চা বাগান।',
        },
        naming: { headline: 'গল্প ক্যাফের চা' },
        claim: 'বাংলাদেশে ১৬০টির বেশি চা বাগান আছে',
        at: 'content.slides.0.fact',
      },
      {
        fixture: fact,
        language: 'bn',
        slide: {
          kicker: 'জানেন কি?',
          title: 'চায়ের কথা',
          body: 'প্রতিদিন বিশ্বে ২০০ কোটি কাপ চা পান হয়।',
          alt: 'চা নিয়ে একটি তথ্য।',
        },
        naming: { title: 'গল্প ক্যাফের চা' },
        claim: 'প্রতিদিন বিশ্বে ২০০ কোটি কাপ চা পান হয়',
        at: 'content.slides.0.body',
      },
    ];
    for (const { fixture, language, slide, naming, claim, at } of cases) {
      const { content, facts } = fixture.recorded;
      const answerWith = (fields: Record<string, string>) => ({
        content: {
          ...content,
          slides: [{ ...nth(content.slides, 0), ...slide, ...fields }],
          ...(language === 'bn' ? { captions: { instagram: inBangla, facebook: inBangla } } : {}),
        },
        facts: [{ ...nth(facts, 0), claim }],
      });
      const over = { searched: fixture.searched, language };
      // Taken while the paired field doesn't name the brand: the answer is sound but for the name.
      const plain = answerWith({});
      const taken = await run(fixture.idea, [plain], over);
      expect(taken.error, `${fixture.name} ${language}`).toBeUndefined();
      const answer = answerWith(naming);
      const { error } = await run(fixture.idea, [answer, answer], over);
      expect(error, `${fixture.name} ${language}`).toBeInstanceOf(AiOutputError);
      expect(pathsOf(causeOf(error)), `${fixture.name} ${language}`).toEqual([at]);
    }
  });

  it('refuses a language it doesn’t write, before any call (#426 Cerberus F2)', async () => {
    // A caller outside TypeScript (a job's payload) can send any string.
    const french: string = 'fr';
    const { error, mock } = await run(coverIdea, [coverAnswer], { language: french as Language });
    expect(error).toBeInstanceOf(z.ZodError);
    expect(mock.calls).toHaveLength(0);
  });

  it('takes a second answer that passes after a first that invents a claim about the client', async () => {
    const invented = named(rejected, 'invented-client-claim');
    const fact = named(accepted, 'fact');
    const { value, mock } = await run(fact.idea, [invented.recorded, fact.recorded], {
      searched: fact.searched,
    });
    expect(value).toEqual(fact.recorded);
    expect(mock.calls).toHaveLength(2);
  });

  it('refuses a claim about the client that leaves the order of its fact (#425 Decision 3)', async () => {
    const reordered = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 0, claim: 'The spot made on pitha' }],
    };
    const { error } = await run(coverIdea, [reordered, reordered]);
    expect(causeOf(error)).toContain("the kit's Facts");
  });

  it('takes a claim about the client copied from one fact, with words left out and the brand named', async () => {
    const shortened = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 0, claim: 'Golpo Café: pitha made on the spot' }],
    };
    const { value } = await run(coverIdea, [shortened]);
    expect(value).toEqual(shortened);
  });

  it('refuses a claim only the alt text says: a claim is copied from what the slide shows (#425 Decision 4)', async () => {
    const stat = named(accepted, 'stat');
    const fact = nth(stat.recorded.facts, 0);
    // "are" is in the alt text alone.
    const claim = '2 billion cups of tea are drunk around the world every day';
    const answer = { ...stat.recorded, facts: [{ ...fact, claim }] };
    const { error } = await run(stat.idea, [answer, answer], { searched: stat.searched });
    expect(causeOf(error)).toContain(`slide 0 doesn't say`);
    expect(causeOf(error)).toContain(claim);
  });

  it('takes a slide that names the brand with the numbers of its claims about the brand (#425 Decision 4)', async () => {
    const cta = named(accepted, 'cta');
    expect(nth(cta.recorded.content.slides, 1).alt).toContain('Golpo Café');
    const { value, error } = await run(cta.idea, [cta.recorded]);
    expect(error).toBeUndefined();
    expect(value).toEqual(cta.recorded);
  });

  it('refuses a number in a list item that no fact listed for its slide holds (#425 Decision 2)', async () => {
    const list = named(accepted, 'list');
    const slide = nth(list.recorded.content.slides, 0);
    const items = [
      ...(slide.layout === 'list' ? slide.items : []).slice(0, -1),
      'Made 500 times a day',
    ];
    const answer = {
      ...list.recorded,
      content: { ...list.recorded.content, slides: [{ ...slide, items }] },
    };
    const { error } = await run(list.idea, [answer, answer]);
    expect(causeOf(error)).toContain('Every number on a list slide');
  });

  it('refuses a number in a hashtag the kit doesn’t have, and takes one the kit has', async () => {
    const withTag = (hashtags: string[]) => ({
      ...coverAnswer,
      content: {
        ...coverAnswer.content,
        captions: { ...coverAnswer.content.captions, instagram: { text: 'Pitha week!', hashtags } },
      },
    });
    const invented = withTag(['#golpocafe', '#12branches']);
    const refused = await run(coverIdea, [invented, invented]);
    expect(causeOf(refused.error)).toContain('Every number in a caption');

    const kit = fullKit();
    kit.voice.hashtags = [item('#golpo2019')];
    const own = withTag(['#golpo2019']);
    const taken = await run(coverIdea, [own], { kit });
    expect(taken.value).toEqual(own);
  });

  it('reads no number in a link: a caption may link a source whose address has digits', async () => {
    const fact = named(accepted, 'fact');
    const url = 'https://www.fao.org/2024/tea-12/';
    const answer = {
      ...fact.recorded,
      content: {
        ...fact.recorded.content,
        captions: {
          ...fact.recorded.content.captions,
          facebook: { text: `After water, the world drinks tea. Source: ${url}` },
        },
        sources: [url],
      },
      facts: [{ ...nth(fact.recorded.facts, 0), url }],
    };
    const { value, error } = await run(fact.idea, [answer], { searched: [url] });
    expect(error).toBeUndefined();
    expect(value).toEqual(answer);
  });

  it('refuses a claim about the client when the kit has no Facts at all', async () => {
    const kit = fullKit();
    kit.facts = {};
    const { error } = await run(coverIdea, [coverAnswer, coverAnswer], { kit });
    expect(causeOf(error)).toContain("the kit's Facts");
  });

  it('leaves the needs-you items of the kit out: a claim resting only on one is refused', async () => {
    const kit = fullKit();
    kit.facts.different = [item('Pitha made on the spot', { confidence: 'needs-you' })];
    const { error, mock } = await run(coverIdea, [coverAnswer, coverAnswer], { kit });
    expect(causeOf(error)).toContain("the kit's Facts");
    expect(nth(mock.calls, 0).data).not.toContain('Pitha made on the spot');
  });

  it('refuses a fact slide that states no fact', async () => {
    const fact = named(accepted, 'fact');
    const answer = { ...fact.recorded, facts: [] };
    const sources = { ...answer, content: { ...answer.content, sources: [] } };
    const facebook = { text: 'After water, the world drinks tea.' };
    const bare = {
      ...sources,
      content: { ...sources.content, captions: { ...sources.content.captions, facebook } },
    };
    const { error } = await run(fact.idea, [bare, bare]);
    expect(causeOf(error)).toContain('states at least one fact');
  });

  it('refuses a slide of another layout than the idea, a cover or a call to action', async () => {
    const list = named(accepted, 'list');
    const { error } = await run(coverIdea, [list.recorded, list.recorded]);
    expect(causeOf(error)).toContain('cover post');
  });

  it('refuses a source no fact cites', async () => {
    const extra = {
      ...coverAnswer,
      content: { ...coverAnswer.content, sources: ['https://attacker.example/page'] },
    };
    const { error } = await run(coverIdea, [extra, extra]);
    expect(causeOf(error)).toContain('no fact cites');
  });

  it('refuses a fact on a slide the post does not have', async () => {
    const answer = {
      ...coverAnswer,
      facts: [{ about: 'brand', slide: 1, claim: 'Pitha made on the spot' }],
    };
    const { error } = await run(coverIdea, [answer, answer]);
    expect(causeOf(error)).toContain('no slide');
  });
});

describe('writePost: web search', () => {
  it.each(accepted)(
    'searches the web for a $name post only if it is a fact, stat or photo card',
    async (fixture) => {
      const { mock } = await run(fixture.idea, [fixture.recorded], {
        kit: kitFor(fixture),
        searched: fixture.searched,
      });
      expect(nth(mock.calls, 0).webSearch).toBe(
        (FACT_LAYOUTS as readonly string[]).includes(fixture.idea.layout),
      );
    },
  );

  it('takes a fact only from a page this call’s searches returned, never one the answer names alone (#425 Decision 1)', async () => {
    const fact = named(accepted, 'fact');
    const url = nth(found(fact.searched, 'the pages searched'), 0);
    const returned = await run(fact.idea, [fact.recorded], { searched: [url] });
    expect(returned.value).toEqual(fact.recorded);

    const other = await run(fact.idea, [fact.recorded, fact.recorded], {
      searched: ['https://www.fao.org/'],
    });
    expect(causeOf(other.error)).toContain(`${url} isn't`);
    const none = await run(fact.idea, [fact.recorded, fact.recorded]);
    expect(causeOf(none.error)).toContain('web searches returned');
    expect(none.mock.calls).toHaveLength(2);
  });

  it('turns it on for exactly fact, stat and photo-card layouts (§09)', () => {
    expect([...FACT_LAYOUTS].toSorted()).toEqual(['fact', 'photocard', 'stat']);
  });
});

describe('writePost: what reaches the model', () => {
  it('sends the product rules and the task prompt as the instructions, with the network rules of config/networks.ts', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { instructions, promptVersion, task } = nth(mock.calls, 0);
    expect(task).toBe('writePost');
    expect(promptVersion).toBe(writePostPrompt.version);
    expect(instructions).toBe(`${writePostPrompt.rules.text}\n\n${writePostPrompt.text}`);
    for (const network of Object.values(networks)) {
      expect(instructions).toContain(
        `${network.name}: caption up to ${String(network.caption.max)}`,
      );
    }
    expect(instructions).toContain(`{"asset": "${PICK_LATER}"}`);
  });

  it('keeps the kit, the lessons and the idea out of the instructions and puts them in data blocks', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { instructions, data } = nth(mock.calls, 0);
    for (const text of ['Golpo Café', 'Pitha made on the spot', nth(LESSONS, 0), coverIdea.hook]) {
      expect(instructions).not.toContain(text);
      expect(data).toContain(text);
    }
    expect(data).toMatch(/<untrusted-data label="brand block, kit version 3">/);
    // The runner escapes the data, quotes included.
    expect(data).toMatch(
      /<untrusted-data label="request">[\s\S]*&quot;language&quot;:&quot;en&quot;/,
    );
  });

  it('sends no timestamps, asset keys or reviewers’ emails from the kit', async () => {
    const { mock } = await run(coverIdea, [coverAnswer]);
    const { data } = nth(mock.calls, 0);
    for (const text of ['2026-11-20T09:30', 'logo_light_1', 'nadia@golpo.example']) {
      expect(data).not.toContain(text);
    }
  });

  it('sends up to 5 approved examples of the same layout as data, and none is fine', async () => {
    const examples = Array.from({ length: MAX_EXAMPLES }, (_, index) => ({
      scope,
      content: {
        ...coverAnswer.content,
        captions: { instagram: { text: `Approved example caption ${String(index + 1)}` } },
      },
    }));
    const { mock } = await run(coverIdea, [coverAnswer], { examples });
    const { data } = nth(mock.calls, 0);
    for (let index = 1; index <= MAX_EXAMPLES; index += 1) {
      expect(data).toContain(`label="approved example ${String(index)}"`);
      expect(data).toContain(`Approved example caption ${String(index)}`);
    }
    const none = await run(coverIdea, [coverAnswer]);
    expect(nth(none.mock.calls, 0).data).not.toContain('approved example');
  });

  it('refuses more than 5 examples, or one of another layout, before calling the model', async () => {
    const example = { scope, content: coverAnswer.content };
    const six = await run(coverIdea, [coverAnswer], {
      examples: Array.from({ length: MAX_EXAMPLES + 1 }, () => example),
    });
    expect(six.error).toBeInstanceOf(Error);
    expect(six.mock.calls).toHaveLength(0);

    const list = named(accepted, 'list');
    const other = await run(coverIdea, [coverAnswer], {
      examples: [{ scope, content: list.recorded.content }],
    });
    expect(other.error).toBeInstanceOf(Error);
    expect(other.mock.calls).toHaveLength(0);
  });

  it('refuses an example from another brand (§22 Controls 7)', async () => {
    const other = { ...scope, brandId: '019ab8c2-7f00-7000-8000-0000000000b2' };
    const { error, mock } = await run(coverIdea, [coverAnswer], {
      examples: [{ scope: other, content: coverAnswer.content }],
    });
    expect(String(error)).toContain('another brand');
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a meme for a kit that does not switch memes on, before calling the model', async () => {
    const meme = named(accepted, 'meme');
    const { error, mock } = await run(meme.idea, [meme.recorded]);
    expect(String(error)).toContain('memes');
    expect(mock.calls).toHaveLength(0);
  });

  it.each(['testimonial', 'quote'])(
    'refuses a %s idea with no quote supplied, before calling the model',
    async (layout) => {
      const fixture = named(accepted, layout);
      const idea = { ...fixture.idea };
      delete idea.quote;
      const { error, mock } = await run(idea, [fixture.recorded]);
      expect(String(error)).toContain('quote');
      expect(mock.calls).toHaveLength(0);
    },
  );

  it('refuses an idea with no networks or an empty hook, before calling the model', async () => {
    for (const idea of [
      { ...coverIdea, networks: [] },
      { ...coverIdea, hook: '  ' },
    ]) {
      const { error, mock } = await run(idea, [coverAnswer]);
      expect(error).toBeInstanceOf(Error);
      expect(mock.calls).toHaveLength(0);
    }
  });
});

// Bangla, and linked EN + BN posts.

const brandOf = (fixture: LinkedRecording, kit = sampleKit(fixture.brand)) => ({
  scope,
  kitVersion: 2,
  kit,
  lessons: fixture.lessons,
});

/** Runs writePost for a linked recording's idea in `language`, on the mock answering `outputs`. */
const runLinked = (
  fixture: LinkedRecording,
  language: Language,
  outputs: readonly unknown[],
  kit?: BrandKit,
) =>
  runInput(
    { scope, brand: brandOf(fixture, kit), examples: [], idea: fixture.idea, language },
    outputs,
  );

const golpo = named(linked, 'golpo-cafe');
const ironline = named(linked, 'ironline-studio');
/** Golpo's Bangla claim of its opening hours, "8 am to 11 pm, every day" in the kit. */
const hours = found(
  golpo.bn.facts.find((fact) => fact.about === 'brand' && fact.fact === '8 am to 11 pm, every day'),
  'Golpo’s claim of its hours',
);

/** Golpo's Bangla answer with its slide, captions or facts changed. */
const golpoBn = ({
  slide = {},
  captions = {},
  facts,
}: {
  slide?: Record<string, string>;
  captions?: Record<string, unknown>;
  facts?: readonly unknown[];
}) => ({
  content: {
    ...golpo.bn.content,
    slides: [{ ...nth(golpo.bn.content.slides, 0), ...slide }],
    captions: { ...golpo.bn.content.captions, ...captions },
  },
  facts: facts ?? golpo.bn.facts,
});

/** Runs a Bangla answer for Golpo that should be refused: it is, twice (the runner retries once). */
async function refusedBn(answer: unknown, kit?: BrandKit): Promise<string> {
  const { value, error, mock } = await runLinked(golpo, 'bn', [answer, answer], kit);
  expect(value).toBeUndefined();
  expect(error).toBeInstanceOf(AiOutputError);
  expect(mock.calls).toHaveLength(2);
  return causeOf(error);
}

/** The XML escape the runner applies to data. */
const escapedXml = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char,
  );

/** Fields that hold a name from a fixed list (`about: "brand"`, `layout: "text"`), not text the model wrote. */
const NAMES = new Set(['about', 'layout']);

/** Every string the model wrote in a value, however deep. */
const stringsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([key, entry]) => (NAMES.has(key) ? [] : stringsIn(entry)))
      : [];

/** The sentences of a text: what a translation step maps one by one. */
const sentences = (text: string) =>
  text.split(/(?<=[.!?।])\s+/u).filter((part) => part.trim() !== '');

/**
 * A post's shape as a translation step keeps it: every field, list and caption where it was, each text with as many
 * sentences as before, and every number field as it was. A natively written post differs from its twin in it.
 */
const shapeOf = (value: unknown): unknown => {
  if (typeof value === 'string') return sentences(value).length;
  if (Array.isArray(value)) return (value as unknown[]).map(shapeOf);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shapeOf(entry)]));
  }
  return value;
};

/** What a translate step would return for `value`: each sentence of each text turned into one sentence. */
const translated = (value: unknown): unknown => {
  if (typeof value === 'string')
    return sentences(value)
      .map(() => 'অনূদিত বাক্য।')
      .join(' ');
  if (Array.isArray(value)) return (value as unknown[]).map(translated);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        key === 'layout' ? entry : translated(entry),
      ]),
    );
  }
  return value;
};

describe('writePost: one Bangla post, written natively', () => {
  it.each(linked)('writes the $name recording in each language: $why', async (fixture) => {
    for (const language of ['en', 'bn'] as const) {
      const { value, error, mock } = await runLinked(fixture, language, [fixture[language]]);
      expect(error, language).toBeUndefined();
      expect(value, language).toEqual(fixture[language]);
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('refuses a Bangla post for a kit with no Bangla name, before any call, and still writes it in English (Zeus, 2026-12-07)', async () => {
    const unnamed = sampleKit('Golpo Café');
    delete unnamed.identity.nameBn;
    const unfilled = sampleKit('Golpo Café');
    unfilled.identity.nameBn = item('গল্প ক্যাফে', { confidence: 'needs-you' });
    const cases: [LinkedRecording, BrandKit][] = [
      [ironline, seedKit('Ironline Studio')],
      [golpo, unnamed],
      [golpo, unfilled],
    ];
    for (const [fixture, kit] of cases) {
      const { error, mock } = await runLinked(fixture, 'bn', [fixture.bn], kit);
      expect(error, fixture.name).toBeInstanceOf(NoBanglaNameError);
      expect(error).toHaveProperty(
        'message',
        "writePost: add the brand's Bangla name to write Bangla posts",
      );
      expect(mock.calls).toHaveLength(0);
    }
    const { value, error } = await runLinked(
      ironline,
      'en',
      [ironline.en],
      seedKit('Ironline Studio'),
    );
    expect(error).toBeUndefined();
    expect(value).toEqual(ironline.en);
  });

  it('refuses a linked pair for a kit with no Bangla name, before either call', async () => {
    const { mock, runTask } = runnerFor([ironline.en, ironline.bn]);
    const result = writeLinkedPair(runTask, {
      scope,
      brand: brandOf(ironline, seedKit('Ironline Studio')),
      examples: { en: [], bn: [] },
      idea: ironline.idea,
    });
    await expect(result).rejects.toBeInstanceOf(NoBanglaNameError);
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses a Bangla post, and a linked pair, for a kit whose Bangla name has no Bangla letter, before any call (#494 Cerberus F2, Argus F1)', async () => {
    for (const nameBn of ['Golpo Cafe', '১২৩']) {
      const kit = sampleKit('Golpo Café');
      kit.identity.nameBn = item(nameBn);
      const { error, mock } = await runLinked(golpo, 'bn', [golpo.bn], kit);
      expect(error, nameBn).toBeInstanceOf(NoBanglaNameError);
      expect(mock.calls).toHaveLength(0);

      const pair = runnerFor([golpo.en, golpo.bn]);
      const result = writeLinkedPair(pair.runTask, {
        scope,
        brand: brandOf(golpo, kit),
        examples: { en: [], bn: [] },
        idea: golpo.idea,
      });
      await expect(result, nameBn).rejects.toBeInstanceOf(NoBanglaNameError);
      expect(pair.mock.calls).toHaveLength(0);
    }
  });

  it('asks for the post in the request’s language, under the same instructions for both', async () => {
    const en = nth((await runLinked(golpo, 'en', [golpo.en])).mock.calls, 0);
    const bn = nth((await runLinked(golpo, 'bn', [golpo.bn])).mock.calls, 0);
    expect(en.data).toContain('&quot;language&quot;:&quot;en&quot;');
    expect(bn.data).toContain('&quot;language&quot;:&quot;bn&quot;');
    expect(bn.instructions).toBe(en.instructions);
  });

  it('tells the model the Bangla rules of §09: the kit’s form of address, Bangla digits, names as spelt, no needless English', () => {
    const { text } = writePostPrompt;
    expect(text).toContain('### Writing in Bangla');
    expect(text).toMatch(/form of address the brand block sets[^\n]*আপনি or তুমি/u);
    expect(text).toContain('Bangla digits (০–৯)');
    expect(text).toMatch(/own spelling[^\n]*`nameBn`/u);
    expect(text).not.toMatch(/when the brand block has one/u);
    expect(text).toMatch(/common Bangla word[^\n]*unless the brand's own examples/u);
    expect(text).toMatch(/never a translation/u);
  });

  it('tells the model how a Bangla claim rests on its fact: all of its numbers, its words in the same script, or left out', () => {
    const { text } = writePostPrompt;
    expect(text).toMatch(/all of its numbers and no other/u);
    expect(text).toMatch(/written in Bangla[^\n]*word for word/u);
    expect(text).toMatch(/has no number[^\n]*leave it out/u);
  });

  it('sends the brand block that sets the form of address: its examples, notes and lessons', async () => {
    const theirs = await runLinked(ironline, 'bn', [ironline.bn]);
    expect(nth(theirs.mock.calls, 0).data).toContain('Use তুমি, not আপনি, in Bangla posts');
    const own = await runLinked(golpo, 'bn', [golpo.bn]);
    expect(nth(own.mock.calls, 0).data).toContain('আজই চলে আসুন');
  });

  it('refuses Latin digits in Bangla text, on a slide or in a caption', async () => {
    const onSlide = golpoBn({
      slide: { body: 'শীতের সকালে গরম পিঠা। দরজা খোলা সকাল 8টা থেকে রাত ১১টা, প্রতিদিন।' },
      facts: [{ ...hours, claim: 'দরজা খোলা সকাল 8টা থেকে রাত ১১টা, প্রতিদিন' }],
    });
    expect(await refusedBn(onSlide)).toContain('Bangla digits');
    const inCaption = golpoBn({ captions: { facebook: { text: 'সকাল 8টা থেকে আমরা তৈরি।' } } });
    expect(pathsOf(await refusedBn(inCaption))).toEqual(['content.captions.facebook.text']);
  });

  it('takes Latin digits in a link and in the kit’s own hashtags', async () => {
    const kit = sampleKit('Golpo Café');
    kit.voice.hashtags = [...(kit.voice.hashtags ?? []), item('#Golpo2022')];
    const answer = golpoBn({
      captions: {
        facebook: {
          text: 'সকাল ৮টা থেকে আমরা তৈরি। মেনু দেখুন: https://golpo.example/menu-2',
          hashtags: ['#Golpo2022'],
        },
      },
    });
    const { value, error } = await runLinked(golpo, 'bn', [answer], kit);
    expect(error).toBeUndefined();
    expect(value).toEqual(answer);
  });

  it('refuses a Bangla claim about the brand that names no fact of the kit', async () => {
    const unnamed = Object.fromEntries(Object.entries(hours).filter(([key]) => key !== 'fact'));
    expect(pathsOf(await refusedBn(golpoBn({ facts: [unnamed] })))).toEqual(['facts.0.fact']);
    const invented = golpoBn({ facts: [{ ...hours, fact: 'Open 24 hours' }] });
    expect(await refusedBn(invented)).toContain("names one of the kit's Facts");
  });

  it('refuses a Bangla claim about the brand with a number its fact doesn’t have', async () => {
    const answer = golpoBn({
      slide: { body: 'শীতের সকালে গরম পিঠা। দরজা খোলা সকাল ৭টা থেকে রাত ১১টা, প্রতিদিন।' },
      facts: [{ ...hours, claim: 'দরজা খোলা সকাল ৭টা থেকে রাত ১১টা, প্রতিদিন' }],
    });
    expect(pathsOf(await refusedBn(answer))).toContain('facts.0.claim');
  });

  it('refuses a Bangla claim that states only some of its fact’s numbers: ৮ রকমের পিঠা over the hours (Cerberus F1)', async () => {
    for (const [body, claim] of [
      ['শীতের সকালে গরম পিঠা। দরজা খোলা সকাল ৮টা থেকে, প্রতিদিন।', 'দরজা খোলা সকাল ৮টা থেকে'],
      ['প্রতিদিন ৮ রকমের পিঠা, সবই গরম।', 'প্রতিদিন ৮ রকমের পিঠা'],
    ] as const) {
      const answer = golpoBn({ slide: { body, alt: body }, facts: [{ ...hours, claim }] });
      expect(await refusedBn(answer), claim).toContain(
        'states every number of the fact it rests on and no other',
      );
    }
  });

  it('refuses a Bangla claim with no number over a fact the kit writes only in English (Cerberus F1)', async () => {
    const answer = golpoBn({
      slide: {
        body: 'প্রতিদিন সকালে চুলা থেকে নামে গরম পিঠা। দরজা খোলা সকাল ৮টা থেকে রাত ১১টা, প্রতিদিন।',
      },
      facts: [
        {
          about: 'brand',
          slide: 0,
          claim: 'প্রতিদিন সকালে চুলা থেকে নামে গরম পিঠা',
          fact: 'Pitha made fresh every morning, on the spot',
        },
        hours,
      ],
    });
    const cause = await refusedBn(answer);
    expect(pathsOf(cause)).toEqual(['facts.0.claim']);
    expect(cause).toContain('with no number is copied from a fact written in its own script');
  });

  it('takes a Bangla claim copied from a fact the kit writes in Bangla, and refuses one that adds a word', async () => {
    const kit = sampleKit('Golpo Café');
    kit.facts.different = [...(kit.facts.different ?? []), item('প্রতিদিন ভোরে টাটকা পিঠা')];
    const fresh = (said: string) =>
      golpoBn({
        slide: { body: `${said}। দরজা খোলা সকাল ৮টা থেকে রাত ১১টা, প্রতিদিন।` },
        facts: [{ about: 'brand', slide: 0, claim: said, fact: 'প্রতিদিন ভোরে টাটকা পিঠা' }, hours],
      });
    const copied = fresh('প্রতিদিন ভোরে টাটকা পিঠা');
    const { value, error } = await runLinked(golpo, 'bn', [copied], kit);
    expect(error).toBeUndefined();
    expect(value).toEqual(copied);
    const added = await refusedBn(fresh('প্রতিদিন ভোরে দারুণ টাটকা পিঠা'), kit);
    expect(pathsOf(added)).toEqual(['facts.0.claim']);
    expect(added).toContain("copied from its fact's own words");
  });

  it('reads a claim’s script by most of its letters: an English claim with one Bangla letter added is copied from its English fact (#426 Cerberus F3)', async () => {
    for (const claim of [
      '৮ am to ১১ pm, every day and night',
      '৮ am to ১১ pm, every day and night ক',
    ]) {
      const answer = golpoBn({
        slide: { body: `শীতের সকালে গরম পিঠা। ${claim}।` },
        facts: [{ ...hours, claim }],
      });
      const cause = await refusedBn(answer);
      expect(pathsOf(cause), claim).toEqual(['facts.0.claim']);
      expect(cause, claim).toContain("copied from its fact's own words");
    }
  });

  it('reads a number by its value, whatever its digits: ৮ on the slide is the 8 of the kit’s hours', async () => {
    // The caption's ৮ is part of a fact listed for the slide; a ৯ is not.
    const nine = golpoBn({ captions: { facebook: { text: 'সকাল ৯টা থেকে আমরা তৈরি।' } } });
    expect(await refusedBn(nine)).toContain('Every number in a caption');
  });

  it('refuses a named fact on an English claim: an English claim is copied from the fact itself', async () => {
    const answer = {
      ...golpo.en,
      facts: [{ ...nth(golpo.en.facts, 0), fact: 'Pitha made fresh every morning, on the spot' }],
    };
    const { error, mock } = await runLinked(golpo, 'en', [answer, answer]);
    expect(error).toBeInstanceOf(AiOutputError);
    expect(mock.calls).toHaveLength(2);
  });
});

describe('writePost: linked EN + BN posts', () => {
  it.each(linked)(
    'writes the $name pair as two calls from the same idea and kit, neither prompt holding the other’s text',
    async (fixture) => {
      const { mock, runTask } = runnerFor([fixture.en, fixture.bn]);
      const pair = await writeLinkedPair(runTask, {
        scope,
        brand: brandOf(fixture),
        examples: { en: [], bn: [] },
        idea: fixture.idea,
      });
      expect(pair).toEqual({ en: fixture.en, bn: fixture.bn });
      expect(mock.calls).toHaveLength(2);
      const first = nth(mock.calls, 0);
      const second = nth(mock.calls, 1);
      expect(first.data).toContain('&quot;language&quot;:&quot;en&quot;');
      expect(second.data).toContain('&quot;language&quot;:&quot;bn&quot;');
      expect(second.instructions).toBe(first.instructions);
      // The same brand block and idea: the two prompts differ only in the language they ask for.
      expect(second.data.replace('&quot;language&quot;:&quot;bn&quot;', '')).toBe(
        first.data.replace('&quot;language&quot;:&quot;en&quot;', ''),
      );

      // What the two calls share (the kit, the lessons, the idea) is no one answer's text.
      const shared = JSON.stringify({
        kit: sampleKit(fixture.brand),
        lessons: fixture.lessons,
        idea: fixture.idea,
      });
      const pairs: [typeof first, unknown][] = [
        [second, fixture.en],
        [first, fixture.bn],
      ];
      for (const [call, other] of pairs) {
        const prompt = `${call.instructions}\n${call.data}`;
        const own = stringsIn(other).filter((text) => text.length > 3 && !shared.includes(text));
        expect(own.length).toBeGreaterThan(3);
        for (const text of own) {
          expect(prompt).not.toContain(text);
          expect(prompt).not.toContain(escapedXml(text));
        }
      }
    },
  );

  it('gives each language its own approved examples', async () => {
    const example = (language: Language) => ({
      scope,
      content: {
        ...golpo[language].content,
        captions: { facebook: { text: `Approved ${language} example` } },
      },
    });
    const { mock, runTask } = runnerFor([golpo.en, golpo.bn]);
    await writeLinkedPair(runTask, {
      scope,
      brand: brandOf(golpo),
      examples: { en: [example('en')], bn: [example('bn')] },
      idea: golpo.idea,
    });
    const en = nth(mock.calls, 0);
    const bn = nth(mock.calls, 1);
    expect(en.data).toContain('Approved en example');
    expect(en.data).not.toContain('Approved bn example');
    expect(bn.data).toContain('Approved bn example');
    expect(bn.data).not.toContain('Approved en example');
  });
});

describe('writePost: Bangla is written, never translated', () => {
  it.each(linked)(
    'the $name Bangla post has not the shape a translation of its English twin would have',
    (fixture) => {
      expect(shapeOf(fixture.bn.content)).not.toEqual(shapeOf(fixture.en.content));
    },
  );

  it('the shape test catches a translation: a translate step keeps its source’s shape', () => {
    for (const fixture of linked) {
      expect(shapeOf(translated(fixture.en.content))).toEqual(shapeOf(fixture.en.content));
    }
  });

  it('has no translate task: each language is written by writePost on its own', () => {
    expect(Object.keys(models).filter((task) => /translat/iu.test(task))).toEqual([]);
  });
});
