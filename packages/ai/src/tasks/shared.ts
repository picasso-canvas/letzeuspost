// What the kit tasks share: how they call the model, and the small schemas their answers are built from.
import { z } from 'zod';
import type { createRunner } from '../runner.ts';

/** How a task module calls the model: the runner's `runTask` (#404). */
export type RunTask = ReturnType<typeof createRunner>['runTask'];

/** Text a model or a person wrote: not blank, and bounded. */
export const nonBlank = (max: number) => z.string().max(max).regex(/\S/, 'not blank');
export const line = nonBlank(500);
export const word = nonBlank(60);
/** A file name or a page address. */
export const ref = nonBlank(2000);
/** A hashtag as written, in any script (`#গল্প_ক্যাফে`): `#` and no spaces. */
export const hashtag = z.string().regex(/^#[^\s#]{1,100}$/u, 'a hashtag like #golpo');
export const language = z.enum(['en', 'bn']);

/** Where a fact was read: an uploaded file or a website page (a J3 link is a page too). */
export const sourceKind = z.enum(['file', 'website']);
/** How a data block names a source's kind, before its file name or address. */
export const SOURCE_LABELS = { file: 'file', website: 'website page' } as const;
/** The runner's limit on a data block's label. */
export const MAX_LABEL = 200;

/** For finding a quote in its source: the same characters, any spacing, any case. */
export const normalised = (text: string) =>
  text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** A text's words: runs of letters, their marks (Bangla vowel signs) and digits, in any script. */
const wordsOf = (text: string): string[] => normalised(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Whether `claim` says nothing but words of `sources`: it may leave words out or reorder them, never add one. */
export function restsOn(claim: string, ...sources: readonly string[]): boolean {
  const known = new Set(sources.flatMap(wordsOf));
  const claimed = wordsOf(claim);
  return claimed.length > 0 && claimed.every((word) => known.has(word));
}

/** A price has a digit in it, in any script (`৳30`, `৩০ টাকা`). */
export const hasDigit = (price: string) => /\p{Nd}/u.test(price);

/** Whether `text` gives `price` whole: the same characters, not part of a longer amount (`৳30` isn't in `৳300`). */
export function givesPrice(text: string, price: string): boolean {
  const haystack = normalised(text);
  const needle = normalised(price);
  if (!hasDigit(needle)) return false;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack.slice(0, at);
    const after = haystack.slice(at + needle.length);
    if (!/\p{Nd}[.,]?$/u.test(before) && !/^[.,]?\p{Nd}/u.test(after)) return true;
  }
  return false;
}
