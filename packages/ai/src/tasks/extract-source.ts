// extractSource (§09 The tasks; §06 Reading uploaded files, Reading a website; §22 Controls 1 and 2): one source (an
// uploaded file's text, or one website page's) becomes facts and voice signals. The task has no tools and a strict
// schema, and it reads the source only as untrusted data. One source per call, so the source of every fact is known
// to the code and attached by it, never taken from the model.
//
// The code checks what the model returns before anyone sees it (§22 Controls 3): a fact must quote the words of the
// source it rests on, and a price must appear in that quote. A fact whose quote isn't in the source is dropped (and
// counted), so a planted or made-up fact can't pass as one the source states. Every price is dated with the day the
// source was read: a price is only as good as its date (§06 Facts).
import { z } from 'zod';
import type { AiScope, createRunner, TaskDefinition } from '../runner.ts';
import { loadPrompt } from './prompt.ts';

/** How a task module calls the model: the runner's `runTask` (#404). */
export type RunTask = ReturnType<typeof createRunner>['runTask'];

/** Text a model or a person wrote: not blank, and bounded. */
export const nonBlank = (max: number) => z.string().max(max).regex(/\S/, 'not blank');
const line = nonBlank(500);
const word = nonBlank(60);
/** A hashtag as written, in any script (`#গল্প_ক্যাফে`): `#` and no spaces. */
export const hashtag = z.string().regex(/^#[^\s#]{1,100}$/u, 'a hashtag like #golpo');
export const language = z.enum(['en', 'bn']);
/** A source's file name or page address. */
const ref = nonBlank(2000);
const sourceKind = z.enum(['file', 'website']);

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
  text: z.string().regex(/\S/, 'a source with text in it'),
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

const LABELS = { file: 'file', website: 'website page' } as const;
const MAX_LABEL = 200;

/** For finding a quote in its source: the same characters, any spacing, any case. */
const normalised = (text: string) =>
  text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** Reads one source; see the top of this file. A source with no text, or no valid source, is refused before any call. */
export async function extractSource(
  runTask: RunTask,
  input: { readonly scope: AiScope; readonly source: SourceDocument },
): Promise<ExtractedSource> {
  const source = SourceDocumentSchema.parse(input.source);
  const output = await runTask(extractSourceTask, {
    scope: input.scope,
    data: [
      { label: `${LABELS[source.kind]} ${source.ref}`.slice(0, MAX_LABEL), text: source.text },
    ],
  });

  const text = normalised(source.text);
  const stated = output.facts.filter(({ evidence, price }) => {
    const quote = normalised(evidence);
    return text.includes(quote) && (price === null || quote.includes(normalised(price.price)));
  });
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
