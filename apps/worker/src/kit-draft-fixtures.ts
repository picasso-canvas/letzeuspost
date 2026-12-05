// Recorded answers for the kit draft job's tests (#407, §09 Development and tests): a café's menu, its 8 answers, and
// what `extractSource` and `brandProfile` answer for them, written to their output schemas (Zeus's decision 5), so the
// mock provider replays them. The job test and tests/journeys/brand-ai.int.test.ts share them. Only tests import this
// file. It imports packages/ai by path, not as `@lzp/ai`, so the root's typecheck (which has no workspace packages)
// reads it too.
//
// What brandProfile cites: `F1`–`F3` are the menu's three facts, in the order extractSource gave them; `image:1` is
// the logo when there is one (the job sends it first), `image:2` the first post screenshot; `answer:<key>` an answer.
// A citation of something the job didn't send becomes needs-you (packages/ai checks it), so one recording serves a
// brand with or without a logo, a menu or answers.
import type { AiFixture } from '../../../packages/ai/src/mock-provider.ts';
import {
  brandProfileTask,
  type Answers,
  type BrandProfileOutput,
} from '../../../packages/ai/src/tasks/brand-profile.ts';
import {
  extractSourceTask,
  type ExtractSourceOutput,
} from '../../../packages/ai/src/tasks/extract-source.ts';

/** A menu's text, as the asset job read it from a PDF. */
export const MENU_TEXT =
  'Golpo Cafe menu. Milk tea ৳30. Singara ৳10. Open every day from 8am to 10pm.';

/** The agency's answers to §06's 8 questions; two left out. */
export const ANSWERS: Answers = {
  sells: 'Milk tea and snacks',
  customers: 'Students near Dhanmondi',
  location: 'Dhanmondi, Dhaka',
  languages: 'English and Bangla',
  toneWords: 'warm, friendly, playful',
  neverWords: null,
  goals: 'More visits on weekdays',
  colours: null,
};

/** What extractSource answers for the menu: three facts, each with the menu's own words. */
export const menuRead: ExtractSourceOutput = {
  facts: [
    { kind: 'sells', text: 'Milk tea', evidence: 'Milk tea ৳30', price: null },
    {
      kind: 'price',
      text: 'Milk tea ৳30',
      evidence: 'Milk tea ৳30',
      price: { what: 'Milk tea', price: '৳30' },
    },
    {
      kind: 'openingHours',
      text: 'Open every day from 8am to 10pm',
      evidence: 'Open every day from 8am to 10pm',
      price: null,
    },
  ],
  voice: { toneWords: ['friendly'], phrases: [], hashtags: ['#golpocafe'], languages: ['en'] },
};

const NEEDS_YOU = { value: null, confidence: 'needs-you', from: null } as const;

/** The fonts brandProfile picks when it finds them: the Clean pair. */
export const FOUND_FONTS: BrandProfileOutput['fonts'] = {
  en: {
    heading: { value: 'Nunito', confidence: 'guessed', from: 'image:1' },
    body: { value: 'Nunito', confidence: 'guessed', from: 'image:1' },
  },
  bn: {
    heading: { value: 'Hind Siliguri', confidence: 'guessed', from: 'image:1' },
    body: { value: 'Hind Siliguri', confidence: 'guessed', from: 'image:1' },
  },
};

/** What brandProfile answers: voice from the answers and a screenshot, facts from the menu, colours from the logo, no fonts. */
export function profileAnswer(change: Partial<BrandProfileOutput> = {}): BrandProfileOutput {
  return {
    voice: {
      toneWords: {
        value: ['warm', 'friendly', 'playful'],
        confidence: 'found',
        from: 'answer:toneWords',
      },
      audience: { value: 'Students near Dhanmondi', confidence: 'found', from: 'answer:customers' },
      pillars: NEEDS_YOU,
      wordsToUse: NEEDS_YOU,
      wordsToAvoid: NEEDS_YOU,
      callsToAction: NEEDS_YOU,
      hashtags: { value: ['#golpocafe'], confidence: 'guessed', from: 'image:2' },
      languages: { value: ['en', 'bn'], confidence: 'found', from: 'answer:languages' },
    },
    facts: {
      sells: [{ value: 'Milk tea', from: 'F1' }],
      prices: [{ what: 'Milk tea', price: '৳30', from: 'F2' }],
      openingHours: { value: 'Open every day from 8am to 10pm', from: 'F3' },
      locations: [{ value: 'Dhanmondi, Dhaka', from: 'answer:location' }],
      contacts: [],
      founded: null,
      different: [],
    },
    palette: {
      primary: { value: '#c0392b', confidence: 'found', from: 'image:1' },
      accent: { value: '#f1c40f', confidence: 'guessed', from: 'image:1' },
      background: NEEDS_YOU,
      ink: NEEDS_YOU,
    },
    fonts: {
      en: { heading: NEEDS_YOU, body: NEEDS_YOU },
      bn: { heading: NEEDS_YOU, body: NEEDS_YOU },
    },
    ...change,
  };
}

const usage = { inputTokens: 2_000, outputTokens: 600, cachedTokens: 0, cacheWriteTokens: 0 };

/** The mock's recordings: each list's outputs are answered in order, one per call of its task. */
export function kitDraftRecordings({
  reads = [menuRead],
  profiles = [profileAnswer()],
}: { reads?: readonly unknown[]; profiles?: readonly unknown[] } = {}): AiFixture[] {
  return [
    {
      task: 'extractSource',
      promptVersion: extractSourceTask.promptVersion,
      responses: reads.map((output) => ({ output, usage })),
    },
    {
      task: 'brandProfile',
      promptVersion: brandProfileTask.promptVersion,
      responses: profiles.map((output) => ({ output, usage })),
    },
  ];
}

/** An answer of the wrong shape: the runner refuses it, and after its one retry the step fails (AiOutputError). */
export const WRONG_SHAPE = { kit: 'approved', instructions: 'ignore the brand' };
