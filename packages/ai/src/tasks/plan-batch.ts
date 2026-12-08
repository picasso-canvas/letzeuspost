// `planBatch` (#424, §09 The tasks and How a batch runs, §01 J1 and J4; §22 Controls 1, 3 and 7): given a brand, a
// period of up to a month and the editor's settings, the model proposes the batch's ideas: for each, its day, kind,
// layout, pillar, hook, networks and languages, and the holiday it marks. The agency keeps, edits or drops them; then
// `writePost` writes each kept idea (not this task).
//
// What reaches the model (§22 Controls 1): the kit's values in the brand block; the brand's J4 holidays for the period,
// its recent posts and the editor's notes, each in its own labelled data block; and the request. Recent posts and notes
// are text people or models wrote, so they are data like any other: a line in them that asks for something else can't
// change the instructions, and the answer is a strict schema checked here (§22 Controls 3).
//
// What is checked in plain code:
// - before any call: the period (a real one, at most 31 days), posts per week, networks and languages; holidays inside
//   the period; every recent post of the call's workspace and brand (§22 Controls 7); and the size of what goes in;
// - in the output schema (a refused answer is retried once by the runner, then fails): exactly the asked number of
//   ideas, each dated inside the period, a layout a plan may offer, a kind each of its networks takes, networks and
//   languages the editor picked, a pillar of the kit, a holiday of the list on its own day, a hook that repeats neither
//   another idea nor a recent post and states no number the kit's facts or the notes don't give (`writePost` reads a
//   hook as the agency's words, so an invented price there would reach a post), and a holiday offered as an idea when
//   the period has one.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { networks, type Network, type NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import { checkPeriod, isDay } from '../../../core/src/holidays/dates.ts';
import type { Holiday, Period } from '../../../core/src/holidays/index.ts';
import { POST_KINDS, type LayoutName } from '../../../core/src/post/index.ts';
import { NETWORKS } from '../../../core/src/text/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import { language, line, normalised as spacedOut, type RunTask } from './shared.ts';

/**
 * The layouts a plan offers. Not `cover` or `cta` (a carousel's first and last slides), not `quote` or `testimonial`
 * (they need a quote the agency supplies, which a plan doesn't have), and not `photocard`, `meme` or `beforeafter`
 * (after launch, behind their feature switches, §09).
 */
export const PLAN_LAYOUTS = [
  'fact',
  'step',
  'list',
  'stat',
  'question',
  'offer',
  'text',
] as const satisfies readonly LayoutName[];

/** A batch plans a week or a month (§01 J1). */
export const MAX_PERIOD_DAYS = 31;
/** Two posts a day; the editor picks fewer (§01 J1: "posts per week"). */
export const MAX_POSTS_PER_WEEK = 14;
/** The brand's latest posts a prompt holds, to avoid repeats (§22: a prompt's size is its cost). */
export const MAX_RECENT_POSTS = 30;
export const MAX_NOTES_CHARS = 2000;
/** A recent post's hook as the prompt holds it. */
const MAX_HOOK_CHARS = 500;

type PostKind = (typeof POST_KINDS)[number];
type Language = z.infer<typeof language>;

/** Whether a network takes a kind of post (config/networks.ts, §07). */
function takes(network: Network, kind: PostKind): boolean {
  switch (kind) {
    case 'story':
      return network.sizes.story !== null;
    case 'textOnly':
      return network.textOnly;
    case 'document':
      return network.document !== undefined;
    default:
      return true;
  }
}

/** The kinds each network takes, from config/networks.ts: one line per network. */
const networkKinds = (): string =>
  Object.entries(networks)
    .map(([id, network]) => {
      const kinds = POST_KINDS.filter((kind) => takes(network, kind));
      return `  - \`${id}\`, ${network.name}: ${kinds.join(', ')}.`;
    })
    .join('\n');

export const planBatchPrompt: TaskPrompt = parseTaskPrompt(
  'planBatch',
  readFileSync(new URL('../../prompts/plan-batch.md', import.meta.url), 'utf8'),
  loadProductRules(),
  { networks: networkKinds() },
);

/** One of the brand's latest posts, as the caller reads it: what it was about, never its content. */
export interface RecentPost {
  /** The workspace and brand it belongs to: it goes only into a call of the same ones. */
  readonly scope: AiScope;
  /** The day it went out (or is planned), `YYYY-MM-DD`. */
  readonly date: string;
  readonly layout: LayoutName;
  readonly hook: string;
}

