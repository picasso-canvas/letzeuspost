// `writePost` (#425, §09 The tasks, Web search, Learning per brand; §22 Controls 1, 2, 3 and 7): writes one English
// post from an idea. It reads the idea, the brand's kit and lessons, the layout fields and network rules of §07, and
// the brand's latest approved posts of the same layout (at most 5, none yet is fine). It returns the post content
// (`PostContentSchema`: slides, a caption per network, sources, an image request per slide) and the list of the facts
// its slides state, each with where it came from.
//
// The prompt is ../../prompts/write-post.md, written on the product rules (../prompts/load.ts); the layout table is
// written into it and the network rules are filled from config/networks.ts, so the instructions are only text the
// product wrote. The kit, the lessons, the examples and the idea are data (§22 Controls 1), built in cache order by
// `buildPrompt`. Web search is on only for fact, stat and photo-card ideas, and the provider caps it at 5 searches.
//
// The answer is checked by plain code before it counts (§22 Controls 3), inside the call's output schema, so the
// runner retries a refused answer once and then fails the task with a plain reason (§09):
// - the post content schema, and `checkOutput` for every network of the post;
// - slides only of the idea's layout, a cover or a call to action;
// - pictures are left for `pickImages`: the model never names an asset (another brand's, say);
// - a testimonial or quote is the one the agency supplied, trimmed at most (§07; product rules: never invent a quote);
// - facts (§09 Web search): a claim about the brand is copied from one of the kit's Facts (or the agency's own idea,
//   for an offer's price or day, §07), words left out at most, never from the web or from two facts at once (#425,
//   Decision 3); a fact about the world comes from a web search, its page listed in `sources`, and never names the
//   brand; every source is cited;
// - every number in every slide's text and in every caption is part of a listed fact: one for that slide, for a slide
//   (a step's own numbers and the supplied quote's aside), and one for any slide, for a caption (#425, Decision 2);
// - each listed claim is copied from what its slide shows, and a slide or caption field that names the brand holds
//   only the numbers of claims about the brand, so a number from the web never reads as the brand's (#425, Decision 4).
//
// Those checks can't tell what a claim means: a claim cut down from a fact can still say something the fact doesn't.
// QC (§09 The tasks) reads the post for meaning before it reaches the client.
//
// Then the runner checks the answer against the pages the call's web searches returned (`checkSources`, #425,
// Decision 1): every fact's page and every source is one of them, so a page can't get its own link cited by naming it.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { networks, type Network, type NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import {
  LAYOUT_NAMES,
  POST_KINDS,
  type LayoutName,
  type Slide,
} from '../../../core/src/post/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { NETWORKS } from '../../../core/src/text/index.ts';
import { checkOutput } from '../checks/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import { line, nonBlank, normalised, type RunTask } from './shared.ts';

/** §09 Web search: the layouts whose posts may search the web. */
export const FACT_LAYOUTS = ['fact', 'stat', 'photocard'] as const satisfies readonly LayoutName[];
/** §09 Learning per brand: the 5 most recent approved posts of the same layout. */
export const MAX_EXAMPLES = 5;
/** What the model writes for a picture (and a photo credit): `pickImages` fills it from the brand's library. */
export const PICK_LATER = 'pick-later';

const MAX_FACTS = 30;
/** Slide fields whose numbers aren't claims: the name of a source, a photo's credit. */
const NOT_CLAIMS: ReadonlySet<string> = new Set(['layout', 'source', 'photoCredit']);
/** A number as written: digits in any script, with `.` or `,` between groups (`1,200`, `2.5`). */
const NUMBER = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu;
/** A link: its digits are part of an address, not a claim (a caption may link a source, §07). */
const LINK = /https?:\/\/\S+/giu;

const isFactLayout = (layout: LayoutName) =>
  (FACT_LAYOUTS as readonly LayoutName[]).includes(layout);

