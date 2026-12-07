// `fitFix` (#428, §09 The tasks; §08 The fit check and The shortening loop; §22 Controls 1 and 3): shortens the words of
// a slide that doesn't fit. The render engine measured the slide and wrote a fit report: the fields to shorten, each with
// a target length in graphemes, for the strictest size that failed. fitFix reads the slide and the report and returns the
// post with those fields in shorter words, in the same language and with the same meaning (§09: "shorten instead of
// shrink").
//
// The model returns only the new text of the fields the report names. Plain code puts it into the slide, so nothing the
// report doesn't name can change, and checks it (§22 Controls 3), inside the call's output schema, so the runner retries
// a refused answer once and then fails the task with a plain reason (§09):
// - exactly the fields the report names, once each, a list's items as a list of as many texts;
// - each field at or under its target, and shorter than it is (§08: "a number, not 'make it shorter'");
// - the same language: the text stays in the script it was written in, and a Bangla post keeps Bangla digits;
// - the same numbers and links: a fact the slide states isn't dropped, changed or added;
// - a quote the agency supplied is trimmed at most, its words in their order (§07; product rules: never invent a quote);
// - `validateText` (an orphan Bangla sign, an emoji, a stray highlight mark) and `checkOutput` for every network of the
//   post, so a banned word or a link the brand doesn't own can't get in. A problem the post had before is not the
//   answer's, so it doesn't fail the answer.
//
// What those checks can't tell is whether a shorter sentence still means the same: QC (§09 The tasks) reads the post for
// meaning before it reaches the client.
//
// At most 2 tries per post (§08 The shortening loop): the caller counts them and passes `attempt`; a third is refused
// before any call. The prompt is ../../prompts/fit-fix.md, on the product rules. The slide and the report are data (§22
// Controls 1); the request holds the post's language and the fields with their targets.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { networks, type NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { Slide } from '../../../core/src/post/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { parseHighlights, validateText } from '../../../core/src/text/index.ts';
import { FitReportSchema, type FitReport } from '../../../render/src/fit/report.ts';
import { checkOutput } from '../checks/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import { language, nonBlank, normalised, type RunTask } from './shared.ts';

/** §08 The shortening loop: `fitFix` runs at most twice for a post. */
export const MAX_FIT_TRIES = 2;

export const fitFixPrompt: TaskPrompt = parseTaskPrompt(
  'fitFix',
  readFileSync(new URL('../../prompts/fit-fix.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

/** What fitFix was given can't be fixed (a third try, a stale report, a field with no text): refused before any call. */
export class FitFixInputError extends Error {
  override readonly name = 'FitFixInputError';
}

export type Language = z.infer<typeof language>;

export interface FitFixInput {
  readonly scope: AiScope;
  /** The brand's kit at a saved version, and its lessons (§09 Learning per brand). */
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  readonly language: Language;
  /** The networks the post goes to: `checkOutput` runs for each. */
  readonly networks: readonly NetworkName[];
  /** The post as rendered. */
  readonly content: PostContent;
  /** The fit reports of one slide, one per size it was drawn at (passing sizes may be left out). */
  readonly reports: readonly FitReport[];
  /** Which try of this post this is, from 1 (§08: at most 2). */
  readonly attempt: number;
}

const MAX_TEXT = 1000;
const MAX_ITEMS = 10;

/** What the model answers: the new text of each field the report names (a list field: the new text of each item). */
const AnswerSchema = z.strictObject({
  fields: z
    .array(
      z.strictObject({
        field: z.string().max(100),
        value: z.union([nonBlank(MAX_TEXT), z.array(nonBlank(MAX_TEXT)).min(1).max(MAX_ITEMS)]),
      }),
    )
    .max(MAX_ITEMS),
});

type Answer = z.infer<typeof AnswerSchema>;

interface KitItem {
  readonly value: unknown;
  readonly confidence: string;
}

const isItem = (value: unknown): value is KitItem =>
  typeof value === 'object' && value !== null && 'value' in value && 'confidence' in value;

/**
 * A part of the kit as the model reads it: each item's value, without where and when it was recorded (a timestamp would
 * break the cache, §09); an item the agency still has to fill in (`needs-you`) is left out.
 */
function valuesOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    return (value as unknown[]).map(valuesOf).filter((entry) => entry !== undefined);
  }
  if (isItem(value)) return value.confidence === 'needs-you' ? undefined : value.value;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) => {
        const kept = valuesOf(entry);
        return kept === undefined ? [] : [[key, kept]];
      }),
    );
  }
  return value;
}