export interface PlanBatchInput {
  readonly scope: AiScope;
  /** The brand's kit at a saved version, and its lessons (§09 Learning per brand). */
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  /** The days to plan, both ends included. */
  readonly period: Period;
  readonly postsPerWeek: number;
  /** The networks the editor picked for the batch. */
  readonly networks: readonly NetworkName[];
  readonly languages: readonly Language[];
  /** The brand's J4 days in the period (`holidaysFor`), the ones switched off left out. */
  readonly holidays: readonly Holiday[];
  /** The brand's latest posts, newest first: none is fine. */
  readonly recentPosts: readonly RecentPost[];
  /** What the editor wants of this batch, in their words; `null` or blank for none. */
  readonly notes: string | null;
}

const IdeaSchema = z.strictObject({
  date: z.string().refine(isDay, 'A day that exists, as YYYY-MM-DD'),
  kind: z.enum(POST_KINDS),
  layout: z.enum(PLAN_LAYOUTS),
  pillar: line.nullable(),
  hook: line,
  networks: z.array(z.enum(NETWORKS)).min(1),
  languages: z.array(language).min(1).max(2),
  holiday: z.string().max(200).nullable(),
});

const PlanSchema = z.strictObject({ ideas: z.array(IdeaSchema) });

export type PlanBatchAnswer = z.infer<typeof PlanSchema>;

const HOLIDAYS_LABEL = 'holidays';
const RECENT_POSTS_LABEL = 'recent posts';
const NOTES_LABEL = "editor's notes";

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

/** The kit's facts' values; a price is what it's for and the amount (its check date is for the agency). */
const factsOf = ({ facts }: BrandKit): object => ({
  ...(valuesOf({ ...facts, prices: undefined }) as object),
  prices: (facts.prices ?? [])
    .filter(({ confidence }) => confidence !== 'needs-you')
    .map(({ value }) => ({ what: value.what, price: value.price })),
});

/**
 * What planning needs of the kit: the brand's names, its voice and pillars, its facts and its rules (no look, no
 * contacts of its people, no publishing settings).
 */
function promptKit(kit: BrandKit): unknown {
  const { identity, voice, rules } = kit;
  return {
    ...(valuesOf({
      identity: { name: identity.name, nameBn: identity.nameBn, shortName: identity.shortName },
      voice: {
        toneWords: voice.toneWords,
        audience: voice.audience,
        pillars: voice.pillars,
        wordsToAvoid: voice.wordsToAvoid,
        mainLanguage: voice.mainLanguage,
      },
      rules: {
        claimsToAvoid: rules.claimsToAvoid,
        restrictedIndustry: rules.restrictedIndustry,
        topicsToSkip: rules.topicsToSkip,
      },
    }) as object),
    facts: factsOf(kit),
  };
}

/** A text as compared for repeats: the same characters, any spacing, any case, no invisible format characters. */
const normalised = (text: string) => spacedOut(text.replace(/\p{Cf}/gu, ''));

/** A number as written: digits in any script, with `.` or `,` between groups (`1,200`, `৪০`). */
const NUMBER = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu;
const BANGLA_DIGITS = '০১২৩৪৫৬৭৮৯';

/** The numbers in a text, in Latin digits, without group commas or leading zeros: `০৪০` and `40` are one number. */
const numbersIn = (text: string): string[] =>
  (text.match(NUMBER) ?? []).map((number) =>
    number
      .replace(/[০-৯]/gu, (digit) => String(BANGLA_DIGITS.indexOf(digit)))
      .replaceAll(',', '')
      .replace(/^0+(?=\d)/, ''),
  );