/** How each network counts a caption, in the words the prompt uses. */
const COUNTING: Record<Network['caption']['counting'], string> = {
  characters: 'characters',
  weighted: 'weighted characters (an emoji or a CJK character counts 2, any link 23)',
  utf16: 'UTF-16 units',
  'emoji-bytes': 'characters, each emoji counted as its bytes',
};

/** The network rules of §07, from config/networks.ts: one line per network. */
function networkRules(): string {
  return Object.entries(networks)
    .map(([id, network]) => {
      const { caption, title, hashtags, links, altText } = network;
      const rules = [
        `caption up to ${String(caption.max)} ${COUNTING[caption.counting]}`,
        ...(title === undefined
          ? []
          : [`a title field, up to ${String(title.max)} ${COUNTING[title.counting]}`]),
        hashtags === null ? 'no hashtag limit' : `at most ${String(hashtags.max)} hashtags`,
        ...(links === undefined ? [] : [`at most ${String(links.max)} links`]),
        !altText.supported
          ? 'no alt text field'
          : altText.max === null
            ? 'alt text'
            : `alt text up to ${String(altText.max)} characters`,
      ];
      return `- \`${id}\`, ${network.name}: ${rules.join('; ')}.`;
    })
    .join('\n');
}

export const writePostPrompt: TaskPrompt = parseTaskPrompt(
  'writePost',
  readFileSync(new URL('../../prompts/write-post.md', import.meta.url), 'utf8'),
  loadProductRules(),
  { networks: networkRules(), pickLater: PICK_LATER },
);

/** A quote the agency supplies for a testimonial or quote post: the words, who said them, and a line about them. */
const SuppliedQuoteSchema = z.strictObject({ text: nonBlank(1000), by: line, detail: line });

/** Layouts that carry a supplied quote, and the slide field that names who said it. */
const QUOTED = { testimonial: 'customer', quote: 'person' } as const;
const isQuoted = (layout: LayoutName): layout is keyof typeof QUOTED =>
  Object.hasOwn(QUOTED, layout);

/** The idea to write (from `planBatch`, kept or edited by the agency): untrusted, so it reaches the model as data. */
export const WritePostIdeaSchema = z
  .strictObject({
    kind: z.enum(POST_KINDS),
    layout: z.enum(LAYOUT_NAMES),
    networks: z
      .array(z.enum(NETWORKS))
      .min(1)
      .refine((names) => new Set(names).size === names.length, 'Each network once'),
    /** What the post is about, in the agency's words. */
    hook: line,
    pillar: line.optional(),
    quote: SuppliedQuoteSchema.optional(),
  })
  .refine(({ layout, quote }) => !isQuoted(layout) || quote !== undefined, {
    path: ['quote'],
    message: 'A testimonial or quote post needs the quote the agency supplied',
  });

export type WritePostIdea = z.input<typeof WritePostIdeaSchema>;

/** A fact a slide states: about the brand (from the kit's Facts) or about the world (from a page found on the web). */
const ClaimSchema = z.discriminatedUnion('about', [
  z.strictObject({ about: z.literal('brand'), slide: z.int().min(0), claim: line }),
  z.strictObject({
    about: z.literal('world'),
    slide: z.int().min(0),
    claim: line,
    url: z.url({ protocol: /^https?$/ }).max(2000),
  }),
]);

/** What the model answers: the post content, and the facts its slides state. */
export const WritePostAnswerSchema = z.strictObject({
  content: PostContentSchema,
  facts: z.array(ClaimSchema).max(MAX_FACTS),
});

export type WritePostAnswer = z.infer<typeof WritePostAnswerSchema>;

export interface WritePostInput {
  readonly scope: AiScope;
  /** The brand's kit at a saved version, and its lessons (§09 Learning per brand). */
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  /** The brand's most recent approved posts of the idea's layout, newest first: at most 5, none is fine. */
  readonly examples: readonly { readonly scope: AiScope; readonly content: PostContent }[];
  readonly idea: WritePostIdea;
}

interface KitItem {
  readonly value: unknown;
  readonly confidence: string;
}

const isItem = (value: unknown): value is KitItem =>
  typeof value === 'object' && value !== null && 'value' in value && 'confidence' in value;

