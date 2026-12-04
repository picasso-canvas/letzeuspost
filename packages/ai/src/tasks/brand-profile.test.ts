// brandProfile (§09 The tasks, §06 Every way to start a kit, §22 Controls 1): the extracted facts, up to 10 post
// screenshots, the logo and the 8 answers become kit suggestions, each found, guessed or needs-you, with its source.
import { describe, expect, it } from 'vitest';
import { MAX_UPLOAD_BYTES } from '../../../core/src/quotas/uploads.ts';
import { FONT_MANIFEST } from '../../../render/src/fonts/library.ts';
import { AiOutputError } from '../runner.ts';
import {
  ANSWER_KEYS,
  brandProfile,
  brandProfileTask,
  BrandProfileOutputSchema,
  BrandProfileSchema,
  MAX_DATA_CHARS,
  MAX_FACTS,
  MAX_SOURCES,
  QUESTIONS,
  type Answers,
  type BrandProfileInput,
} from './brand-profile.ts';
import type { ExtractedSource } from './extract-source.ts';
import { loadPrompt } from './prompt.ts';
import { runnerWith, scope } from './test-runner.ts';

const menuRead: ExtractedSource = {
  source: { kind: 'file', ref: 'golpo-menu.pdf', readOn: '2026-12-01' },
  facts: [
    {
      kind: 'sells',
      text: 'Milk tea',
      evidence: 'Milk tea ........ ৳30',
      source: 'file',
      ref: 'golpo-menu.pdf',
      price: null,
    },
    {
      kind: 'price',
      text: 'Milk tea ৳30',
      evidence: 'Milk tea ........ ৳30',
      source: 'file',
      ref: 'golpo-menu.pdf',
      price: { what: 'Milk tea', price: '৳30', checkedOn: '2026-12-01' },
    },
  ],
  voice: { toneWords: ['warm'], phrases: ['দুধ চা'], hashtags: [], languages: ['en', 'bn'] },
  dropped: 0,
};

const contactPage: ExtractedSource = {
  source: { kind: 'website', ref: 'https://golpo.example/contact', readOn: '2026-12-02' },
  facts: [
    {
      kind: 'location',
      text: 'House 12, Road 5, Dhanmondi, Dhaka',
      evidence: 'House 12, Road 5, Dhanmondi, Dhaka',
      source: 'website',
      ref: 'https://golpo.example/contact',
      price: null,
    },
  ],
  voice: { toneWords: [], phrases: [], hashtags: [], languages: ['en'] },
  dropped: 0,
};

const answers: Answers = {
  sells: 'Tea, coffee and snacks; milk tea is ৳30',
  customers: 'Students and young professionals in Dhanmondi',
  location: 'Dhaka, Bangladesh',
  languages: 'Bangla and English',
  toneWords: 'warm, playful, local',
  neverWords: 'cheap',
  goals: 'More people coming in the evening',
  colours: 'Brown and cream',
};

const png = (byte: number) => ({ mediaType: 'image/png' as const, bytes: new Uint8Array([byte]) });
const logo = { label: 'golpo-logo.png', image: png(1) };
const screenshot = (n: number) => ({ label: `post-${String(n)}.png`, image: png(n + 1) });

const input = (over: Partial<BrandProfileInput> = {}): BrandProfileInput => ({
  scope,
  extracted: [menuRead, contactPage],
  screenshots: [screenshot(1), screenshot(2)],
  logo,
  answers,
  answeredOn: '2026-12-03',
  ...over,
});

const needsYou = { value: null, confidence: 'needs-you', from: null };

