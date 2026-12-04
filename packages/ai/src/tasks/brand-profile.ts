// brandProfile (§09 The tasks; §06 Every way to start a kit; §22 Controls 1 and 3): the facts and voice signals
// extractSource read, up to 10 post screenshots, the logo and the 8 answers become a draft brand kit: voice (pillars
// included), facts, a palette and fonts. Every item is found, guessed or needs-you, with the source it came from.
//
// Inputs over the caps below (sources, facts, the data's characters, an image's bytes) are refused before the call
// (§22 Controls 8: a bound on each call's tokens).
//
// The model cites one input per item by its id: `F<n>` (an extracted fact), `answer:<key>`, `image:<n>`. The code, not
// the model, turns each citation into the kit's source and reference, and checks it first (§22 Controls 3):
// - an item that cites nothing it was given (no citation, an answer that wasn't given, an image or fact that isn't
//   there) becomes needs-you, with no value: nothing invented reaches the kit;
// - facts are never guessed. A fact cites a fact or an answer (§06: facts come from documents, pages and answers, not
//   from screenshots), every word of its value is a word of what it cites, and it keeps the cited words as its
//   evidence. A price's amount is the cited fact's price, or is in the cited answer. Any other fact is dropped (and
//   counted);
// - a price is dated with the day its source was read, or the day the answers were given.
// Fonts can only be families of the render font manifest, set for the language (§08 Fonts): the schema allows no
// other name, and the prompt lists the same ones.
import { z } from 'zod';
import { CONFIDENCES } from '../../../core/src/brand/kit.ts';
import { MAX_UPLOAD_BYTES } from '../../../core/src/quotas/uploads.ts';
import { FONT_MANIFEST } from '../../../render/src/fonts/library.ts';
import type { AiScope, TaskDefinition, UntrustedImage, UntrustedText } from '../runner.ts';
import { ExtractedSourceSchema, type ExtractedSource } from './extract-source.ts';
import { loadPrompt } from './prompt.ts';
import {
  hashtag,
  language,
  line,
  hasDigit,
  MAX_LABEL,
  nonBlank,
  normalised,
  ref,
  restsOn,
  SOURCE_LABELS,
  word,
  type RunTask,
} from './shared.ts';

/** §06: up to 10 recent posts. */
export const MAX_SCREENSHOTS = 10;
/** §06: 30 files per brand at a time and up to 10 website pages, each one extracted source. */
export const MAX_SOURCES = 40;
/** The most extracted facts one call reads, from all sources: far more than a kit holds (§06 What a kit holds). */
export const MAX_FACTS = 500;
/** The most characters of data (facts, voice signals, answers) one call reads: the bound on its text's tokens. */
export const MAX_DATA_CHARS = 200_000;

/** The 8 questions of §06 (about 3 minutes); an answer the agency left out is null. */
const MAX_ANSWER = 2000;
const answer = z.string().max(MAX_ANSWER).nullable();
export const AnswersSchema = z.strictObject({
  sells: answer,
  customers: answer,
  location: answer,
  languages: answer,
  toneWords: answer,
  neverWords: answer,
  goals: answer,
  colours: answer,
});
export type Answers = z.infer<typeof AnswersSchema>;
export type AnswerKey = keyof Answers;
export const ANSWER_KEYS = AnswersSchema.keyof().options;

/** Each question as the kit names it, the reference of an item that came from its answer. */
export const QUESTIONS: Readonly<Record<AnswerKey, string>> = {
  sells: 'What they sell',
  customers: 'Who their customers are',
  location: 'City and country',
  languages: 'Languages',
  toneWords: '3 tone words',
  neverWords: 'Words they never use',
  goals: 'What posts should achieve',
  colours: 'Colours they like, or pick for me',
};

const isGiven = (value: string | null): value is string => value !== null && value.trim() !== '';

/** The manifest's families set for a language, in the manifest's order. */
function familiesFor(lang: 'en' | 'bn'): [string, ...string[]] {
  const [first, ...rest] = FONT_MANIFEST.fonts
    .filter((font) => font.languages.includes(lang))
    .map((font) => font.family);
  if (first === undefined) throw new Error(`The render font manifest has no font for ${lang}`);
  return [first, ...rest];
}
const FONTS = { en: z.enum(familiesFor('en')), bn: z.enum(familiesFor('bn')) };

/** Six-digit hex, as the kit takes colours. */
const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a six-digit hex colour like #1b1b1b');