/**
 * A part of the kit as the model reads it: each item's value, without where and when it was recorded (a timestamp
 * would break the cache, §09); an item the agency still has to fill in (`needs-you`) is left out.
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

const stringsOf = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringsOf);
  return [];
};

/** What the model needs of the kit to write: the brand's names, voice, facts and rules (no assets, no reviewers). */
function promptKit({ identity, voice, facts, rules }: BrandKit): unknown {
  const { name, nameBn, shortName } = identity;
  return valuesOf({ identity: { name, nameBn, shortName }, voice, facts, rules });
}

/** The brand's names, which a fact about the world never holds. */
const brandNames = ({ identity: { name, nameBn, shortName } }: BrandKit): string[] =>
  stringsOf(valuesOf([name, nameBn, shortName]));

/**
 * The kit's Facts as text, one string per fact: what a claim about the brand is copied from. A price is one fact, what
 * it's for then the amount (its check date is no claim).
 */
function kitFacts({ facts }: BrandKit): string[] {
  const { prices, ...rest } = facts;
  const priced = (prices ?? [])
    .filter(({ confidence }) => confidence !== 'needs-you')
    .map(({ value }) => `${value.what} ${value.price}`);
  return [...stringsOf(valuesOf(rest)), ...priced];
}

/** The kit's own hashtags, as a caption may use them. */
const kitHashtags = ({ voice }: BrandKit): Set<string> =>
  new Set(stringsOf(valuesOf(voice.hashtags ?? [])).map(normalised));

/** A text's words: runs of letters, their marks (Bangla vowel signs) and digits, in any script. */
const wordsOf = (text: string): string[] => normalised(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/**
 * Whether `claim` is copied from `source` (#425, Decision 3): its words, apart from any in `free`, are the source's
 * own words in the source's order, some perhaps left out. Never a word added or moved, so never a claim pieced
 * together from two facts (`shared.ts`'s `restsOn` takes any of the words of all its sources, in any order).
 */
function copiedFrom(claim: string, source: string, free: ReadonlySet<string> = new Set()): boolean {
  const words = wordsOf(claim).filter((word) => !free.has(word));
  const from = wordsOf(source);
  let next = 0;
  for (const word of words) {
    next = from.indexOf(word, next) + 1;
    if (next === 0) return false;
  }
  return words.length > 0;
}

/** Whether `text` holds `name`, as whole words. */
const mentions = (text: string, name: string) =>
  ` ${normalised(text).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')} `.includes(
    ` ${normalised(name)
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()} `,
  );

/** The numbers a text states, leaving out the digits of a link. */
const numbersOf = (text: string): string[] => text.replace(LINK, ' ').match(NUMBER) ?? [];

interface Text {
  readonly path: PropertyKey[];
  readonly text: string;
}

/** Every string in `value`, however deep (a list's items, a question's options, a meme's panels), with its path. */
function textsOf(value: unknown, path: PropertyKey[]): Text[] {
  if (typeof value === 'string') return [{ path, text: value }];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) => textsOf(entry, [...path, key]));
}

/** A slide's fields that may state a claim, each as its strings (alt text included). */
const claimFields = (slide: Slide, at: PropertyKey[]): { key: string; texts: Text[] }[] =>
  Object.entries(slide).flatMap(([key, value]) =>
    NOT_CLAIMS.has(key) ? [] : [{ key, texts: textsOf(value, [...at, key]) }],
  );

/** What a slide shows, its fields in order (no alt text): what each claim listed for it is copied from. */
const shownText = (slide: Slide): string =>
  claimFields(slide, [])
    .filter(({ key }) => key !== 'alt')
    .flatMap(({ texts }) => texts.map(({ text }) => text))
    .join('\n');

/** Whether any of `texts` names the brand. */
const namesBrand = (texts: readonly Text[], names: readonly string[]) =>
  texts.some(({ text }) => names.some((name) => mentions(text, name)));

