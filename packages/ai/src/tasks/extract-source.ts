// extractSource (§09 The tasks; §06 Reading uploaded files, Reading a website; §22 Controls 1 and 2): one source (an
// uploaded file's text, or one website page's) becomes facts and voice signals. The task has no tools and a strict
// schema, and it reads the source only as untrusted data. One source per call, so the source of every fact is known
// to the code and attached by it, never taken from the model. A source longer than MAX_SOURCE_CHARS is refused before
// the call (§22 Controls 8: a bound on each call's tokens).
//
// The code checks what the model returns before anyone sees it (§22 Controls 3). A fact is kept only when:
// - its evidence, the source's own words, is in the source (any spacing or case) and has at least
//   MIN_EVIDENCE_CHARS letters or digits, so a quote of a letter or two can't match any source;
// - every word of its text is a word of that evidence: the text may shorten the quote, never add to it;
// - for a price, what is priced is in the evidence, and so is the price (which has a digit), whole: not the `৳30`
//   of a `৳300`.
// Any other fact is dropped and counted. A fact the source itself states still passes, planted or not: the evidence
// goes with it, so the agency sees the words it rests on. Every price is dated with the day the source was read: a
// price is only as good as its date (§06 Facts).
import { z } from 'zod';
import type { AiScope, TaskDefinition } from '../runner.ts';
import { loadPrompt } from './prompt.ts';
import {
  givesPrice,
  hashtag,
  language,
  line,
  MAX_LABEL,
  nonBlank,
  normalised,
  ref,
  restsOn,
  SOURCE_LABELS,
  sourceKind,
  word,
  type RunTask,
} from './shared.ts';

/**
 * The most characters of one source a call reads: about 25,000 English words, a long brochure or brand guide. The
 * plan sets the upload's size (§06: a page 2 MB, a file 20 MB), not its text's; a longer text is refused, never cut.
 */
export const MAX_SOURCE_CHARS = 100_000;
/** The fewest letters or digits a fact's evidence has: a shorter quote is found in almost any source. */
export const MIN_EVIDENCE_CHARS = 3;

/** What a fact is about; the kit's Facts (§06 What a kit holds). */
export const FACT_KINDS = [
  'sells',
  'price',
  'openingHours',
  'location',
  'contact',
  'founded',
  'different',
] as const;

const priceOnlyOnPrices = ({ kind, price }: { kind: string; price: unknown }) =>
  (kind === 'price') === (price !== null);
const PRICE_RULE = 'a price fact has a price, and only a price fact has one';

const VoiceSignalsSchema = z.strictObject({
  toneWords: z.array(word).max(5),
  phrases: z.array(line).max(20),
  hashtags: z.array(hashtag).max(30),
  languages: z.array(language).max(2),
});

/** The model's answer: facts with the words they rest on, and the voice signals. */
export const ExtractSourceOutputSchema = z.strictObject({
  facts: z
    .array(
      z
        .strictObject({
          kind: z.enum(FACT_KINDS),
          text: line,
          /** The source's own words the fact rests on, copied exactly. */
          evidence: line,
          price: z.strictObject({ what: line, price: nonBlank(100) }).nullable(),
        })
        .refine(priceOnlyOnPrices, PRICE_RULE),
    )
    .max(100),
  voice: VoiceSignalsSchema,
});

export type ExtractSourceOutput = z.infer<typeof ExtractSourceOutputSchema>;

/** One source to read: a file's text (a PDF is read as text, §06) or a website page's. */
export const SourceDocumentSchema = z.strictObject({
  kind: sourceKind,
  /** The file name, or the page's address. */
  ref,
  /** The day it was uploaded or fetched, `YYYY-MM-DD`: a price read from it was checked on that day. */
  readOn: z.iso.date(),
  text: z.string().max(MAX_SOURCE_CHARS).regex(/\S/, 'a source with text in it'),
});

export type SourceDocument = z.infer<typeof SourceDocumentSchema>;

/** A fact as the kit gets it: with its source, and a price with the day it was checked. */
export const ExtractedFactSchema = z
  .strictObject({
    kind: z.enum(FACT_KINDS),
    text: line,
    evidence: line,
    source: sourceKind,
    ref,
    price: z.strictObject({ what: line, price: nonBlank(100), checkedOn: z.iso.date() }).nullable(),
  })
  .refine(priceOnlyOnPrices, PRICE_RULE);

/** What one source gave: its facts and voice signals, and how many facts were dropped as not in the source. */
export const ExtractedSourceSchema = z.strictObject({
  source: z.strictObject({ kind: sourceKind, ref, readOn: z.iso.date() }),
  facts: z.array(ExtractedFactSchema).max(100),
  voice: VoiceSignalsSchema,
  dropped: z.int().min(0),
});

export type ExtractedSource = z.infer<typeof ExtractedSourceSchema>;

const prompt = loadPrompt('extractSource');

export const extractSourceTask: TaskDefinition<ExtractSourceOutput> = {
  name: 'extractSource',
  promptVersion: prompt.version,
  instructions: prompt.text,
  output: ExtractSourceOutputSchema,
};

/** Whether a fact rests on its source; see the top of this file. */
function isStated(source: string, { text, evidence, price }: ExtractSourceOutput['facts'][number]) {
  const quote = normalised(evidence);
  const inQuote = (part: string) => quote.includes(normalised(part));
  const lettersAndDigits = evidence.match(/[\p{L}\p{M}\p{N}]/gu) ?? [];
  return (
    lettersAndDigits.length >= MIN_EVIDENCE_CHARS &&
    source.includes(quote) &&
    restsOn(text, evidence) &&
    (price === null || (inQuote(price.what) && givesPrice(evidence, price.price)))
  );
}

/** Reads one source; see the top of this file. A source that breaks SourceDocumentSchema is refused before any call. */
export async function extractSource(
  runTask: RunTask,
  input: { readonly scope: AiScope; readonly source: SourceDocument },
): Promise<ExtractedSource> {
  const source = SourceDocumentSchema.parse(input.source);
  const output = await runTask(extractSourceTask, {
    scope: input.scope,
    data: [
      {
        label: `${SOURCE_LABELS[source.kind]} ${source.ref}`.slice(0, MAX_LABEL),
        text: source.text,
      },
    ],
  });

  const text = normalised(source.text);
  const stated = output.facts.filter((fact) => isStated(text, fact));
  return {
    source: { kind: source.kind, ref: source.ref, readOn: source.readOn },
    facts: stated.map((fact) => ({
      ...fact,
      source: source.kind,
      ref: source.ref,
      price: fact.price === null ? null : { ...fact.price, checkedOn: source.readOn },
    })),
    voice: output.voice,
    dropped: output.facts.length - stated.length,
  };
}