/** What each item of the draft holds, by field. */
const VOICE = {
  toneWords: z.array(word).min(1).max(3),
  audience: line,
  pillars: z.array(line).min(3).max(6),
  wordsToUse: z.array(word).min(1).max(50),
  wordsToAvoid: z.array(word).min(1).max(50),
  callsToAction: z.array(line).min(1).max(20),
  hashtags: z.array(hashtag).min(1).max(30),
  languages: z.array(language).min(1).max(2),
};
const PALETTE = { primary: colour, accent: colour, background: colour, ink: colour };
const FONT_ROLES = (lang: 'en' | 'bn') => ({ heading: FONTS[lang], body: FONTS[lang] });

/** `F<n>` (an extracted fact), `answer:<key>`, or `image:<n>` (the logo and up to 10 screenshots). */
const citation = z
  .string()
  .regex(new RegExp(`^(F[1-9]\\d{0,3}|answer:(${ANSWER_KEYS.join('|')})|image:([1-9]|1[01]))$`));

/** An item as the model answers it: a value (null when it needs you), how sure, and the input it rests on. */
const modelItem = <V extends z.ZodType>(value: V) =>
  z.strictObject({
    value: value.nullable(),
    confidence: z.enum(CONFIDENCES),
    from: citation.nullable(),
  });
const modelFact = z.strictObject({ value: line, from: citation });
const modelPrice = z.strictObject({ what: line, price: nonBlank(100), from: citation });

type Shape = Record<string, z.ZodType>;
/** Each field of a shape, wrapped by `wrap` (one cast: `Object.fromEntries` loses the keys' types). */
function each<S extends Shape, W extends (value: S[keyof S]) => z.ZodType>(shape: S, wrap: W) {
  return z.strictObject(
    Object.fromEntries(
      Object.entries(shape).map(([key, value]) => [key, wrap(value as S[keyof S])]),
    ),
  ) as z.ZodObject<{ [K in keyof S]: ReturnType<W> }, z.core.$strict>;
}

/** The model's answer (a strict schema; with the fonts as enums, a structured output can't name another font). */
export const BrandProfileOutputSchema = z.strictObject({
  voice: z.strictObject({
    toneWords: modelItem(VOICE.toneWords),
    audience: modelItem(VOICE.audience),
    pillars: modelItem(VOICE.pillars),
    wordsToUse: modelItem(VOICE.wordsToUse),
    wordsToAvoid: modelItem(VOICE.wordsToAvoid),
    callsToAction: modelItem(VOICE.callsToAction),
    hashtags: modelItem(VOICE.hashtags),
    languages: modelItem(VOICE.languages),
  }),
  facts: z.strictObject({
    sells: z.array(modelFact).max(50),
    prices: z.array(modelPrice).max(50),
    openingHours: modelFact.nullable(),
    locations: z.array(modelFact).max(20),
    contacts: z.array(modelFact).max(20),
    founded: modelFact.nullable(),
    different: z.array(modelFact).max(20),
  }),
  palette: each(PALETTE, modelItem),
  fonts: z.strictObject({
    en: each(FONT_ROLES('en'), modelItem),
    bn: each(FONT_ROLES('bn'), modelItem),
  }),
});
export type BrandProfileOutput = z.infer<typeof BrandProfileOutputSchema>;

/** The kit's source kinds an item of the draft can have (`SOURCE_KINDS` in @lzp/core). */
const kitSource = z.enum(['file', 'website', 'answer']);
const NEEDS_YOU = { value: null, confidence: 'needs-you', source: null, ref: null } as const;

/** An item of the draft: a value with its source, or needs-you with none. */
const suggestion = <V extends z.ZodType>(value: V) =>
  z.union([
    z.strictObject({
      value,
      confidence: z.enum(['found', 'guessed']),
      source: kitSource,
      ref,
    }),
    z.strictObject({
      value: z.null(),
      confidence: z.literal('needs-you'),
      source: z.null(),
      ref: z.null(),
    }),
  ]);
/** A fact of the draft: always found, with its source and the source's words it rests on. */
const fact = <V extends z.ZodType>(value: V) =>
  z.strictObject({
    value,
    confidence: z.literal('found'),
    source: kitSource,
    ref,
    evidence: nonBlank(MAX_ANSWER),
  });
const price = z.strictObject({ what: line, price: nonBlank(100), checkedOn: z.iso.date() });