/** The numbers of the claims about the brand among `facts`. */
const brandNumbers = (facts: WritePostAnswer['facts']): string[] =>
  facts.flatMap((fact) => (fact.about === 'brand' ? numbersOf(fact.claim) : []));

/** Every picture in a slide (an object with an asset), with the path to it. */
function picturesOf(
  value: unknown,
  path: PropertyKey[],
): { path: PropertyKey[]; picture: object }[] {
  if (typeof value !== 'object' || value === null) return [];
  if ('asset' in value) return [{ path, picture: value }];
  return Object.entries(value).flatMap(([key, entry]) => picturesOf(entry, [...path, key]));
}

interface Issue {
  readonly path: PropertyKey[];
  readonly message: string;
}

interface Call {
  readonly idea: z.infer<typeof WritePostIdeaSchema>;
  readonly kit: BrandKit;
  readonly webSearch: boolean;
  /** The numbers in the quote the agency supplied (a customer's "regular since 2021"): its words, not the model's. */
  readonly supplied: readonly string[];
  /** The brand's names, from the kit. */
  readonly names: readonly string[];
}

/** Every number in `texts` that isn't `allowed`, as an issue saying `where` it is. */
function unlisted(texts: readonly Text[], allowed: ReadonlySet<string>, where: string): Issue[] {
  return texts.flatMap(({ path, text }) =>
    numbersOf(text)
      .filter((number) => !allowed.has(number))
      .map((number) => ({ path, message: `${where}: ${number} isn't` })),
  );
}

/** The slide checks: its layout, its pictures, a supplied quote, that a fact layout states a fact, and its numbers. */
function slideIssues(slide: Slide, index: number, answer: WritePostAnswer, call: Call): Issue[] {
  const { idea } = call;
  const issues: Issue[] = [];
  const at = ['content', 'slides', index];
  if (slide.layout !== idea.layout && slide.layout !== 'cover' && slide.layout !== 'cta') {
    issues.push({
      path: [...at, 'layout'],
      message: `A ${idea.layout} post has ${idea.layout} slides, and in a carousel a cover and a call to action: not a ${slide.layout} slide`,
    });
  }

  const pictures = picturesOf(slide, at);
  const picked = 'Pictures are picked later from the brand library: write {"asset": "pick-later"}';
  for (const { path, picture } of pictures) {
    const fields = Object.entries(picture);
    if (fields.length !== 1 || fields[0]?.[1] !== PICK_LATER)
      issues.push({ path, message: picked });
  }
  if (slide.layout === 'photocard' && slide.photoCredit !== PICK_LATER) {
    issues.push({
      path: [...at, 'photoCredit'],
      message: `${picked}, and the credit as pick-later`,
    });
  }
  if (pictures.length > 0 && answer.content.imageRequests[index] === null) {
    issues.push({
      path: ['content', 'imageRequests', index],
      message: 'A slide with a picture needs an image request saying what it should show',
    });
  }

  if (slide.layout === 'testimonial' || slide.layout === 'quote') {
    const supplied = idea.quote;
    const said = slide.quote;
    const by = slide.layout === 'testimonial' ? slide.customer : slide.person;
    if (supplied === undefined || !copiedFrom(said, supplied.text)) {
      issues.push({
        path: [...at, 'quote'],
        message:
          "The quote is the agency's supplied quote, trimmed at most: no word of it may change",
      });
    }
    if (supplied === undefined || normalised(by) !== normalised(supplied.by)) {
      issues.push({
        path: [...at, QUOTED[slide.layout]],
        message: 'The quote belongs to whoever the supplied quote names',
      });
    }
  }

  if (isFactLayout(slide.layout) && !answer.facts.some((fact) => fact.slide === index)) {
    issues.push({
      path: at,
      message: `A ${slide.layout} slide states at least one fact, listed in facts`,
    });
  }

  // Decision 2: every number in the slide's text, alt text included, is part of a fact listed for this slide; a step's
  // own numbers (`n` of `of`) and the supplied quote's aren't claims. Decision 4: a field that names the brand holds
  // only the numbers of its claims about the brand, so a number from the web never reads as the brand's.
  const listed = answer.facts.filter((fact) => fact.slide === index);
  const notClaims = [
    ...Object.values(slide).flatMap((value) => (typeof value === 'number' ? [String(value)] : [])),
    ...call.supplied,
  ];
  const fields = claimFields(slide, at);
  issues.push(
    ...unlisted(
      fields.flatMap(({ texts }) => texts),
      new Set([...listed.flatMap((fact) => numbersOf(fact.claim)), ...notClaims]),
      `Every number on a ${slide.layout} slide is part of a fact listed for it, with its source`,
    ),
  );
  const aboutBrand = new Set([...brandNumbers(listed), ...notClaims]);
  for (const { texts } of fields) {
    if (!namesBrand(texts, call.names)) continue;
    issues.push(
      ...unlisted(
        texts,
        aboutBrand,
        'A slide field that names the brand holds only numbers from claims about the brand',
      ),
    );
  }
  return issues;
}