/** A model answer that marks everything needs-you; tests fill in what they check. */
function answer() {
  return {
    voice: {
      toneWords: needsYou,
      audience: needsYou,
      pillars: needsYou,
      wordsToUse: needsYou,
      wordsToAvoid: needsYou,
      callsToAction: needsYou,
      hashtags: needsYou,
      languages: needsYou,
    },
    facts: {
      sells: [] as unknown[],
      prices: [] as unknown[],
      openingHours: null as unknown,
      locations: [] as unknown[],
      contacts: [] as unknown[],
      founded: null as unknown,
      different: [] as unknown[],
    },
    palette: { primary: needsYou, accent: needsYou, background: needsYou, ink: needsYou },
    fonts: {
      en: { heading: needsYou as unknown, body: needsYou as unknown },
      bn: { heading: needsYou as unknown, body: needsYou as unknown },
    },
  };
}

const run = async (output: unknown, over: Partial<BrandProfileInput> = {}) => {
  const { runTask, mock } = runnerWith('brandProfile', 1, [output]);
  const result = await brandProfile(runTask, input(over));
  return { result, mock };
};

const families = (language: 'en' | 'bn') =>
  FONT_MANIFEST.fonts.filter((font) => font.languages.includes(language)).map((f) => f.family);

describe('brandProfileTask', () => {
  it('is prompt version 1 of packages/ai/prompts/brandProfile.md, listing the manifest’s fonts', () => {
    const prompt = loadPrompt('brandProfile', {
      'fonts.en': families('en').join(', '),
      'fonts.bn': families('bn').join(', '),
    });
    expect(brandProfileTask).toMatchObject({
      name: 'brandProfile',
      promptVersion: 1,
      instructions: prompt.text,
    });
    expect(prompt.version).toBe(1);
    expect(brandProfileTask.instructions).toContain(`- English: ${families('en').join(', ')}\n`);
    expect(brandProfileTask.instructions).toContain(`- Bangla: ${families('bn').join(', ')}\n`);
  });

  it('asks the 8 questions of §06', () => {
    expect(ANSWER_KEYS).toHaveLength(8);
    expect(Object.keys(QUESTIONS)).toEqual([...ANSWER_KEYS]);
  });
});

describe('fonts: only names from the render font manifest', () => {
  const withFont = (language: 'en' | 'bn', family: string) => {
    const output = answer();
    output.fonts[language].heading = { value: family, confidence: 'guessed', from: 'image:1' };
    return output;
  };

  it('takes every manifest font for each language it is set for', () => {
    for (const font of FONT_MANIFEST.fonts) {
      for (const language of font.languages) {
        expect(BrandProfileOutputSchema.safeParse(withFont(language, font.family)).success).toBe(
          true,
        );
      }
    }
  });

  it.each([
    ['a font the manifest does not have', 'en', 'Roboto'],
    ['a manifest name written differently', 'en', 'nunito'],
    ['an English-only font for Bangla', 'bn', 'Nunito'],
    ['a Bangla font for English', 'en', 'Hind Siliguri'],
  ] as const)('refuses %s', (_, language, family) => {
    expect(BrandProfileOutputSchema.safeParse(withFont(language, family)).success).toBe(false);
  });

  it('fails the task when the model names a font outside the manifest twice', async () => {
    const bad = withFont('en', 'Roboto');
    const { runTask } = runnerWith('brandProfile', 1, [bad, bad]);
    await expect(brandProfile(runTask, input())).rejects.toThrow(AiOutputError);
  });

  it('suggests a manifest font with its source', async () => {
    const { result } = await run(withFont('bn', 'Baloo Da 2'));
    expect(result.fonts.bn.heading).toEqual({
      value: 'Baloo Da 2',
      confidence: 'guessed',
      source: 'file',
      ref: 'golpo-logo.png',
    });
  });
});

