// `rewrite` (#428, §09 The tasks; §22 Controls 1 and 3): rewrites the words of one slide or of a whole post as an editor
// asked ('shorter', 'warmer', …). It changes words and nothing else: the facts a post states and the sources it cites
// stay exactly as they were, unless the editor's instruction asks for one to change (§09: "facts and sources stay").
//
// The editor's instruction is free text from a person, so it is data, never instructions (§22 Controls 1): it goes in
// its own data block, and nothing it says can unlock a fact: only the caller can, by `mayChangeFacts`, once it has seen
// the editor ask. The model answers with the slide, or the post's slides, captions and sources; plain code checks the
// answer inside the call's output schema (§22 Controls 3), so the runner retries a refused answer once and then fails
// the task with a plain reason:
// - the same structure: the slides, their layouts and fields, the networks of the captions;
// - what isn't words is untouched: pictures, a price, a stat's number, a supplied quote and its person (§07: never
//   written by the AI), the sources of a slide and of the post;
// - the same numbers and links in every text, the same language, and Bangla digits in a Bangla post;
// - `validateText` and `checkOutput` for every network of the post (a banned word, a link the brand doesn't own); a
//   problem the post had before isn't the answer's.
//
// With `mayChangeFacts` the editor's instruction asked for a fact or a source to change: the numbers, a slide's price
// and number may change, and a source, of a slide or of the post, may be removed; one is never added or swapped for
// another, since a rewrite has no web search, and a link still has to be the brand's or one of the post's sources. What
// is not a fact stays locked.
//
// The prompt is ../../prompts/rewrite.md, on the product rules. The picture requests stay as they were: they aren't
// words, and `pickImages` has already matched them.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { Slide } from '../../../core/src/post/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { parseHighlights } from '../../../core/src/text/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import {
  outputIssues,
  promptKit,
  textIssues,
  unknownNetwork,
  type Issue,
  type Language,
} from './fit-fix.ts';
import { language, type RunTask } from './shared.ts';

/** The longest instruction an editor may give. */
export const MAX_INSTRUCTION = 500;

export const rewritePrompt: TaskPrompt = parseTaskPrompt(
  'rewrite',
  readFileSync(new URL('../../prompts/rewrite.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

/** What rewrite was given can't be done (a blank instruction, a slide the post doesn't have): refused before any call. */
export class RewriteInputError extends Error {
  override readonly name = 'RewriteInputError';
}

export interface RewriteInput {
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
  readonly content: PostContent;
  /** The whole post, or one slide of it (numbered from 1). */
  readonly target: 'post' | { readonly slide: number };
  /** What the editor asked for: 'shorter', 'warmer', … (free text from a person: data, not instructions). */
  readonly instruction: string;
  /**
   * Set by the caller when the editor's instruction asks for a fact or a source to change. Off, no number, link, price
   * or source changes, whatever the instruction says.
   */
  readonly mayChangeFacts?: boolean;
}

/** The slide a rewrite of one slide returns. */
const SlideAnswer = z.strictObject({ slide: PostContentSchema.shape.slides.element });
/** What a rewrite of the post returns: its words, with the sources it was given (the image requests aren't words). */
const PostAnswer = z.strictObject({
  slides: PostContentSchema.shape.slides,
  captions: PostContentSchema.shape.captions,
  sources: PostContentSchema.shape.sources,
});

type SlideAnswerValue = z.infer<typeof SlideAnswer>;
type PostAnswerValue = z.infer<typeof PostAnswer>;

/** The fields of each layout that are words, and so the rewrite's to change; every other field stays as it is. */
const WORDS: Readonly<Record<Slide['layout'], readonly string[]>> = {
  cover: ['kicker', 'title', 'body', 'sticker', 'alt'],
  fact: ['kicker', 'title', 'body', 'alt'],
  step: ['title', 'body', 'alt'],
  list: ['title', 'items', 'alt'],
  quote: ['alt'],
  stat: ['label', 'alt'],
  question: ['kicker', 'question', 'options', 'alt'],
  offer: ['badge', 'title', 'details', 'cta', 'alt'],
  cta: ['title', 'body', 'cta', 'alt'],
  text: ['kicker', 'title', 'body', 'alt'],
  testimonial: ['alt'],
  photocard: ['headline', 'fact', 'alt'],
  meme: ['panels', 'text', 'alt'],
  beforeafter: ['beforeLabel', 'afterLabel', 'caption', 'alt'],
};

/** The fields that state a fact or cite a source: they change only when the editor's instruction asks. */
const FACTS: ReadonlySet<string> = new Set(['source', 'price', 'number']);

/** Inside a list of options or panels, these are the words; a picture there is not. */
const WORD_KEYS: ReadonlySet<string> = new Set(['text', 'label']);

/** A text of the answer, next to the text it replaces. */
interface Pair {
  readonly before: string;
  readonly after: string;
  readonly where: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Compares `after` with `before` where only words may differ: the same shape, the same pictures and numbers. Pushes the
 * texts to compare, and what changed that mustn't have.
 */
function compare(
  before: unknown,
  after: unknown,
  where: string,
  texts: Pair[],
  problems: string[],
): void {
  if (typeof before === 'string' && typeof after === 'string') {
    texts.push({ before, after, where });
  } else if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) {
      problems.push(
        `${where} has ${String(before.length)} entries: keep them, not ${String(after.length)}`,
      );
      return;
    }
    before.forEach((entry: unknown, index) => {
      compare(entry, after[index], `${where}[${String(index)}]`, texts, problems);
    });
  } else if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const was = before[key];
      const is = after[key];
      if (WORD_KEYS.has(key) && was !== undefined && is !== undefined) {
        compare(was, is, `${where}.${key}`, texts, problems);
      } else if (!isDeepStrictEqual(was, is)) {
        problems.push(`${where}.${key} must stay exactly as it is: it isn't words`);
      }
    }
  } else if (!isDeepStrictEqual(before, after)) {
    problems.push(`${where} must keep its kind of value`);
  }
}