/**
 * Decision 2: every number in a caption (its text, its title, a hashtag the kit doesn't have) is part of a fact listed
 * for one of the slides: a caption states no fact the slides don't. Decision 4: a caption field that names the brand
 * holds only the numbers of the post's claims about the brand.
 */
function captionIssues(
  { content, facts }: WritePostAnswer,
  { kit, supplied, names }: Call,
): Issue[] {
  const allowed = new Set([...facts.flatMap((fact) => numbersOf(fact.claim)), ...supplied]);
  const aboutBrand = new Set([...brandNumbers(facts), ...supplied]);
  const own = kitHashtags(kit);
  return Object.entries(content.captions).flatMap(([network, caption]) => {
    const at = ['content', 'captions', network];
    const fields = Object.entries(caption).map(([key, value]) =>
      textsOf(value, [...at, key]).filter(
        ({ text }) => !(key === 'hashtags' && own.has(normalised(text))),
      ),
    );
    return [
      ...unlisted(
        fields.flat(),
        allowed,
        'Every number in a caption is part of a fact listed for the post',
      ),
      ...fields
        .filter((texts) => namesBrand(texts, names))
        .flatMap((texts) =>
          unlisted(
            texts,
            aboutBrand,
            'A caption that names the brand holds only numbers from claims about the brand',
          ),
        ),
    ];
  });
}

/** The fact checks (§09 Web search): where each fact came from, and that every source is cited. */
function factIssues(
  { content, facts }: WritePostAnswer,
  { idea, kit, webSearch, names }: Call,
): Issue[] {
  const issues: Issue[] = [];
  // Decision 3: each claim is copied from one fact (or the agency's own hook); it may name the brand anywhere.
  const known = [...kitFacts(kit), idea.hook];
  const free = new Set(names.flatMap(wordsOf));
  facts.forEach((fact, index) => {
    const at = ['facts', index];
    const slide = content.slides[fact.slide];
    if (slide === undefined) {
      issues.push({
        path: [...at, 'slide'],
        message: `The post has no slide ${String(fact.slide)}`,
      });
    } else if (!copiedFrom(fact.claim, shownText(slide), free)) {
      // Decision 4: the claim is what its slide says, so the checks on the claim are checks on the slide.
      issues.push({
        path: [...at, 'claim'],
        message: `Each fact is copied from its slide's text, words left out at most: slide ${String(fact.slide)} doesn't say "${fact.claim}"`,
      });
    }
    if (fact.about === 'brand') {
      if (!known.some((source) => copiedFrom(fact.claim, source, free))) {
        issues.push({
          path: [...at, 'claim'],
          message: `A claim about the brand is copied from one of the kit's Facts, words left out at most, and none says "${fact.claim}"`,
        });
      }
      return;
    }
    if (!webSearch) {
      issues.push({
        path: at,
        message: `Only fact, stat and photo-card posts state facts from the web, not a ${idea.layout} post`,
      });
    }
    if (!content.sources.includes(fact.url)) {
      issues.push({
        path: [...at, 'url'],
        message: `Every fact's source URL is in sources: ${fact.url} isn't`,
      });
    }
    if (names.some((name) => mentions(fact.claim, name))) {
      issues.push({
        path: [...at, 'claim'],
        message: `"${fact.claim}" is about the brand: a claim about the brand comes only from the kit's Facts, never from the web`,
      });
    }
  });
  const cited = new Set(facts.flatMap((fact) => (fact.about === 'world' ? [fact.url] : [])));
  content.sources.forEach((source, index) => {
    if (!cited.has(source)) {
      issues.push({
        path: ['content', 'sources', index],
        message: `${source} is a source no fact cites`,
      });
    }
  });
  return issues;
}