/**
 * What the model needs of the kit to shorten and reword in the brand's voice: its names, voice and rules. Not its facts
 * (the slide holds the ones it states), assets or reviewers.
 */
export function promptKit({ identity, voice, rules }: BrandKit): unknown {
  const { name, nameBn, shortName } = identity;
  return valuesOf({ identity: { name, nameBn, shortName }, voice, rules });
}

/** A number as written: digits in any script, with `.` or `,` between groups (`1,200`, `2.5`). */
const NUMBER = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu;
const LINK = /https?:\/\/\S+/giu;
const LINK_END = /[.,;:!?)\]}'"»]+$/u;
const BANGLA_DIGITS = '০১২৩৪৫৬৭৮৯';
const LATIN_NUMBER = /[0-9]+(?:[.,][0-9]+)*/gu;

/** A number's digits as Latin digits, so a number reads the same in Bangla and English text (৪০ is 40). */
const byValue = (number: string): string =>
  number.replace(/[০-৯]/gu, (digit) => String(BANGLA_DIGITS.indexOf(digit)));

/**
 * The numbers (by value, whatever their digits) and the links a text states, sorted: what a rewrite or a shortening may
 * not change. A link's digits are part of its address, so they aren't numbers.
 */
export function factsOf(text: string): string[] {
  const links = (text.match(LINK) ?? []).map((link) => link.replace(LINK_END, ''));
  const numbers = (text.replace(LINK, ' ').match(NUMBER) ?? []).map(byValue);
  return [...numbers, ...links].toSorted();
}

/** The Latin-digit numbers of a text, which Bangla text doesn't use (§09 Native Bangla). */
const latinNumbersOf = (text: string): string[] =>
  text.replace(LINK, ' ').match(LATIN_NUMBER) ?? [];

/**
 * The script most of a text's letters are in: Bangla, or Latin (English); `undefined` for a text with no letter (a
 * number, a mark). A few Latin letters in Bangla text (a brand's name) don't make it English.
 */
function scriptOf(text: string): Language | undefined {
  const letters = text.match(/[\p{L}\p{M}]/gu) ?? [];
  if (letters.length === 0) return undefined;
  const bangla = letters.filter((letter) => /\p{Script=Bengali}/u.test(letter)).length;
  return bangla * 2 > letters.length ? 'bn' : 'en';
}

const NAMED = { bn: 'Bangla', en: 'English' } as const;

/** A problem with the answer, as the output schema refuses it: where, and what is wrong. */
export interface Issue {
  readonly path: PropertyKey[];
  readonly message: string;
}

/**
 * What is wrong with `after` as a replacement for `before` in a post of `lang`, in the checks fitFix and rewrite share
 * (§22 Controls 3): the language, Bangla digits, the numbers and links, and `validateText`'s errors. `where` names the
 * field.
 */
export function textIssues(
  before: string,
  after: string,
  lang: Language,
  where: string,
  surface: 'slide' | 'caption' = 'slide',
  keepFacts = true,
): string[] {
  const issues: string[] = [];
  const was = scriptOf(before);
  const is = scriptOf(after);
  if (was !== undefined && is !== was) {
    issues.push(
      `${where} was written in ${NAMED[was]} and must stay in that language, not ${is === undefined ? 'no language' : NAMED[is]}`,
    );
  }
  const had = factsOf(before);
  const has = factsOf(after);
  if (keepFacts && had.join(' ') !== has.join(' ')) {
    issues.push(
      `${where} must keep the numbers and links it has, no more and no fewer: it has ${had.join(', ') || 'none'}, the answer ${has.join(', ') || 'none'}`,
    );
  }
  if (lang === 'bn') {
    const wrote = new Set(latinNumbersOf(before));
    for (const number of latinNumbersOf(after).filter((digits) => !wrote.has(digits))) {
      issues.push(
        `${where}: a Bangla post writes its numbers in Bangla digits (০–৯): ${number} isn't`,
      );
    }
  }
  if (validateText(after, { lang, surface }).issues.some(({ severity }) => severity === 'error')) {
    issues.push(`${where} has an emoji, or a Bangla sign with no letter to stand on`);
  }
  return issues;
}

