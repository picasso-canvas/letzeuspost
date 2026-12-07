// writePost in Bangla, and linked EN + BN posts (#426, §09 Native Bangla, How a batch runs step 3; §07 one language
// per post). They run on the mock provider with the recordings in linked/: for each of the 3 sample brands (the seed's
// kits, §17 Test data, each with a Bangla name: sample-kits.mjs), one idea written in English and in Bangla. A Bangla
// post needs the brand's Bangla name (Zeus decided 2026-12-07). A Bangla post is written natively, never
// translated: there is no translate task, neither call of a pair sees the other's answer, and no Bangla recording has
// the shape a translation of its English twin would have.
//
// This file sits with the fixtures, not beside write-post.ts, because the task's Areas are the task file, its prompt
// and this folder.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { models } from '../../../../config/models.ts';
import { sampleBrands } from '../../../db/src/seed/sample-brands.ts';
import { mockProvider } from '../../src/mock-provider.ts';
import { AiOutputError, createRunner } from '../../src/runner.ts';
import { scope } from '../../src/tasks/test-runner.ts';
import {
  NoBanglaNameError,
  writeLinkedPair,
  writePost,
  writePostPrompt,
} from '../../src/tasks/write-post.ts';
import { sampleKit as kitOf, seedKit } from './sample-kits.mjs';

const LINKED = new URL('linked/', import.meta.url);
const linked = readdirSync(LINKED)
  .filter((file) => file.endsWith('.json'))
  .toSorted()
  .map((file) => JSON.parse(readFileSync(new URL(file, LINKED), 'utf8')));

const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };

/** A runner on the mock, which answers each writePost call with the next of `outputs`. */
function runnerFor(outputs) {
  const mock = mockProvider([
    {
      task: 'writePost',
      promptVersion: writePostPrompt.version,
      responses: outputs.map((output) => ({ output, usage })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { mock, runTask };
}

const brandOf = (fixture, kit = kitOf(fixture.brand)) => ({
  scope,
  kitVersion: 2,
  kit,
  lessons: fixture.lessons,
});

/** Runs writePost for `fixture`'s idea in `language`, on the mock answering `outputs`. */
async function run(fixture, language, outputs, over = {}) {
  const { mock, runTask } = runnerFor(outputs);
  const input = {
    scope,
    brand: brandOf(fixture, over.kit),
    examples: [],
    idea: fixture.idea,
    language,
  };
  const result = await writePost(runTask, input).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  return { ...result, mock };
}

const golpo = linked.find((fixture) => fixture.name === 'golpo-cafe');
/** Golpo's Bangla claim of its opening hours, "8 am to 11 pm, every day" in the kit. */
const hours = golpo.bn.facts.find((fact) => fact.fact === '8 am to 11 pm, every day');

/** Golpo's Bangla answer with its slide, captions or facts changed. */
const golpoBn = ({ slide = {}, captions = {}, facts }) => ({
  content: {
    ...golpo.bn.content,
    slides: [{ ...golpo.bn.content.slides[0], ...slide }],
    captions: { ...golpo.bn.content.captions, ...captions },
  },
  facts: facts ?? golpo.bn.facts,
});

/** Runs a Bangla answer for Golpo that should be refused: it is, twice (the runner retries once). */
async function refusedBn(answer, kit) {
  const { value, error, mock } = await run(golpo, 'bn', [answer, answer], { kit });
  expect(value).toBeUndefined();
  expect(error).toBeInstanceOf(AiOutputError);
  expect(mock.calls).toHaveLength(2);
  return String(error.cause);
}

/** The paths of the issues in a refused answer's cause (a JSON list of zod issues), as `a.0.b`. */
const pathsOf = (cause) => JSON.parse(cause).map((issue) => issue.path.join('.'));

/** The XML escape the runner applies to data. */
const escapedXml = (text) =>
  text.replace(
    /[&<>"]/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char],
  );

/** Fields that hold a name from a fixed list (`about: "brand"`, `layout: "text"`), not text the model wrote. */
const NAMES = new Set(['about', 'layout']);

/** Every string the model wrote in a value, however deep. */
const stringsIn = (value) =>
  typeof value === 'string'
    ? [value]
    : typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([key, entry]) => (NAMES.has(key) ? [] : stringsIn(entry)))
      : [];

/** The sentences of a text: what a translation step maps one by one. */
const sentences = (text) => text.split(/(?<=[.!?।])\s+/u).filter((part) => part.trim() !== '');

/**
 * A post's shape as a translation step keeps it: every field, list and caption where it was, each text with as many
 * sentences as before, and every number field as it was. A natively written post differs from its twin in it.
 */
const shapeOf = (value) => {
  if (typeof value === 'string') return sentences(value).length;
  if (Array.isArray(value)) return value.map(shapeOf);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shapeOf(entry)]));
  }
  return value;
};