/** Everything wrong with a well-shaped answer, for the output schema to refuse it with. */
function answerIssues(answer: WritePostAnswer, call: Call): Issue[] {
  const output = call.idea.networks.flatMap((network: NetworkName) =>
    checkOutput(answer.content, call.kit, network).map(({ path, message }) => ({
      path: ['content', ...path.split('.').filter((part) => part !== '')],
      message: `${networks[network].name}: ${message}`,
    })),
  );
  return [
    ...output,
    ...answer.content.slides.flatMap((slide, index) => slideIssues(slide, index, answer, call)),
    ...captionIssues(answer, call),
    ...factIssues(answer, call),
  ];
}

/**
 * Decision 1, run by the runner after the output schema: every fact's page and every source is a page one of this
 * call's web searches returned (as the provider read them from the search results, never from the answer).
 */
function unsearched(
  { content, facts }: WritePostAnswer,
  searchedUrls: readonly string[],
): string | undefined {
  const searched = new Set(searchedUrls);
  const cited = new Set([
    ...facts.flatMap((fact) => (fact.about === 'world' ? [fact.url] : [])),
    ...content.sources,
  ]);
  const planted = [...cited].filter((url) => !searched.has(url));
  if (planted.length === 0) return undefined;
  return `Every fact's source is a page this post's web searches returned: ${planted.map((url) => `${url} isn't`).join('; ')}`;
}

/** Writes one English post from the idea; rejects with the runner's errors, or before any call on a bad input. */
export async function writePost(runTask: RunTask, input: WritePostInput): Promise<WritePostAnswer> {
  const idea = WritePostIdeaSchema.parse(input.idea);
  const { kit, kitVersion, lessons } = input.brand;
  if (idea.layout === 'meme' && kit.rules.memes?.value !== true) {
    throw new Error('writePost: the brand kit does not switch memes on');
  }
  if (input.examples.length > MAX_EXAMPLES) {
    throw new Error(`writePost: at most ${String(MAX_EXAMPLES)} approved examples`);
  }
  input.examples.forEach(({ content }, index) => {
    if (!content.slides.some((slide) => slide.layout === idea.layout)) {
      throw new Error(
        `writePost: approved example ${String(index + 1)} has no ${idea.layout} slide`,
      );
    }
  });

  const webSearch = isFactLayout(idea.layout);
  const { quote } = idea;
  const supplied =
    quote === undefined ? [] : [quote.text, quote.by, quote.detail].flatMap(numbersOf);
  const call: Call = { idea, kit, webSearch, supplied, names: brandNames(kit) };
  const output = WritePostAnswerSchema.superRefine((answer, ctx) => {
    for (const { path, message } of answerIssues(answer, call)) {
      ctx.addIssue({ code: 'custom', path, message });
    }
  });
  const built = buildPrompt(writePostPrompt, output, {
    scope: input.scope,
    brand: { scope: input.brand.scope, kitVersion, kit: promptKit(kit), lessons },
    data: input.examples.map(({ scope, content }, index) => ({
      scope,
      label: `approved example ${String(index + 1)}`,
      text: JSON.stringify({ slides: content.slides, captions: content.captions }),
    })),
    request: JSON.stringify({ language: 'en', ...idea, webSearch }),
    webSearch,
  });
  return await runTask({ ...built.definition, checkSources: unsearched }, built.input);
}
