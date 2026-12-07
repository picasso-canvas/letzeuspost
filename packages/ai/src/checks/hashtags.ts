// Hashtags (§07 Captions): a network's limit (Instagram 5, Threads 1) counts the different hashtags in the caption,
// those written in the text and those in the list. `#` starts one only at a word start (not C# or page#top) and
// needs a letter or a mark, so `#1` is a number, not a hashtag. Hashtags match without case, in NFC.

const WORD_CHAR = String.raw`\p{L}\p{M}\p{N}`;
const IN_TEXT = new RegExp(`(?<![${WORD_CHAR}_&/#])#([${WORD_CHAR}_]+)`, 'gu');
const ONLY_DIGITS = /^\p{N}+$/u;

const key = (tag: string): string => tag.normalize('NFC').toLowerCase();

/** How many different hashtags a caption has: the ones in `text` and the ones in `list`. */
export function countHashtags(text: string, list: readonly string[]): number {
  const found = new Set<string>();
  for (const [, tag = ''] of text.matchAll(IN_TEXT)) {
    if (!ONLY_DIGITS.test(tag)) found.add(key(tag));
  }
  for (const tag of list) found.add(key(tag.replace(/^#/u, '')));
  return found.size;
}