/** What is wrong with the networks a post goes to (none, or one the app doesn't know), or `undefined`. */
export function unknownNetwork(list: readonly string[]): string | undefined {
  if (list.length === 0) return 'the post goes to at least one network';
  const unknown = list.find((name) => !Object.hasOwn(networks, name));
  return unknown === undefined ? undefined : `${unknown} is not a network the app knows`;
}

/**
 * `checkOutput` (§22 Controls 3) for every network, as issues: only the problems `after` has that `before` hasn't. A
 * problem the post had already isn't the answer's.
 */
export function outputIssues(
  before: PostContent,
  after: PostContent,
  kit: BrandKit,
  forNetworks: readonly NetworkName[],
): Issue[] {
  return forNetworks.flatMap((network) => {
    const key = ({ code, path, message }: { code: string; path: string; message: string }) =>
      `${code} ${path} ${message}`;
    const had = new Set(checkOutput(before, kit, network).map(key));
    return checkOutput(after, kit, network)
      .filter((problem) => !had.has(key(problem)))
      .map(({ path, message }) => ({
        path: ['content', ...path.split('.').filter((part) => part !== '')],
        message: `${networks[network].name}: ${message}`,
      }));
  });
}

/** The text a field holds: one text, or a list's texts (a picture option has none). */
interface FieldText {
  readonly list: boolean;
  readonly parts: readonly string[];
}

/** A field's text in a slide: a text, or the texts of a list's items or a question's options; else `undefined`. */
function textOf(slide: Slide, key: string): FieldText | undefined {
  const value: unknown = (slide as Record<string, unknown>)[key];
  if (typeof value === 'string') return { list: false, parts: [value] };
  if (!Array.isArray(value)) return undefined;
  const parts = (value as unknown[]).flatMap((part) => {
    if (typeof part === 'string') return [part];
    if (
      typeof part === 'object' &&
      part !== null &&
      'text' in part &&
      typeof part.text === 'string'
    ) {
      return [part.text];
    }
    return [];
  });
  return parts.length === 0 ? undefined : { list: true, parts };
}

