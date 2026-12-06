// The kit's words to avoid (§06 Voice, §22 control 3), found by plain code. A word matches in any case and whole: it
// may not sit inside a longer word, in any script (Bangla vowel signs are marks, so পিঠা is not found in পিঠাপুলি).
// Text and words are compared in NFC, so a Bangla letter written as one code point or two is the same word.

const WORD_CHAR = String.raw`\p{L}\p{M}\p{N}`;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/gu, String.raw`\$&`);

const normal = (text: string): string => text.normalize('NFC').toLowerCase();

/** A matcher for one word or phrase; spaces in a phrase match any run of whitespace. */
function matcher(word: string): RegExp {
  const body = normal(word.trim())
    .split(/\s+/u)
    .map(escape)
    .join(String.raw`\s+`);
  return new RegExp(`(?<![${WORD_CHAR}])${body}(?![${WORD_CHAR}])`, 'u');
}

/** Builds the check once for a kit; it returns the words of the list that `text` contains. */
export function bannedWordFinder(words: string[]): (text: string) => string[] {
  const matchers = words.map((word) => ({ word, pattern: matcher(word) }));
  return (text) => {
    const haystack = normal(text);
    return matchers.filter(({ pattern }) => pattern.test(haystack)).map(({ word }) => word);
  };
}