/** The draft kit: what the agency reviews and saves (§06). */
export const BrandProfileSchema = z.strictObject({
  voice: z.strictObject({
    toneWords: suggestion(VOICE.toneWords),
    audience: suggestion(VOICE.audience),
    pillars: suggestion(VOICE.pillars),
    wordsToUse: suggestion(VOICE.wordsToUse),
    wordsToAvoid: suggestion(VOICE.wordsToAvoid),
    callsToAction: suggestion(VOICE.callsToAction),
    hashtags: suggestion(VOICE.hashtags),
    languages: suggestion(VOICE.languages),
  }),
  facts: z.strictObject({
    sells: z.array(fact(line)).max(50),
    prices: z.array(fact(price)).max(50),
    openingHours: fact(line).nullable(),
    locations: z.array(fact(line)).max(20),
    contacts: z.array(fact(line)).max(20),
    founded: fact(line).nullable(),
    different: z.array(fact(line)).max(20),
  }),
  palette: each(PALETTE, suggestion),
  fonts: z.strictObject({
    en: each(FONT_ROLES('en'), suggestion),
    bn: each(FONT_ROLES('bn'), suggestion),
  }),
  /** The fields the agency has to fill, as paths (`facts.locations`), in the kit's order. */
  needsYou: z.array(z.string()),
  /** Facts and prices the model gave that don't rest on what they cite, or have no date, left out. */
  dropped: z.int().min(0),
});
export type BrandProfile = z.infer<typeof BrandProfileSchema>;

export interface BrandProfileInput {
  readonly scope: AiScope;
  readonly extracted: readonly ExtractedSource[];
  readonly screenshots: readonly UntrustedImage[];
  readonly logo: UntrustedImage | null;
  readonly answers: Answers;
  /** The day the answers were given, `YYYY-MM-DD`: a price from them was checked on that day. */
  readonly answeredOn: string;
}

const prompt = loadPrompt('brandProfile', {
  'fonts.en': familiesFor('en').join(', '),
  'fonts.bn': familiesFor('bn').join(', '),
});

export const brandProfileTask: TaskDefinition<BrandProfileOutput> = {
  name: 'brandProfile',
  promptVersion: prompt.version,
  instructions: prompt.text,
  output: BrandProfileOutputSchema,
};

/** What a citation stands for: the kit's source and reference, and, for a fact or an answer, what it states. */
interface Cited {
  readonly source: z.infer<typeof kitSource>;
  readonly ref: string;
  /** None for an image: a fact can't rest on one. */
  readonly states: Statement | null;
}

/** What a cited fact or answer states, for checking a fact that cites it. */
interface Statement {
  /** The words a fact citing it shows as its evidence. */
  readonly evidence: string;
  /** The texts whose words a fact citing it may use. */
  readonly words: readonly string[];
  /** The day a price from it was checked. */
  readonly checkedOn: string;
  /** Whether it gives this price. */
  readonly prices: (price: string) => boolean;
}

const label = (text: string) => text.slice(0, MAX_LABEL);

/** The data blocks and images the model reads, and what each id it may cite stands for. */
function inputsOf(
  extracted: readonly ExtractedSource[],
  answers: Answers,
  answeredOn: string,
  images: readonly UntrustedImage[],
) {
  const cited = new Map<string, Cited>();
  const data: UntrustedText[] = [];
  let n = 0;
  for (const read of extracted) {
    const facts = read.facts.map((f) => {
      n += 1;
      cited.set(`F${String(n)}`, {
        source: f.source,
        ref: f.ref,
        states: {
          evidence: f.evidence,
          words: [f.text, f.evidence],
          checkedOn: read.source.readOn,
          prices: (price) => f.price !== null && normalised(f.price.price) === normalised(price),
        },
      });
      const priced = f.price === null ? null : { what: f.price.what, price: f.price.price };
      return { id: `F${String(n)}`, kind: f.kind, text: f.text, price: priced };
    });
    data.push({
      label: label(`read from ${SOURCE_LABELS[read.source.kind]} ${read.source.ref}`),
      text: JSON.stringify({ facts, voice: read.voice }, null, 2),
    });
  }
  for (const key of ANSWER_KEYS) {
    const given = answers[key];
    if (!isGiven(given)) continue;
    cited.set(`answer:${key}`, {
      source: 'answer',
      ref: QUESTIONS[key],
      states: {
        evidence: given,
        words: [given],
        checkedOn: answeredOn,
        prices: (price) => normalised(given).includes(normalised(price)),
      },
    });
    data.push({ label: `answer:${key} (${QUESTIONS[key]})`, text: given });
  }
  images.forEach((image, i) => {
    cited.set(`image:${String(i + 1)}`, { source: 'file', ref: image.label, states: null });
  });
  return { cited, data };
}