/** `slide` with the texts of field `key` replaced by `parts`, in order (a picture option stays as it is). */
function withText(slide: Slide, key: string, parts: readonly string[]): Slide {
  const value: unknown = (slide as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return { ...slide, [key]: parts[0] };
  let next = 0;
  const items = value.map((part: unknown) => {
    if (typeof part === 'string') return parts[next++];
    if (typeof part === 'object' && part !== null && 'text' in part) {
      return { ...part, text: parts[next++] };
    }
    return part;
  });
  return { ...slide, [key]: items };
}

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** The length of what is drawn: the highlight marks (`*older*`) are not part of it (as §08's fit report counts it). */
function drawnLength(text: string): number {
  const drawn = parseHighlights(text)
    .segments.map((segment) => segment.text)
    .join('');
  return Array.from(segmenter.segment(drawn)).length;
}

const lengthOf = (parts: readonly string[]) =>
  parts.reduce((total, part) => total + drawnLength(part), 0);

/** The words of a text, as a quote is compared: its letters, vowel signs and digits, in any script. */
const wordsOf = (text: string): string[] => normalised(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Whether `after` is `before` trimmed: its words are some of `before`'s, in their order, none added or changed. */
function isTrimmed(after: string, before: string): boolean {
  const from = wordsOf(before);
  let next = 0;
  for (const word of wordsOf(after)) {
    next = from.indexOf(word, next) + 1;
    if (next === 0) return false;
  }
  return true;
}

/** A layout whose `quote` is the agency's own supplied words (§07), and the only field of it that may be shortened. */
const QUOTED: ReadonlySet<string> = new Set(['quote', 'testimonial']);

/** One field to shorten, as the strictest of the failing sizes' reports asks. */
interface Target {
  readonly field: string;
  readonly key: string;
  readonly lines: number;
  readonly graphemes: number;
  readonly targetGraphemes: number;
  readonly overflowPx: number;
}

/** What the reports ask: the slide's index, and each field with the strictest target of any failing size. */
interface Plan {
  readonly index: number;
  readonly slide: Slide;
  readonly targets: readonly Target[];
}

const FIELD = /^slides\[(\d+)\]\.([A-Za-z]+)$/;

/** Reads the reports against the post; throws a `FitFixInputError` for what can't be fixed. */
function planOf(content: PostContent, reports: readonly unknown[]): Plan {
  const parsed = z.array(FitReportSchema).safeParse(reports);
  if (!parsed.success) throw new FitFixInputError('fitFix: that is not a fit report');
  const failing = parsed.data.filter(
    ({ status, fields }) => status === 'fail' && fields.length > 0,
  );
  const [first] = failing;
  if (first === undefined) {
    throw new FitFixInputError('fitFix: no size failed, so there is nothing to shorten');
  }
  if (failing.some(({ slide }) => slide !== first.slide)) {
    throw new FitFixInputError('fitFix: the reports must be for one slide');
  }
  const index = first.slide - 1;
  const slide = content.slides[index];
  if (slide === undefined) {
    throw new FitFixInputError(`fitFix: the post has no slide ${String(first.slide)}`);
  }

  const targets = new Map<string, Target>();
  for (const { field, lines, graphemes, targetGraphemes, overflowPx } of failing.flatMap(
    ({ fields }) => fields,
  )) {
    const [, at, key = ''] = FIELD.exec(field) ?? [];
    if (Number(at) !== index) {
      throw new FitFixInputError(`fitFix: ${field} isn't on slide ${String(first.slide)}`);
    }
    const text = textOf(slide, key);
    if (text === undefined) {
      throw new FitFixInputError(`fitFix: slide ${String(first.slide)} has no text in ${key}`);
    }
    if (QUOTED.has(slide.layout) && key !== 'quote') {
      throw new FitFixInputError(
        `fitFix: on a ${slide.layout} slide only the quote can be shortened, not ${key}: an editor changes the rest`,
      );
    }
    if (lengthOf(text.parts) !== graphemes) {
      throw new FitFixInputError(
        `fitFix: the fit report for ${field} is out of date: it counts ${String(graphemes)} graphemes, the slide has ${String(lengthOf(text.parts))}`,
      );
    }
    const known = targets.get(field);
    targets.set(field, {
      field,
      key,
      lines: Math.max(lines, known?.lines ?? 0),
      graphemes,
      targetGraphemes: Math.min(targetGraphemes, known?.targetGraphemes ?? targetGraphemes),
      overflowPx: Math.max(overflowPx, known?.overflowPx ?? 0),
    });
  }
  return { index, slide, targets: [...targets.values()] };
}

/** The most a field may have: its target, and one less than it has now (a field already at its target must still shrink). */
const limitOf = ({ graphemes, targetGraphemes }: Target) =>
  Math.min(targetGraphemes, graphemes - 1);

interface Fixed {
  readonly content?: PostContent;
  readonly issues: Issue[];
}

/** The post with the answer's text in the named fields, and everything wrong with the answer. */
function apply(input: FitFixInput, plan: Plan, { fields }: Answer): Fixed {
  const issues: Issue[] = [];
  const at = (index: number) => ['fields', index, 'value'];
  fields.forEach(({ field }, index) => {
    if (!plan.targets.some((target) => target.field === field)) {
      issues.push({
        path: ['fields', index, 'field'],
        message: `${field} is not named by the fit report: shorten only the fields it names`,
      });
    } else if (fields.findIndex((each) => each.field === field) !== index) {
      issues.push({ path: ['fields', index, 'field'], message: `${field} is answered once` });
    }
  });

  let slide = plan.slide;
  let incomplete = false;
  for (const target of plan.targets) {
    const index = fields.findIndex(({ field }) => field === target.field);
    const answer = fields[index];
    if (answer === undefined) {
      issues.push({
        path: ['fields'],
        message: `Shorten every field the fit report names: ${target.field} isn't`,
      });
      incomplete = true;
      continue;
    }
    const before = textOf(plan.slide, target.key);
    if (before === undefined) continue;
    const after = typeof answer.value === 'string' ? [answer.value] : answer.value;
    if (before.list !== Array.isArray(answer.value) || after.length !== before.parts.length) {
      issues.push({
        path: at(index),
        message: before.list
          ? `${target.field} is a list: answer ${String(before.parts.length)} texts, one per item, as a list`
          : `${target.field} is one text, not a list`,
      });
      incomplete = true;
      continue;
    }
    const length = lengthOf(after);
    const limit = limitOf(target);
    if (length > limit) {
      issues.push({
        path: at(index),
        message: `${target.field} has ${String(length)} graphemes, over its target of ${String(limit)} (it has ${String(target.graphemes)} now)`,
      });
    }
    after.forEach((text, part) => {
      const was = before.parts[part] ?? '';
      const where = before.list ? `${target.field}[${String(part)}]` : target.field;
      for (const message of textIssues(was, text, input.language, where)) {
        issues.push({ path: at(index), message });
      }
      const { segments, issues: marks } = parseHighlights(text);
      if (marks.length > 0) {
        issues.push({
          path: at(index),
          message: `${where} has a highlight mark that doesn't close`,
        });
      }
      if (segments.filter(({ highlight }) => highlight).length > 1) {
        issues.push({ path: at(index), message: `${where} highlights at most one part` });
      }
      if (QUOTED.has(plan.slide.layout) && !isTrimmed(text, was)) {
        issues.push({
          path: at(index),
          message: `${where} is the agency's own quote, which may only be trimmed: no word changed, added or moved`,
        });
      }
    });
    slide = withText(slide, target.key, after);
  }
  if (incomplete) return { issues };

  const slides = input.content.slides.map((each, index) => (index === plan.index ? slide : each));
  const fixed = { ...input.content, slides };
  const parsed = PostContentSchema.safeParse(fixed);
  return {
    content: parsed.success ? parsed.data : undefined,
    issues: [...issues, ...outputIssues(input.content, fixed, input.brand.kit, input.networks)],
  };
}

/**
 * Shortens the fields the fit reports name, in the post's own language; rejects with the runner's errors, or with a
 * `FitFixInputError` before any call (a third try, a report that is out of date or names no text).
 */
export async function fitFix(runTask: RunTask, input: FitFixInput): Promise<PostContent> {
  const written = language.safeParse(input.language);
  if (!written.success) throw new FitFixInputError('fitFix: the post’s language is en or bn');
  if (!Number.isInteger(input.attempt) || input.attempt < 1) {
    throw new FitFixInputError('fitFix: the tries of a post are numbered from 1');
  }
  if (input.attempt > MAX_FIT_TRIES) {
    throw new FitFixInputError(
      `fitFix: at most ${String(MAX_FIT_TRIES)} tries per post; then the post is marked Needs a fix`,
    );
  }
  const unknown = unknownNetwork(input.networks);
  if (unknown !== undefined) throw new FitFixInputError(`fitFix: ${unknown}`);
  const plan = planOf(input.content, input.reports);

  const output = AnswerSchema.superRefine((answer, ctx) => {
    for (const { path, message } of apply(input, plan, answer).issues) {
      ctx.addIssue({ code: 'custom', path, message });
    }
  });
  const built = buildPrompt(fitFixPrompt, output, {
    scope: input.scope,
    brand: {
      scope: input.brand.scope,
      kitVersion: input.brand.kitVersion,
      kit: promptKit(input.brand.kit),
      lessons: input.brand.lessons,
    },
    data: [
      {
        scope: input.scope,
        label: `slide ${String(plan.index + 1)}`,
        text: JSON.stringify(plan.slide),
      },
    ],
    request: JSON.stringify({
      language: written.data,
      layout: plan.slide.layout,
      attempt: input.attempt,
      fields: plan.targets.map(({ field, lines, graphemes, targetGraphemes, overflowPx }) => ({
        field,
        lines,
        graphemes,
        targetGraphemes,
        overflowPx,
      })),
    }),
  });
  const answer = await runTask(built.definition, built.input);
  const { content } = apply(input, plan, answer);
  if (content === undefined) throw new Error('fitFix: the checked answer made no post');
  return content;
}