describe('brandProfile(runTask, input): what reaches the model', () => {
  it('sends each given answer, each extracted source and each image only as labelled data', async () => {
    const { mock } = await run(answer());
    const call = mock.calls[0];
    expect(call?.instructions).toBe(brandProfileTask.instructions);
    for (const key of ANSWER_KEYS) {
      expect(call?.data).toContain(`<untrusted-data label="answer:${key} (${QUESTIONS[key]})">`);
      expect(call?.instructions).not.toContain(answers[key] ?? '');
    }
    expect(call?.data).toContain('label="read from file golpo-menu.pdf"');
    expect(call?.data).toContain('label="read from website page https://golpo.example/contact"');
    expect(call?.data).toContain('<untrusted-image number="1" label="logo golpo-logo.png" />');
    expect(call?.data).toContain(
      '<untrusted-image number="3" label="post screenshot post-2.png" />',
    );
    expect(call?.images).toEqual([logo.image, screenshot(1).image, screenshot(2).image]);
  });

  it('numbers the extracted facts F1, F2, … across all sources', async () => {
    const { mock } = await run(answer());
    const data = mock.calls[0]?.data ?? '';
    expect(data).toMatch(/&quot;id&quot;: &quot;F1&quot;[\s\S]*Milk tea/);
    expect(data).toMatch(/&quot;id&quot;: &quot;F3&quot;[\s\S]*Dhanmondi/);
    expect(data).not.toContain('&quot;id&quot;: &quot;F4&quot;');
  });

  it('leaves out an answer that was not given, or given blank', async () => {
    const { mock } = await run(answer(), {
      answers: { ...answers, location: null, colours: '  ' },
    });
    expect(mock.calls[0]?.data).not.toContain('answer:location');
    expect(mock.calls[0]?.data).not.toContain('answer:colours');
    expect(mock.calls[0]?.data).toContain('answer:sells');
  });

  it('takes up to 10 post screenshots and no logo', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => screenshot(i + 1));
    const { mock } = await run(answer(), { screenshots: ten, logo: null });
    expect(mock.calls[0]?.images).toHaveLength(10);
  });

  it('refuses 11 post screenshots, before any call', async () => {
    const { runTask, mock } = runnerWith('brandProfile', 1, [answer()]);
    const eleven = Array.from({ length: 11 }, (_, i) => screenshot(i + 1));
    await expect(brandProfile(runTask, input({ screenshots: eleven }))).rejects.toThrow(/10/);
    expect(mock.calls).toHaveLength(0);
  });

  const big = { mediaType: 'image/png' as const, bytes: new Uint8Array(MAX_UPLOAD_BYTES + 1) };
  const manySources = (count: number, facts: number) =>
    Array.from({ length: count }, () => ({
      ...menuRead,
      facts: Array.from({ length: facts }, () => menuRead.facts[0]),
    })) as ExtractedSource[];
  const phrases = Array.from({ length: 20 }, () => 'চ'.repeat(500));
  const wordy = { ...menuRead, voice: { ...menuRead.voice, phrases } };

  it.each([
    ['a logo over MAX_UPLOAD_BYTES', { logo: { label: 'logo.png', image: big } }, /bytes/],
    [
      'a screenshot over MAX_UPLOAD_BYTES',
      { screenshots: [{ label: 'post.png', image: big }] },
      /bytes/,
    ],
    [
      'more than MAX_SOURCES extracted sources',
      { extracted: manySources(MAX_SOURCES + 1, 0) },
      new RegExp(`<=${String(MAX_SOURCES)} items`),
    ],
    [
      'more than MAX_FACTS extracted facts in all',
      { extracted: manySources(MAX_FACTS / 50 + 1, 50) },
      /extracted facts/,
    ],
    [
      'more than MAX_DATA_CHARS of data in all',
      { extracted: Array.from({ length: Math.ceil(MAX_DATA_CHARS / 10_000) + 1 }, () => wordy) },
      /characters of data/,
    ],
  ])('refuses %s, before any call', async (_, over: Partial<BrandProfileInput>, reason) => {
    const { runTask, mock } = runnerWith('brandProfile', 1, [answer()]);
    await expect(brandProfile(runTask, input(over))).rejects.toThrow(reason);
    expect(mock.calls).toHaveLength(0);
  });

  it.each([
    ['MAX_SOURCES sources', manySources(MAX_SOURCES, 1)],
    ['MAX_FACTS facts in all', manySources(MAX_FACTS / 50, 50)],
  ])('takes %s', async (_, extracted) => {
    const { mock } = await run(answer(), { extracted });
    expect(mock.calls).toHaveLength(1);
  });

  it.each([
    ['a fact with no source', { ...menuRead, facts: [{ ...menuRead.facts[0], ref: '' }] }],
    [
      'a price with no checked-on date',
      {
        ...menuRead,
        facts: [{ ...menuRead.facts[1], price: { what: 'Milk tea', price: '৳30' } }],
      },
    ],
  ])('refuses extracted facts with %s, before any call', async (_, bad) => {
    const { runTask, mock } = runnerWith('brandProfile', 1, [answer()]);
    await expect(
      brandProfile(runTask, input({ extracted: [bad as ExtractedSource] })),
    ).rejects.toThrow();
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses an answered-on day that is not a date', async () => {
    const { runTask } = runnerWith('brandProfile', 1, [answer()]);
    await expect(brandProfile(runTask, input({ answeredOn: 'today' }))).rejects.toThrow();
  });
});