/** The model's answer as the draft kit: every citation checked and turned into a source (see the top of this file). */
function resolve(output: BrandProfileOutput, cited: ReadonlyMap<string, Cited>): BrandProfile {
  const needsYou: string[] = [];
  let dropped = 0;

  const item = (
    path: string,
    { value, confidence, from }: { value: unknown; confidence: string; from: string | null },
  ) => {
    const source = from === null ? undefined : cited.get(from);
    if (confidence === 'needs-you' || value === null || source === undefined) {
      needsYou.push(path);
      return NEEDS_YOU;
    }
    return { value, confidence, source: source.source, ref: source.ref };
  };
  /**
   * A fact as the draft keeps it: found, with its source and the words it rests on. Null, and counted as dropped, when
   * it cites an image or nothing it was given, when a word of `claim` isn't in what it cites, or when `valueOf`
   * refuses it.
   */
  const factFrom = <V>(from: string, claim: string, valueOf: (states: Statement) => V | null) => {
    const cite = cited.get(from);
    const states = cite?.states ?? null;
    const value = states !== null && restsOn(claim, ...states.words) ? valueOf(states) : null;
    if (cite === undefined || states === null || value === null) {
      dropped += 1;
      return null;
    }
    return {
      value,
      confidence: 'found',
      source: cite.source,
      ref: cite.ref,
      evidence: states.evidence,
    };
  };
  const oneFact = (f: { value: string; from: string } | null) =>
    f === null ? null : factFrom(f.from, f.value, () => f.value);
  const single = (path: string, f: { value: string; from: string } | null) => {
    const kept = oneFact(f);
    if (kept === null) needsYou.push(path);
    return kept;
  };
  const list = <T>(path: string, kept: T[]) => {
    if (kept.length === 0) needsYou.push(path);
    return kept;
  };
  const sourced = (facts: readonly { value: string; from: string }[]) =>
    facts.map(oneFact).filter((f) => f !== null);
  const items = <K extends string>(
    prefix: string,
    group: Readonly<Record<K, { value: unknown; confidence: string; from: string | null }>>,
    keys: readonly K[],
  ) => Object.fromEntries(keys.map((key) => [key, item(`${prefix}.${key}`, group[key])]));

  const { voice, facts, palette, fonts } = output;
  const draft = {
    voice: items('voice', voice, Object.keys(VOICE) as (keyof typeof VOICE)[]),
    facts: {
      sells: list('facts.sells', sourced(facts.sells)),
      prices: list(
        'facts.prices',
        facts.prices
          .map(({ from, what, price }) =>
            factFrom(from, what, ({ prices, checkedOn }) =>
              hasDigit(price) && prices(price) ? { what, price, checkedOn } : null,
            ),
          )
          .filter((p) => p !== null),
      ),
      openingHours: single('facts.openingHours', facts.openingHours),
      locations: list('facts.locations', sourced(facts.locations)),
      contacts: list('facts.contacts', sourced(facts.contacts)),
      founded: single('facts.founded', facts.founded),
      different: list('facts.different', sourced(facts.different)),
    },
    palette: items('palette', palette, Object.keys(PALETTE) as (keyof typeof PALETTE)[]),
    fonts: {
      en: items('fonts.en', fonts.en, ['heading', 'body']),
      bn: items('fonts.bn', fonts.bn, ['heading', 'body']),
    },
  };
  // The draft's own schema checks the result once more: a fact without a source or a price without a date can't
  // leave this function, whatever the model answered.
  return BrandProfileSchema.parse({ ...draft, needsYou, dropped });
}

/** Drafts a brand kit; see the top of this file. Inputs that break its rules are refused before any call. */
export async function brandProfile(
  runTask: RunTask,
  input: BrandProfileInput,
): Promise<BrandProfile> {
  if (input.screenshots.length > MAX_SCREENSHOTS) {
    throw new Error(`brandProfile reads up to ${String(MAX_SCREENSHOTS)} post screenshots`);
  }
  const extracted = z
    .array(ExtractedSourceSchema)
    .max(MAX_SOURCES)
    .refine(
      (sources) => sources.reduce((sum, read) => sum + read.facts.length, 0) <= MAX_FACTS,
      `brandProfile reads up to ${String(MAX_FACTS)} extracted facts`,
    )
    .parse(input.extracted);
  const answers = AnswersSchema.parse(input.answers);
  const answeredOn = z.iso.date().parse(input.answeredOn);
  // In the order the runner numbers them: the logo is image 1 when there is one.
  const images = [
    ...(input.logo === null ? [] : [{ kind: 'logo', ...input.logo }]),
    ...input.screenshots.map((shot) => ({ kind: 'post screenshot', ...shot })),
  ];
  if (images.some(({ image }) => image.bytes.byteLength > MAX_UPLOAD_BYTES)) {
    throw new Error(`brandProfile reads images of up to ${String(MAX_UPLOAD_BYTES)} bytes`);
  }
  const { cited, data } = inputsOf(extracted, answers, answeredOn, images);
  if (data.reduce((sum, block) => sum + block.text.length, 0) > MAX_DATA_CHARS) {
    throw new Error(`brandProfile reads up to ${String(MAX_DATA_CHARS)} characters of data`);
  }
  const output = await runTask(brandProfileTask, {
    scope: input.scope,
    data,
    images: images.map(({ kind, label: name, image }) => ({
      label: label(`${kind} ${name}`),
      image,
    })),
  });
  return resolve(output, cited);
}