/** What a translate step would return for `value`: each sentence of each text turned into one sentence. */
const translated = (value) => {
  if (typeof value === 'string')
    return sentences(value)
      .map(() => 'অনূদিত বাক্য।')
      .join(' ');
  if (Array.isArray(value)) return value.map(translated);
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

describe('writePost: the linked recordings', () => {
  it('has an English and a Bangla recording for each of the 3 sample brands', () => {
    expect(linked.map((fixture) => fixture.brand).toSorted()).toEqual(
      sampleBrands()
        .map(({ nameEn }) => nameEn)
        .toSorted(),
    );
    for (const fixture of linked) {
      expect(fixture.promptVersion, fixture.name).toBe(writePostPrompt.version);
    }
  });
});

describe('writePost: one Bangla post, written natively', () => {
  it.each(linked)('writes the $name recording in each language: $why', async (fixture) => {
    for (const language of ['en', 'bn']) {
      const { value, error, mock } = await run(fixture, language, [fixture[language]]);
      expect(error, language).toBeUndefined();
      expect(value, language).toEqual(fixture[language]);
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('refuses a Bangla post for a kit with no Bangla name, before any call, and still writes it in English (Zeus, 2026-12-07)', async () => {
    const ironline = linked.find((fixture) => fixture.name === 'ironline-studio');
    const unnamed = kitOf('Golpo Café');
    delete unnamed.identity.nameBn;
    const unfilled = kitOf('Golpo Café');
    unfilled.identity.nameBn = { ...unfilled.identity.nameBn, confidence: 'needs-you' };
    for (const [fixture, kit] of [
      [ironline, seedKit('Ironline Studio')],
      [golpo, unnamed],
      [golpo, unfilled],
    ]) {
      const { error, mock } = await run(fixture, 'bn', [fixture.bn], { kit });
      expect(error, fixture.name).toBeInstanceOf(NoBanglaNameError);
      expect(error.message).toBe("writePost: add the brand's Bangla name to write Bangla posts");
      expect(mock.calls).toHaveLength(0);
    }
    const { value, error } = await run(ironline, 'en', [ironline.en], {
      kit: seedKit('Ironline Studio'),
    });
    expect(error).toBeUndefined();
    expect(value).toEqual(ironline.en);
  });

  it('refuses a linked pair for a kit with no Bangla name, before either call', async () => {
    const ironline = linked.find((fixture) => fixture.name === 'ironline-studio');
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

  it('asks for the post in the request’s language, under the same instructions for both', async () => {
    const en = await run(golpo, 'en', [golpo.en]);
    const bn = await run(golpo, 'bn', [golpo.bn]);
    expect(en.mock.calls[0].data).toContain('&quot;language&quot;:&quot;en&quot;');
    expect(bn.mock.calls[0].data).toContain('&quot;language&quot;:&quot;bn&quot;');
    expect(bn.mock.calls[0].instructions).toBe(en.mock.calls[0].instructions);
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
    const ironline = linked.find((fixture) => fixture.name === 'ironline-studio');
    const { mock } = await run(ironline, 'bn', [ironline.bn]);
    expect(mock.calls[0].data).toContain('Use তুমি, not আপনি, in Bangla posts');
    const own = await run(golpo, 'bn', [golpo.bn]);
    expect(own.mock.calls[0].data).toContain('আজই চলে আসুন');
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
    const kit = kitOf('Golpo Café');
    kit.voice.hashtags.push({ ...kit.voice.hashtags[0], value: '#Golpo2022' });
    const answer = golpoBn({
      captions: {
        facebook: {
          text: 'সকাল ৮টা থেকে আমরা তৈরি। মেনু দেখুন: https://golpo.example/menu-2',
          hashtags: ['#Golpo2022'],
        },
      },
    });
    const { value, error } = await run(golpo, 'bn', [answer], { kit });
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
    ]) {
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
    const kit = kitOf('Golpo Café');
    kit.facts.different.push({ ...kit.facts.different[0], value: 'প্রতিদিন ভোরে টাটকা পিঠা' });
    const fresh = (said) =>
      golpoBn({
        slide: { body: `${said}। দরজা খোলা সকাল ৮টা থেকে রাত ১১টা, প্রতিদিন।` },
        facts: [{ about: 'brand', slide: 0, claim: said, fact: 'প্রতিদিন ভোরে টাটকা পিঠা' }, hours],
      });
    const copied = fresh('প্রতিদিন ভোরে টাটকা পিঠা');
    const { value, error } = await run(golpo, 'bn', [copied], { kit });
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
      facts: [{ ...golpo.en.facts[0], fact: 'Pitha made fresh every morning, on the spot' }],
    };
    const { error, mock } = await run(golpo, 'en', [answer, answer]);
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
      const [first, second] = mock.calls;
      expect(first.data).toContain('&quot;language&quot;:&quot;en&quot;');
      expect(second.data).toContain('&quot;language&quot;:&quot;bn&quot;');
      expect(second.instructions).toBe(first.instructions);
      // The same brand block and idea: the two prompts differ only in the language they ask for.
      expect(second.data.replace('&quot;language&quot;:&quot;bn&quot;', '')).toBe(
        first.data.replace('&quot;language&quot;:&quot;en&quot;', ''),
      );

      // What the two calls share (the kit, the lessons, the idea) is no one answer's text.
      const shared = JSON.stringify({
        kit: kitOf(fixture.brand),
        lessons: fixture.lessons,
        idea: fixture.idea,
      });
      for (const [call, other] of [
        [second, fixture.en],
        [first, fixture.bn],
      ]) {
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
    const example = (language) => ({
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
    const [en, bn] = mock.calls;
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