describe('brandProfile(runTask, input): suggestions, each found, guessed or needs-you', () => {
  it('returns voice, pillars, palette and fonts with the source each came from', async () => {
    const output = answer();
    output.voice.toneWords = {
      value: ['warm', 'playful', 'local'],
      confidence: 'found',
      from: 'answer:toneWords',
    } as never;
    output.voice.pillars = {
      value: ['Evening adda', 'Milk tea', 'Dhanmondi life'],
      confidence: 'guessed',
      from: 'answer:goals',
    } as never;
    output.palette.primary = { value: '#6B3E26', confidence: 'found', from: 'image:1' } as never;
    const { result } = await run(output);
    expect(result.voice.toneWords).toEqual({
      value: ['warm', 'playful', 'local'],
      confidence: 'found',
      source: 'answer',
      ref: QUESTIONS.toneWords,
    });
    expect(result.voice.pillars).toMatchObject({ confidence: 'guessed', source: 'answer' });
    expect(result.palette.primary).toEqual({
      value: '#6B3E26',
      confidence: 'found',
      source: 'file',
      ref: 'golpo-logo.png',
    });
    expect(result.needsYou).not.toContain('voice.toneWords');
    expect(result.needsYou).toContain('voice.audience');
  });

  it('returns facts with their source: a file, a website page or an answer', async () => {
    const output = answer();
    output.facts.sells = [
      { value: 'Milk tea', from: 'F1' },
      { value: 'Coffee', from: 'answer:sells' },
    ];
    output.facts.locations = [{ value: 'House 12, Road 5, Dhanmondi, Dhaka', from: 'F3' }];
    const { result } = await run(output);
    expect(result.facts.sells).toEqual([
      {
        value: 'Milk tea',
        confidence: 'found',
        source: 'file',
        ref: 'golpo-menu.pdf',
        evidence: 'Milk tea ........ ৳30',
      },
      {
        value: 'Coffee',
        confidence: 'found',
        source: 'answer',
        ref: QUESTIONS.sells,
        evidence: answers.sells,
      },
    ]);
    expect(result.facts.locations[0]).toMatchObject({
      source: 'website',
      ref: 'https://golpo.example/contact',
    });
  });

  it('dates a price from a file with the day it was read, and one from the answers with that day', async () => {
    const output = answer();
    output.facts.prices = [
      { what: 'Milk tea', price: '৳30', from: 'F2' },
      { what: 'Milk tea', price: '৳30', from: 'answer:sells' },
    ];
    const { result } = await run(output);
    expect(result.facts.prices.map((p) => p.value.checkedOn)).toEqual(['2026-12-01', '2026-12-03']);
  });

  it('drops a price whose amount is not the cited fact’s, or not in the cited answer', async () => {
    const output = answer();
    output.facts.prices = [
      { what: 'Milk tea', price: '৳45', from: 'F2' },
      { what: 'Milk tea', price: '৳30', from: 'F1' },
      { what: 'Milk tea', price: '৳45', from: 'answer:sells' },
      { what: 'Milk tea', price: '৳3', from: 'answer:sells' },
      { what: 'Milk tea', price: '৳30', from: 'F2' },
    ];
    const { result } = await run(output);
    expect(result.facts.prices).toEqual([
      {
        value: { what: 'Milk tea', price: '৳30', checkedOn: '2026-12-01' },
        confidence: 'found',
        source: 'file',
        ref: 'golpo-menu.pdf',
        evidence: 'Milk tea ........ ৳30',
      },
    ]);
    expect(result.dropped).toBe(4);
  });

  it('drops a price whose `what` is not in the cited fact or answer', async () => {
    const output = answer();
    output.facts.prices = [
      { what: 'All drinks', price: '৳30', from: 'F2' },
      { what: 'All drinks', price: '৳30', from: 'answer:sells' },
    ];
    const { result } = await run(output);
    expect(result.facts.prices).toEqual([]);
    expect(result.dropped).toBe(2);
  });

  it('drops a fact whose value says more than the fact or answer it cites', async () => {
    const output = answer();
    output.facts.sells = [
      { value: 'Everything is free today', from: 'F1' },
      { value: 'Free delivery', from: 'answer:sells' },
      { value: 'Milk tea', from: 'F1' },
    ];
    output.facts.locations = [{ value: 'Gulshan, Dhaka', from: 'F3' }];
    const { result } = await run(output);
    expect(result.facts.sells.map((f) => f.value)).toEqual(['Milk tea']);
    expect(result.facts.locations).toEqual([]);
    expect(result.dropped).toBe(3);
    expect(JSON.stringify(result)).not.toMatch(/free|Gulshan/i);
  });

  it('drops a fact cited to a screenshot: facts come from documents, pages and answers', async () => {
    const output = answer();
    output.facts.sells = [{ value: 'Milk tea', from: 'image:2' }];
    const { result } = await run(output);
    expect(result.facts.sells).toEqual([]);
    expect(result.dropped).toBe(1);
  });

  it('drops a price read from a screenshot: it has no checked-on date', async () => {
    const output = answer();
    output.facts.prices = [{ what: 'Milk tea', price: '৳30', from: 'image:2' }];
    const { result } = await run(output);
    expect(result.facts.prices).toEqual([]);
    expect(result.dropped).toBe(1);
    expect(result.needsYou).toContain('facts.prices');
  });

  it('turns an item citing an answer that was not given into needs-you: nothing invented', async () => {
    const output = answer();
    output.palette.primary = {
      value: '#6B3E26',
      confidence: 'found',
      from: 'answer:colours',
    } as never;
    output.facts.locations = [{ value: 'Dhaka', from: 'answer:location' }];
    const { result } = await run(output, {
      answers: { ...answers, location: null, colours: null },
    });
    expect(result.palette.primary).toEqual({
      value: null,
      confidence: 'needs-you',
      source: null,
      ref: null,
    });
    expect(result.facts.locations).toEqual([]);
    expect(result.dropped).toBe(1);
    expect(result.needsYou).toEqual(expect.arrayContaining(['palette.primary', 'facts.locations']));
    expect(JSON.stringify(result)).not.toContain('Dhaka');
  });

  it.each([
    ['cites nothing', { value: 'Students', confidence: 'found', from: null }],
    [
      'cites an image that is not there',
      { value: 'Students', confidence: 'guessed', from: 'image:9' },
    ],
    ['cites a fact that is not there', { value: 'Students', confidence: 'found', from: 'F9' }],
    ['has no value', { value: null, confidence: 'guessed', from: 'answer:customers' }],
    ['is needs-you but has a value', { value: 'Students', confidence: 'needs-you', from: null }],
  ])('turns an item that %s into needs-you, with no value', async (_, item) => {
    const output = answer();
    output.voice.audience = item as never;
    const { result } = await run(output);
    expect(result.voice.audience).toEqual({
      value: null,
      confidence: 'needs-you',
      source: null,
      ref: null,
    });
    expect(result.needsYou).toContain('voice.audience');
  });

  it('drops a fact citing nothing it was given, and counts it', async () => {
    const output = answer();
    output.facts.founded = { value: 'Since 2019', from: 'F7' };
    output.facts.contacts = [{ value: '01700-000000', from: 'image:9' }];
    const { result } = await run(output);
    expect(result.facts.founded).toBeNull();
    expect(result.facts.contacts).toEqual([]);
    expect(result.dropped).toBe(2);
  });

  it('lists every field the agency needs to fill when nothing was found', async () => {
    const { result } = await run(answer());
    expect(result.needsYou).toEqual([
      'voice.toneWords',
      'voice.audience',
      'voice.pillars',
      'voice.wordsToUse',
      'voice.wordsToAvoid',
      'voice.callsToAction',
      'voice.hashtags',
      'voice.languages',
      'facts.sells',
      'facts.prices',
      'facts.openingHours',
      'facts.locations',
      'facts.contacts',
      'facts.founded',
      'facts.different',
      'palette.primary',
      'palette.accent',
      'palette.background',
      'palette.ink',
      'fonts.en.heading',
      'fonts.en.body',
      'fonts.bn.heading',
      'fonts.bn.body',
    ]);
  });
});

