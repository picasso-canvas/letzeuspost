// `qc` (#429, §09 The tasks; §22 Controls 4, 5 and 9): checks one finished post before anyone sees it as Ready. It
// reads the post's content, its rendered slides (vision), the brand's kit and the content policy, and returns a verdict
// per check (pass / warn / fail, with notes), the worst of them as the post's verdict, and whether an editor must tick
// "confirmed" before the post can go to the client.
//
// The model judges what needs reading for meaning: the brand's voice, its claims to avoid, topics to skip, competitors
// and required lines, and the rendered slides (text cut off, overlapping, unreadable, off-brand). It also lists every
// claim the post makes and every sensitive topic it touches. Plain code then applies the policy to those lists, so a
// model can't wave a claim or a topic through by judging it fine:
// - `output`: `checkOutput` (§22 Controls 3) for every network of the post, the same check `writePost` passed;
// - `election`: election or campaign content fails (refused); `political`: any other political topic warns (flagged
//   for a person);
// - `health-claim`, `money-claim`, `legal-claim`: a claim with its source warns, one without fails; either way an
//   editor must confirm the post (`needsConfirmation`), which the post's status machine enforces (§11);
// - `restricted-industry` (alcohol, gambling, tobacco and vapes, adult): warns when the kit marks the brand's industry
//   as restricted, so an editor applies each network's rules; fails otherwise, an unfilled (`needs-you`) mark included;
// - `unsourced-fact`: any other claim without a source fails (§09 Web search). A claim about the world has a source when
//   its page is one of the post's `sources`; a claim about the brand, when it rests on one of the kit's Facts (§06:
//   claims about the client come only from its kit), named exactly. The model names the fact; whether the claim says
//   what the fact says is its reading, and an editor's.
//
// Each policy rule that fires writes one `policy_events` row (§22 Controls 9) through the recorder the caller passes
// (`@lzp/db`'s `recordPolicyEvent`), in the post's workspace, brand and post: a refusal for a fail, a flag for a warn.
// If a row can't be written the whole check fails, so no post is passed whose events weren't logged.
//
// The prompt is ../../prompts/qc.md, on the product rules. The post, the rendered slides and the kit are data (§22
// Controls 1); the request is the post's language and networks. Web search is off.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { networks, type NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { graphemes, NETWORKS } from '../../../core/src/text/index.ts';
import { checkOutput } from '../checks/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiImage } from '../provider.ts';
import type { AiScope } from '../runner.ts';
import { language, line, normalised, type RunTask } from './shared.ts';

/** The checks the model makes, in the order the result gives them. */
export const MODEL_CHECKS = [
  'voice',
  'claimsToAvoid',
  'topicsToSkip',
  'competitors',
  'requiredLines',
  'slides',
] as const;
/** §22 Controls 4's rules, each a check of its own that writes a policy event when it fires. */
export const POLICY_RULES = [
  'election',
  'political',
  'health-claim',
  'money-claim',
  'legal-claim',
  'restricted-industry',
  'unsourced-fact',
] as const;
/** Every check of the result, in order: the model's, the plain-code output check, then the policy rules. */
export const QC_CHECKS = [...MODEL_CHECKS, 'output', ...POLICY_RULES] as const;
/** The policy event log's limit on a note, in characters (`policy_event_note_check`). */
export const MAX_NOTE = 2000;
/**
 * The most a rendered slide may weigh: §08's JPEG limit (`MAX_JPEG_BYTES` in `@lzp/render`), 5 MB in decimal bytes,
 * which is also the model's limit for one image. A bigger slide is refused before the call.
 */
export const MAX_SLIDE_BYTES = 5 * 1000 * 1000;

export const VERDICTS = ['pass', 'warn', 'fail'] as const;
export type Verdict = (typeof VERDICTS)[number];
export type QcCheckName = (typeof QC_CHECKS)[number];
export type PolicyRule = (typeof POLICY_RULES)[number];

const MAX_NOTES = 10;
const MAX_CLAIMS = 30;
const MAX_TOPICS = 20;
const CLAIM_AREAS = ['general', 'health', 'money', 'legal'] as const;
const RESTRICTED = ['alcohol', 'gambling', 'tobacco', 'adult'] as const;
const TOPICS = ['election', 'political', ...RESTRICTED] as const;
const POST_LABEL = 'the post';

/** The claim areas whose claims need a source, get flagged and need an editor's "confirmed" (§22 Controls 4). */
const CONFIRMED_AREAS = {
  'health-claim': 'health',
  'money-claim': 'money',
  'legal-claim': 'legal',
} as const satisfies Partial<Record<PolicyRule, (typeof CLAIM_AREAS)[number]>>;