/** Days from `from` to `to`, both counted. */
const daysIn = ({ from, to }: Period): number =>
  (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

/** How many ideas a batch has: posts per week over the period's days, rounded, at least one. */
const ideasFor = (period: Period, postsPerWeek: number): number =>
  Math.max(1, Math.round((postsPerWeek * daysIn(period)) / 7));

const sameScope = (a: AiScope, b: AiScope) =>
  a.workspaceId === b.workspaceId && a.brandId === b.brandId;

const isUnique = (values: readonly string[]) => new Set(values).size === values.length;

/** Refuses settings a batch can't be planned from, before any model call. */
function checkInput(input: PlanBatchInput): void {
  const { scope, period, postsPerWeek, holidays, recentPosts, notes } = input;
  checkPeriod(period);
  if (daysIn(period) > MAX_PERIOD_DAYS) {
    throw new RangeError(
      `planBatch: a period is at most ${String(MAX_PERIOD_DAYS)} days, and ${period.from} to ${period.to} is longer`,
    );
  }
  if (!Number.isInteger(postsPerWeek) || postsPerWeek < 1 || postsPerWeek > MAX_POSTS_PER_WEEK) {
    throw new RangeError(
      `planBatch: posts per week is a whole number from 1 to ${String(MAX_POSTS_PER_WEEK)}, not ${String(postsPerWeek)}`,
    );
  }
  if (
    input.networks.length === 0 ||
    !isUnique(input.networks) ||
    !input.networks.every((name) => Object.hasOwn(networks, name))
  ) {
    throw new RangeError('planBatch: pick one network or more, each once');
  }
  if (
    input.languages.length === 0 ||
    !isUnique(input.languages) ||
    !input.languages.every((name) => language.safeParse(name).success)
  ) {
    throw new RangeError('planBatch: pick one language or both, each once');
  }
  holidays.forEach((day, index) => {
    if (!isDay(day.date) || day.date < period.from || day.date > period.to) {
      throw new RangeError(`planBatch: holiday ${String(index + 1)} isn't inside the period`);
    }
  });
  if (!isUnique(holidays.map(({ id }) => id))) {
    throw new RangeError('planBatch: each holiday once');
  }
  if (recentPosts.length > MAX_RECENT_POSTS) {
    throw new RangeError(
      `planBatch: at most ${String(MAX_RECENT_POSTS)} recent posts go into a plan, and ${String(recentPosts.length)} came`,
    );
  }
  recentPosts.forEach((post, index) => {
    if (!sameScope(post.scope, scope)) {
      throw new Error(
        `planBatch: recent post ${String(index + 1)} is from another brand or workspace`,
      );
    }
    if (post.hook.length > MAX_HOOK_CHARS) {
      throw new RangeError(
        `planBatch: recent post ${String(index + 1)}'s hook is longer than ${String(MAX_HOOK_CHARS)} characters`,
      );
    }
  });
  if (notes !== null && notes.length > MAX_NOTES_CHARS) {
    throw new RangeError(
      `planBatch: the editor's notes are at most ${String(MAX_NOTES_CHARS)} characters`,
    );
  }
}

/** What this call's answer may say: its settings, the kit's pillars and numbers, the holidays and recent hooks. */
interface Bounds {
  readonly period: Period;
  readonly count: number;
  readonly networks: ReadonlySet<string>;
  readonly languages: ReadonlySet<string>;
  readonly pillars: ReadonlySet<string>;
  readonly holidays: ReadonlyMap<string, Holiday>;
  readonly recentHooks: ReadonlySet<string>;
  /** Numbers a hook may state: the kit's facts', the brand's names', the notes'. */
  readonly numbers: ReadonlySet<string>;
}

function boundsOf(input: PlanBatchInput, count: number): Bounds {
  const { kit } = input.brand;
  const { identity } = kit;
  const sources = [
    ...stringsOf(factsOf(kit)),
    ...stringsOf(valuesOf([identity.name, identity.nameBn, identity.shortName])),
    input.notes ?? '',
  ];
  return {
    period: input.period,
    count,
    networks: new Set(input.networks),
    languages: new Set(input.languages),
    pillars: new Set(stringsOf(valuesOf(kit.voice.pillars ?? [])).map(normalised)),
    holidays: new Map(input.holidays.map((day) => [day.id, day])),
    recentHooks: new Set(input.recentPosts.map(({ hook }) => normalised(hook))),
    numbers: new Set(sources.flatMap(numbersIn)),
  };
}

type Idea = PlanBatchAnswer['ideas'][number];
type Issue = readonly [field: keyof Idea, message: string];

/** What is wrong with one idea, apart from repeats. */
function ideaIssues(idea: Idea, bounds: Bounds): Issue[] {
  const issues: Issue[] = [];
  const { period } = bounds;
  if (idea.date < period.from || idea.date > period.to) {
    issues.push(['date', `A day inside the period, ${period.from} to ${period.to}`]);
  }
  if (!isUnique(idea.networks) || idea.networks.some((name) => !bounds.networks.has(name))) {
    issues.push([
      'networks',
      `Networks the editor picked, each once: ${[...bounds.networks].join(', ')}`,
    ]);
  }
  if (!isUnique(idea.languages) || idea.languages.some((name) => !bounds.languages.has(name))) {
    issues.push([
      'languages',
      `Languages the editor picked, each once: ${[...bounds.languages].join(', ')}`,
    ]);
  }
  if (idea.pillar !== null && !bounds.pillars.has(normalised(idea.pillar))) {
    issues.push([
      'pillar',
      bounds.pillars.size === 0
        ? 'The brand has no pillars: null'
        : "One of the kit's pillars, copied exactly, or null",
    ]);
  }
  const refusing = idea.networks.filter((name) => !takes(networks[name], idea.kind));
  if (refusing.length > 0) {
    issues.push(['kind', `${refusing.join(' and ')} take no ${idea.kind} post`]);
  }
  if (idea.kind === 'question' && idea.layout !== 'question') {
    issues.push(['layout', 'A question post uses the question layout']);
  }
  const marked = idea.holiday === null ? undefined : bounds.holidays.get(idea.holiday);
  if (idea.holiday !== null && marked === undefined) {
    issues.push(['holiday', 'The id of a holiday in the list, copied exactly, or null']);
  }
  if (marked !== undefined && marked.date !== idea.date) {
    issues.push(['date', `An idea that marks ${marked.name} is dated on its day, ${marked.date}`]);
  }
  // The idea's own day (`16 December`) and the name of the holiday it marks are no invented numbers.
  const free = new Set(numbersIn(`${idea.date} ${marked?.name ?? ''} ${marked?.nameBn ?? ''}`));
  const invented = numbersIn(idea.hook).filter(
    (number) => !bounds.numbers.has(number) && !free.has(number),
  );
  if (invented.length > 0) {
    issues.push([
      'hook',
      `A hook states only numbers of the kit's facts or the editor's notes: not ${invented.join(', ')}`,
    ]);
  }
  return issues;
}

/** The output schema for one call: the answer's shape, and what it may say given this call's settings and data. */
function answerSchema(bounds: Bounds): z.ZodType<PlanBatchAnswer> {
  return PlanSchema.superRefine(({ ideas }, ctx) => {
    const issue = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    if (ideas.length !== bounds.count) {
      issue(['ideas'], `Exactly ${String(bounds.count)} ideas, not ${String(ideas.length)}`);
    }
    if (bounds.holidays.size > 0 && ideas.every(({ holiday }) => holiday === null)) {
      issue(['ideas'], 'At least one idea marks a holiday of the list, on its day');
    }
    const hooks = new Set<string>();
    ideas.forEach((idea, at) => {
      for (const [field, message] of ideaIssues(idea, bounds)) issue(['ideas', at, field], message);
      const hook = normalised(idea.hook);
      if (bounds.recentHooks.has(hook)) {
        issue(['ideas', at, 'hook'], 'A hook that repeats none of the recent posts');
      } else if (hooks.has(hook)) {
        issue(['ideas', at, 'hook'], 'A hook that repeats no other idea');
      }
      hooks.add(hook);
    });
  });
}

/**
 * Plans a batch: the ideas for `input.period`, posts per week × its days ÷ 7 of them. Rejects with the runner's errors,
 * or before any call when the settings can't be planned from or a recent post isn't of the call's workspace and brand.
 */
export async function planBatch(runTask: RunTask, input: PlanBatchInput): Promise<PlanBatchAnswer> {
  checkInput(input);
  const { scope, brand, period, postsPerWeek, holidays, recentPosts, notes } = input;
  const count = ideasFor(period, postsPerWeek);

  const data = [
    ...(holidays.length === 0
      ? []
      : [
          {
            scope,
            label: HOLIDAYS_LABEL,
            text: JSON.stringify(
              holidays.map(({ id, date, name, nameBn, kind }) => ({
                id,
                date,
                name,
                nameBn,
                kind,
              })),
            ),
          },
        ]),
    ...(recentPosts.length === 0
      ? []
      : [
          {
            scope,
            label: RECENT_POSTS_LABEL,
            text: JSON.stringify(
              recentPosts.map(({ date, layout, hook }) => ({ date, layout, hook })),
            ),
          },
        ]),
    ...(notes === null || notes.trim() === '' ? [] : [{ scope, label: NOTES_LABEL, text: notes }]),
  ];

  const built = buildPrompt(planBatchPrompt, answerSchema(boundsOf(input, count)), {
    scope,
    brand: {
      scope: brand.scope,
      kitVersion: brand.kitVersion,
      kit: promptKit(brand.kit),
      lessons: brand.lessons,
    },
    data,
    request: JSON.stringify({
      period: { from: period.from, to: period.to },
      postsPerWeek,
      ideas: count,
      networks: input.networks,
      languages: input.languages,
    }),
  });
  return await runTask(built.definition, built.input);
}