describe('BrandProfileOutputSchema: a strict schema', () => {
  it.each([
    ['a key it does not know', { ...answer(), logoUrl: 'https://x.example/logo.png' }],
    [
      'a fact with no source',
      { ...answer(), facts: { ...answer().facts, sells: [{ value: 'Tea' }] } },
    ],
    [
      'a colour that is not six-digit hex',
      {
        ...answer(),
        palette: {
          ...answer().palette,
          ink: { value: 'brown', confidence: 'found', from: 'image:1' },
        },
      },
    ],
    [
      'more than 3 tone words',
      {
        ...answer(),
        voice: {
          ...answer().voice,
          toneWords: { value: ['a', 'b', 'c', 'd'], confidence: 'guessed', from: 'image:1' },
        },
      },
    ],
    [
      'a citation it does not know',
      {
        ...answer(),
        voice: {
          ...answer().voice,
          audience: { value: 'x', confidence: 'found', from: 'the website' },
        },
      },
    ],
  ])('refuses %s', (_, value) => {
    expect(BrandProfileOutputSchema.safeParse(value).success).toBe(false);
  });
});

describe('BrandProfileSchema: facts need a source, prices a checked-on date', () => {
  const profileWith = async (output: unknown) => (await run(output)).result;

  it('refuses a fact with no source, and a price with no checked-on date', async () => {
    const output = answer();
    output.facts.sells = [{ value: 'Milk tea', from: 'F1' }];
    output.facts.prices = [{ what: 'Milk tea', price: '৳30', from: 'F2' }];
    const profile = await profileWith(output);
    expect(BrandProfileSchema.safeParse(profile).success).toBe(true);

    const noSource = structuredClone(profile);
    Object.assign(noSource.facts.sells[0] ?? {}, { source: null, ref: null });
    expect(BrandProfileSchema.safeParse(noSource).success).toBe(false);

    const noDate = structuredClone(profile);
    Object.assign(noDate.facts.prices[0]?.value ?? {}, { checkedOn: undefined });
    expect(BrandProfileSchema.safeParse(noDate).success).toBe(false);

    const guessedFact = structuredClone(profile);
    Object.assign(guessedFact.facts.sells[0] ?? {}, { confidence: 'guessed' });
    expect(BrandProfileSchema.safeParse(guessedFact).success).toBe(false);
  });
});