/** What is wrong with `after` as the rewrite of slide `before`; the texts of both go to `texts`. */
function slideIssues(
  before: Slide,
  after: Slide,
  where: string,
  mayChangeFacts: boolean,
  texts: Pair[],
): string[] {
  if (before.layout !== after.layout) {
    return [`${where} must keep its layout (${before.layout}), not ${after.layout}`];
  }
  const problems: string[] = [];
  const words = WORDS[before.layout];
  const was: Record<string, unknown> = { ...before };
  const is: Record<string, unknown> = { ...after };
  for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
    const at = `${where}.${key}`;
    if (words.includes(key)) {
      if ((was[key] === undefined) !== (is[key] === undefined)) {
        problems.push(`${at} must keep being ${was[key] === undefined ? 'left out' : 'there'}`);
      } else if (was[key] !== undefined) {
        compare(was[key], is[key], at, texts, problems);
      }
    } else if (FACTS.has(key) && mayChangeFacts) {
      // An editor who asks may change a fact or take a source out, never put one in.
      if (was[key] === undefined && is[key] !== undefined) {
        problems.push(`${at} can't be added: a rewrite has nothing to cite it from`);
      } else if (key === 'source') {
        // A source is the same or gone: a different one is a source nobody supplied (principle 3).
        if (is[key] !== undefined && !isDeepStrictEqual(was[key], is[key])) {
          problems.push(`${at} can't be replaced by another source: keep it, or take it out`);
        }
      } else if (typeof was[key] === 'string' && typeof is[key] === 'string') {
        texts.push({ before: was[key], after: is[key], where: at });
      }
    } else if (!isDeepStrictEqual(was[key], is[key])) {
      problems.push(
        FACTS.has(key)
          ? `${at} is a fact or a source and must stay exactly as it is, unless the instruction asks`
          : `${at} must stay exactly as it is: it isn't words a rewrite changes`,
      );
    }
  }
  return problems;
}

/** What is wrong with the captions: each network keeps its caption, its title (if any) and its text. */
function captionIssues(
  before: PostContent['captions'],
  after: PostContent['captions'],
  texts: Pair[],
) {
  const problems: string[] = [];
  const networks = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const network of networks) {
    const was = before[network as NetworkName];
    const is = after[network as NetworkName];
    if (was === undefined || is === undefined) {
      problems.push(
        `captions must keep a caption for each network: ${network} is ${was === undefined ? 'new' : 'missing'}`,
      );
      continue;
    }
    texts.push({ before: was.text, after: is.text, where: `captions.${network}.text` });
    if ((was.title === undefined) !== (is.title === undefined)) {
      problems.push(
        `captions.${network}.title must keep being ${was.title === undefined ? 'left out' : 'there'}`,
      );
    } else if (was.title !== undefined && is.title !== undefined) {
      texts.push({ before: was.title, after: is.title, where: `captions.${network}.title` });
    }
  }
  return problems;
}

/** The sources of the post: the same, or, when facts may change, some of them. */
function sourceIssues(
  before: readonly string[],
  after: readonly string[],
  mayChangeFacts: boolean,
) {
  const added = after.filter((source) => !before.includes(source));
  const dropped = before.filter((source) => !after.includes(source));
  if (added.length > 0) {
    return [`sources can only be removed, never added: ${added.join(', ')} is new`];
  }
  if (!mayChangeFacts && (dropped.length > 0 || before.length !== after.length)) {
    return [
      `sources must stay exactly as they are, unless the instruction asks: ${dropped.join(', ') || 'their order'} was dropped`,
    ];
  }
  return [];
}

/** The text problems of every pair: the language, numbers and links, Bangla digits, `validateText`, the highlights. */
function wordIssues(texts: readonly Pair[], lang: Language, mayChangeFacts: boolean): string[] {
  return texts.flatMap(({ before, after, where }) => {
    const surface = where.startsWith('captions.') ? 'caption' : 'slide';
    const problems = textIssues(before, after, lang, where, surface, !mayChangeFacts);
    if (surface === 'slide') {
      const { segments, issues } = parseHighlights(after);
      if (issues.length > 0) problems.push(`${where} has a highlight mark that doesn't close`);
      if (segments.filter(({ highlight }) => highlight).length > 1) {
        problems.push(`${where} highlights at most one part`);
      }
    }
    return problems;
  });
}