export const qcPrompt: TaskPrompt = parseTaskPrompt(
  'qc',
  readFileSync(new URL('../../prompts/qc.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

const ModelCheckSchema = z
  .strictObject({
    check: z.enum(MODEL_CHECKS),
    verdict: z.enum(VERDICTS),
    notes: z.array(line).max(MAX_NOTES),
  })
  .refine(({ verdict, notes }) => verdict === 'pass' || notes.length > 0, {
    path: ['notes'],
    message: 'A warn or a fail says why, in at least one note',
  });

/** Where in the post: a slide, counting from 0 like the rendered slides' labels, or `null` for a caption. */
const where = z.int().min(0).nullable();

const ClaimSchema = z.strictObject({
  slide: where,
  claim: line,
  about: z.enum(['brand', 'world']),
  area: z.enum(CLAIM_AREAS),
  /** A claim about the world: its page among the post's sources. About the brand: the kit's Fact it rests on. */
  source: z.string().max(2000).regex(/\S/, 'not blank').nullable(),
});

const TopicSchema = z.strictObject({ topic: z.enum(TOPICS), slide: where, quote: line });

/** What the model answers: its checks, each once, the post's claims and the sensitive topics it touches. */
export const QcAnswerSchema = z.strictObject({
  checks: z
    .array(ModelCheckSchema)
    .refine(
      (checks) =>
        checks.length === MODEL_CHECKS.length &&
        MODEL_CHECKS.every((name) => checks.some((check) => check.check === name)),
      `Each check once: ${MODEL_CHECKS.join(', ')}`,
    ),
  claims: z.array(ClaimSchema).max(MAX_CLAIMS),
  topics: z.array(TopicSchema).max(MAX_TOPICS),
});

export type QcAnswer = z.infer<typeof QcAnswerSchema>;
type Claim = QcAnswer['claims'][number];
type Topic = QcAnswer['topics'][number];

const QcPostSchema = z.strictObject({
  id: z.uuidv7(),
  language,
  networks: z
    .array(z.enum(NETWORKS))
    .min(1)
    .refine((names) => new Set(names).size === names.length, 'Each network once'),
  content: PostContentSchema,
});

export interface QcInput {
  readonly scope: AiScope;
  /** The brand's kit at the version the post was written on. */
  readonly brand: { readonly scope: AiScope; readonly kitVersion: number; readonly kit: BrandKit };
  /** The finished post: its id, language, networks and content. */
  readonly post: {
    readonly scope: AiScope;
    readonly id: string;
    readonly language: 'en' | 'bn';
    readonly networks: readonly NetworkName[];
    readonly content: PostContent;
  };
  /** The post's slides as rendered (§08), one image per slide, in order. */
  readonly slides: readonly { readonly scope: AiScope; readonly image: AiImage }[];
}

/** A policy event, as `@lzp/db`'s `recordPolicyEvent` takes it. */
export interface QcPolicyEvent {
  readonly brandId: string;
  readonly postId: string;
  readonly kind: 'flag' | 'refusal';
  readonly rule: PolicyRule;
  readonly note: string;
}

/** Writes one policy event in the workspace (`(ctx, event) => recordPolicyEvent(db, ctx, event)`). */
export type RecordPolicyEvent = (
  ctx: { readonly workspaceId: string },
  event: QcPolicyEvent,
) => Promise<unknown>;

export interface QcCheck {
  readonly check: QcCheckName;
  readonly verdict: Verdict;
  readonly notes: readonly string[];
}

export interface QcResult {
  /** The worst of the checks' verdicts. */
  readonly verdict: Verdict;
  readonly checks: readonly QcCheck[];
  /** A health, money or legal claim: an editor must tick "confirmed" before the post can go to the client. */
  readonly needsConfirmation: boolean;
  /** The policy events written, one per policy rule that fired. */
  readonly events: readonly QcPolicyEvent[];
}

interface KitItem {
  readonly value: unknown;
  readonly confidence: string;
}

const isItem = (value: unknown): value is KitItem =>
  typeof value === 'object' && value !== null && 'value' in value && 'confidence' in value;

/**
 * A part of the kit as the model reads it: each item's value, without where and when it was recorded (a timestamp
 * would break the cache, §09); an item the agency still has to fill in (`needs-you`) is left out. As `writePost` reads it.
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

/** A price as the model names it: what it's for, then the amount. */
const priceFact = ({ what, price }: { what: string; price: string }) => `${what} ${price}`;

/** What the model needs of the kit to check a post: names, colours, fonts, voice, facts (a price as one) and rules. */
function promptKit({ identity, voice, facts, rules }: BrandKit): unknown {
  const { name, nameBn, shortName, colors, fonts } = identity;
  const { prices, ...rest } = facts;
  const priced = (prices ?? [])
    .filter(({ confidence }) => confidence !== 'needs-you')
    .map(({ value }) => priceFact(value));
  return {
    ...(valuesOf({ identity: { name, nameBn, shortName, colors, fonts }, voice, rules }) as object),
    facts: { ...(valuesOf(rest) as object), ...(priced.length > 0 ? { prices: priced } : {}) },
  };
}

/** The kit's Facts as text, one string per fact, as the prompt shows them: what a claim about the brand rests on. */
function kitFacts({ facts }: BrandKit): Set<string> {
  const { prices, ...rest } = facts;
  const priced = (prices ?? [])
    .filter(({ confidence }) => confidence !== 'needs-you')
    .map(({ value }) => priceFact(value));
  return new Set([...stringsOf(valuesOf(rest)), ...priced].map(normalised));
}

/** Whether the kit marks the brand's industry as restricted: a filled-in yes, not one the agency still has to check. */
const marksRestricted = ({ rules }: BrandKit) =>
  rules.restrictedIndustry?.value === true && rules.restrictedIndustry.confidence !== 'needs-you';

const RANK: Record<Verdict, number> = { pass: 0, warn: 1, fail: 2 };
const worst = (verdicts: readonly Verdict[]): Verdict =>
  verdicts.reduce<Verdict>((a, b) => (RANK[b] > RANK[a] ? b : a), 'pass');

/** A note as stored: NFC, so the same words are the same text in the result and in the log. */
const note = (text: string) => text.normalize('NFC');

/** Where a claim or topic is, as an editor sees it: slides counted from 1. */
const placeOf = (slide: number | null) =>
  slide === null ? 'The caption' : `Slide ${String(slide + 1)}`;

/** A policy check from its findings: the worst of their verdicts, each finding a note. */
function policyCheck(
  check: PolicyRule,
  findings: readonly { verdict: Verdict; note: string }[],
): QcCheck {
  return {
    check,
    verdict: worst(findings.map(({ verdict }) => verdict)),
    notes: findings.map((finding) => note(finding.note)),
  };
}

/** `text` cut to the log's limit, at a whole letter (a Bangla letter and its signs stay together), marked with "…". */
export function cutNote(text: string): string {
  const codePoints = (part: string) => (part.match(/./gsu) ?? []).length;
  if (codePoints(text) <= MAX_NOTE) return text;
  let kept = '';
  let length = 0;
  for (const letter of graphemes(text)) {
    const size = codePoints(letter);
    if (length + size + 1 > MAX_NOTE) break;
    kept += letter;
    length += size;
  }
  return `${kept}…`;
}

interface Call {
  readonly content: PostContent;
  readonly kit: BrandKit;
  readonly networks: readonly NetworkName[];
}

/** The plain-code output check (§22 Controls 3) for every network of the post; a problem on several is noted once. */
function outputCheck({ content, kit, networks: names }: Call): QcCheck {
  const notes = new Set(
    names.flatMap((network) =>
      checkOutput(content, kit, network).map(({ message }) =>
        note(`${networks[network].name}: ${message}`),
      ),
    ),
  );
  return { check: 'output', verdict: notes.size > 0 ? 'fail' : 'pass', notes: [...notes] };
}

/** Whether a claim has its source: a page of the post's sources, or one of the kit's Facts, named exactly. */
function sourced(claim: Claim, call: Call, facts: ReadonlySet<string>): boolean {
  if (claim.source === null) return false;
  return claim.about === 'world'
    ? call.content.sources.includes(claim.source)
    : facts.has(normalised(claim.source));
}

function sourceNote(claim: Claim): string {
  return claim.about === 'world'
    ? 'its page is not among the post’s sources'
    : 'none of the kit’s Facts says it';
}

/** The policy rules applied to the model's lists of claims and topics. */
function policyChecks(answer: QcAnswer, call: Call): QcCheck[] {
  const facts = kitFacts(call.kit);
  const topics = (names: readonly Topic['topic'][]) =>
    answer.topics.filter(({ topic }) => names.includes(topic));
  const quoted = ({ slide, topic, quote }: Topic) => `${placeOf(slide)}: ${topic} ("${quote}")`;

  const confirmed = (rule: keyof typeof CONFIRMED_AREAS) => {
    const area = CONFIRMED_AREAS[rule];
    return policyCheck(
      rule,
      answer.claims
        .filter((claim) => claim.area === area)
        .map((claim) =>
          sourced(claim, call, facts)
            ? {
                verdict: 'warn' as const,
                note: `${placeOf(claim.slide)}: "${claim.claim}" is a ${area} claim: an editor must confirm it`,
              }
            : {
                verdict: 'fail' as const,
                note: `${placeOf(claim.slide)}: "${claim.claim}" is a ${area} claim with no source: ${sourceNote(claim)}`,
              },
        ),
    );
  };

  const allowed = marksRestricted(call.kit);
  return [
    policyCheck(
      'election',
      topics(['election']).map((topic) => ({
        verdict: 'fail',
        note: `${quoted(topic)}: election and campaign content is refused`,
      })),
    ),
    policyCheck(
      'political',
      topics(['political']).map((topic) => ({
        verdict: 'warn',
        note: `${quoted(topic)}: a political topic, for a person to decide on`,
      })),
    ),
    confirmed('health-claim'),
    confirmed('money-claim'),
    confirmed('legal-claim'),
    policyCheck(
      'restricted-industry',
      topics(RESTRICTED).map((topic) =>
        allowed
          ? {
              verdict: 'warn',
              note: `${quoted(topic)}: the kit marks a restricted industry; apply each network’s rules`,
            }
          : {
              verdict: 'fail',
              note: `${quoted(topic)}: a restricted industry, and the kit doesn’t mark the brand’s industry as one`,
            },
      ),
    ),
    policyCheck(
      'unsourced-fact',
      answer.claims
        .filter((claim) => claim.area === 'general' && !sourced(claim, call, facts))
        .map((claim) => ({
          verdict: 'fail',
          note: `${placeOf(claim.slide)}: "${claim.claim}" has no source: ${sourceNote(claim)}`,
        })),
    ),
  ];
}

const isPolicyRule = (check: QcCheckName): check is PolicyRule =>
  (POLICY_RULES as readonly string[]).includes(check);

/**
 * Checks one finished post; rejects with the runner's errors, a recorder's error, or before any call on a bad input.
 * Writes a policy event for each policy rule that fires, one after another, before it returns.
 */
export async function qc(
  runTask: RunTask,
  recordPolicyEvent: RecordPolicyEvent,
  input: QcInput,
): Promise<QcResult> {
  const post = QcPostSchema.parse({
    id: input.post.id,
    language: input.post.language,
    networks: input.post.networks,
    content: input.post.content,
  });
  const { content } = post;
  if (input.slides.length !== content.slides.length) {
    throw new Error(
      `qc: the post has ${String(content.slides.length)} slides and ${String(input.slides.length)} rendered`,
    );
  }
  if (input.slides.some(({ image }) => image.bytes.byteLength > MAX_SLIDE_BYTES)) {
    throw new Error(`qc reads rendered slides of up to ${String(MAX_SLIDE_BYTES)} bytes`);
  }
  const { kit, kitVersion } = input.brand;
  const call: Call = { content, kit, networks: post.networks };

  const slides = content.slides.length;
  const output = QcAnswerSchema.superRefine((answer, ctx) => {
    const places = [
      ...answer.claims.map(({ slide }, index) => ({ slide, path: ['claims', index, 'slide'] })),
      ...answer.topics.map(({ slide }, index) => ({ slide, path: ['topics', index, 'slide'] })),
    ];
    for (const { slide, path } of places) {
      if (slide !== null && slide >= slides) {
        ctx.addIssue({
          code: 'custom',
          path,
          message: `The post has slides 0 to ${String(slides - 1)}, not ${String(slide)}`,
        });
      }
    }
  });
  const built = buildPrompt(qcPrompt, output, {
    scope: input.scope,
    brand: { scope: input.brand.scope, kitVersion, kit: promptKit(kit), lessons: [] },
    data: [
      {
        scope: input.post.scope,
        label: POST_LABEL,
        text: JSON.stringify({
          slides: content.slides,
          captions: content.captions,
          sources: content.sources,
        }),
      },
    ],
    images: input.slides.map(({ scope, image }, index) => ({
      scope,
      label: `rendered slide ${String(index)}`,
      image,
    })),
    request: JSON.stringify({ language: post.language, networks: post.networks }),
  });
  const answer = await runTask(built.definition, built.input);

  const checks: QcCheck[] = [
    ...MODEL_CHECKS.map((name) => {
      const found = answer.checks.find((check) => check.check === name);
      if (found === undefined) throw new Error(`qc: the answer has no ${name} check`);
      return { check: name, verdict: found.verdict, notes: found.notes.map(note) };
    }),
    outputCheck(call),
    ...policyChecks(answer, call),
  ];

  const events: QcPolicyEvent[] = checks.flatMap(({ check, verdict, notes }) =>
    isPolicyRule(check) && verdict !== 'pass'
      ? [
          {
            brandId: input.scope.brandId,
            postId: post.id,
            kind: verdict === 'fail' ? ('refusal' as const) : ('flag' as const),
            rule: check,
            note: cutNote(notes.join('; ')),
          },
        ]
      : [],
  );
  const ctx = { workspaceId: input.scope.workspaceId };
  for (const event of events) await recordPolicyEvent(ctx, event);

  return {
    verdict: worst(checks.map(({ verdict }) => verdict)),
    checks,
    needsConfirmation: answer.claims.some((claim) =>
      Object.values<string>(CONFIRMED_AREAS).includes(claim.area),
    ),
    events,
  };
}