interface Checked {
  readonly content?: PostContent;
  readonly issues: Issue[];
}

const issueOf = (path: PropertyKey[]) => (message: string) => ({ path, message });

/** The post with the answer in it, and everything wrong with the answer. */
function check(input: RewriteInput, answer: SlideAnswerValue | PostAnswerValue): Checked {
  const mayChange = input.mayChangeFacts === true;
  const texts: Pair[] = [];
  const structure: string[] = [];
  let assembled: PostContent;
  if ('slide' in answer) {
    const target = input.target;
    const at = typeof target === 'object' ? target.slide - 1 : 0;
    const before = input.content.slides[at];
    if (before === undefined) return { issues: [{ path: ['slide'], message: 'no such slide' }] };
    structure.push(
      ...slideIssues(before, answer.slide, `slide ${String(at + 1)}`, mayChange, texts),
    );
    assembled = {
      ...input.content,
      slides: input.content.slides.map((each, index) => (index === at ? answer.slide : each)),
    };
  } else {
    const was = input.content.slides;
    if (answer.slides.length !== was.length) {
      structure.push(
        `the post has ${String(was.length)} slides: keep them, not ${String(answer.slides.length)}`,
      );
    } else {
      was.forEach((before, index) => {
        const after = answer.slides[index];
        if (after === undefined) return;
        structure.push(
          ...slideIssues(before, after, `slide ${String(index + 1)}`, mayChange, texts),
        );
      });
    }
    structure.push(...captionIssues(input.content.captions, answer.captions, texts));
    structure.push(...sourceIssues(input.content.sources, answer.sources, mayChange));
    assembled = {
      ...input.content,
      slides: answer.slides,
      captions: answer.captions,
      sources: answer.sources,
    };
  }
  const issues = [...structure, ...wordIssues(texts, input.language, mayChange)].map(issueOf([]));
  // A post that isn't the same shape has nothing to compare for banned words and links.
  if (structure.length > 0) return { issues };
  const parsed = PostContentSchema.safeParse(assembled);
  return {
    content: parsed.success ? parsed.data : undefined,
    issues: [...issues, ...outputIssues(input.content, assembled, input.brand.kit, input.networks)],
  };
}

/**
 * Rewrites a slide or the post as the editor's instruction asks; rejects with the runner's errors, or with a
 * `RewriteInputError` before any call (a blank or too long instruction, a slide the post doesn't have).
 */
export async function rewrite(runTask: RunTask, input: RewriteInput): Promise<PostContent> {
  const written = language.safeParse(input.language);
  if (!written.success) throw new RewriteInputError('rewrite: the post’s language is en or bn');
  const instruction = input.instruction.trim();
  if (instruction === '' || instruction.length > MAX_INSTRUCTION) {
    throw new RewriteInputError(
      `rewrite: the instruction is 1 to ${String(MAX_INSTRUCTION)} characters, not ${String(instruction.length)}`,
    );
  }
  const unknown = unknownNetwork(input.networks);
  if (unknown !== undefined) throw new RewriteInputError(`rewrite: ${unknown}`);
  const { target } = input;
  if (target !== 'post') {
    if (!Number.isInteger(target.slide) || target.slide < 1) {
      throw new RewriteInputError('rewrite: the slides are numbered from 1');
    }
    if (input.content.slides[target.slide - 1] === undefined) {
      throw new RewriteInputError(`rewrite: the post has no slide ${String(target.slide)}`);
    }
  }

  const asked: z.ZodType<SlideAnswerValue | PostAnswerValue> =
    target === 'post' ? PostAnswer : SlideAnswer;
  const output = asked.superRefine((answer, ctx) => {
    for (const { path, message } of check(input, answer).issues) {
      ctx.addIssue({ code: 'custom', path, message });
    }
  });
  const shown =
    target === 'post'
      ? {
          label: 'post',
          text: JSON.stringify({
            slides: input.content.slides,
            captions: input.content.captions,
            sources: input.content.sources,
          }),
        }
      : {
          label: `slide ${String(target.slide)}`,
          text: JSON.stringify(input.content.slides[target.slide - 1]),
        };
  const built = buildPrompt(rewritePrompt, output, {
    scope: input.scope,
    brand: {
      scope: input.brand.scope,
      kitVersion: input.brand.kitVersion,
      kit: promptKit(input.brand.kit),
      lessons: input.brand.lessons,
    },
    data: [
      { scope: input.scope, label: "editor's instruction", text: instruction },
      { scope: input.scope, ...shown },
    ],
    request: JSON.stringify({
      language: written.data,
      target,
      mayChangeFacts: input.mayChangeFacts === true,
    }),
  });
  const answer = await runTask(built.definition, built.input);
  const { content } = check(input, answer);
  if (content === undefined) throw new Error('rewrite: the checked answer made no post');
  return content;
}
