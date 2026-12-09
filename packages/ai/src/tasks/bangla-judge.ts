// `banglaJudge` (#430, §09 The tasks and Native Bangla; §22 Controls 1 and 3): scores a Bangla post the way a native
// editor reads it, on the rubric in ../../prompts/bangla-judge.md: naturalness, spelling and grammar, register,
// cultural fit and clarity, each 1 to 5, with notes on what to change.
//
// The post is untrusted text (§22 Controls 1): it goes in a data block, and a line in it telling the judge what score to
// give is part of the post. The answer's schema is plain code (§22 Controls 3): every criterion scored, each a whole
// number from 1 to 5, at most 10 notes, each for one criterion; a criterion below 4 has a note (the rewrite and the
// editor need to know what is wrong) and one scored 5 has none (a native editor would change nothing). The runner
// retries a refused answer once, then fails the task with a plain reason.
//
// Below 4 on any criterion (§09): a warning, and one automatic `rewrite` of the whole post, facts locked, the weak
// criteria and their notes as its instruction; then the rewrite is judged again. Still below 4: the notes on it go to
// the editor. The rewrite is never asked twice. When the rewrite's own checks refuse its answer (`AiOutputError`), the
// post stays as it was and the first judgement's notes go to the editor; any other error is the caller's.
//
// The judgement of the content returned goes with the version the caller writes (`post_version`'s `bangla_*` columns,
// @lzp/db), so the admin panel and the weekly Bangla review (M6) can read it. The notes are in English, each led by its
// criterion's name ("Register: …"), for the editor and the reviewer.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { NetworkName } from '../../../../config/networks.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import { AiOutputError, type AiScope } from '../runner.ts';
import { promptKit, unknownNetwork } from './fit-fix.ts';
import { MAX_INSTRUCTION, rewrite } from './rewrite.ts';
import { line, type RunTask } from './shared.ts';

/** The rubric's criteria (§09), in the order the result and the stored version give them. */
export const BANGLA_CRITERIA = [
  'naturalness',
  'spellingGrammar',
  'register',
  'culturalFit',
  'clarity',
] as const;
export type BanglaCriterion = (typeof BANGLA_CRITERIA)[number];

/** A score below this on any criterion is a warning and one automatic rewrite (§09). */
export const PASS_SCORE = 4;
/** The most notes one judgement gives. */
export const MAX_NOTES = 10;

/** How a criterion is named in a note, a warning and the rewrite's instruction. */
const LABELS: Readonly<Record<BanglaCriterion, string>> = {
  naturalness: 'Naturalness',
  spellingGrammar: 'Spelling and grammar',
  register: 'Register',
  culturalFit: 'Cultural fit',
  clarity: 'Clarity',
};

export const banglaJudgePrompt: TaskPrompt = parseTaskPrompt(
  'banglaJudge',
  readFileSync(new URL('../../prompts/bangla-judge.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

export interface BanglaJudgeInput {
  readonly scope: AiScope;
  /** The brand's kit at a saved version, and its lessons (§09 Learning per brand). */
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  /** The networks the post goes to: the rewrite checks its captions for each. */
  readonly networks: readonly NetworkName[];
  /** A post written in Bangla. */
  readonly content: PostContent;
}

/** One judgement of a post: what the admin panel and the weekly review read from its version. */
export interface BanglaJudgement {
  /** The version of the judge's prompt, so a score is read against the rubric that gave it. */
  readonly promptVersion: number;
  readonly scores: Readonly<Record<BanglaCriterion, number>>;
  /** The judge's notes, each led by its criterion's name ("Register: …"). */
  readonly notes: readonly string[];
}

export interface BanglaJudgeResult {
  /** The post to keep: the rewrite when there was one, the post as given otherwise. */
  readonly content: PostContent;
  /** Whether `content` is the automatic rewrite. */
  readonly rewritten: boolean;
  /** The judgement of `content`, stored with its version. */
  readonly judgement: BanglaJudgement;
  /** Every judgement, in order: the post's, then the rewrite's when there was one. */
  readonly judgements: readonly BanglaJudgement[];
  /** Why the post was below 4 and what was done, or `null` when it scored 4 or more everywhere. */
  readonly warning: string | null;
  /** The notes the editor gets: the last judgement's, when the post is still below 4; empty otherwise. */
  readonly editorNotes: readonly string[];
}

/** What banglaJudge was given can't be judged (no network, one the app doesn't know, not a post): before any call. */
export class BanglaJudgeInputError extends Error {
  override readonly name = 'BanglaJudgeInputError';
}

const score = z.int().min(1).max(5);

/** The judge's answer: a score for each criterion, and notes, each for one criterion. */
const JudgeAnswer = z
  .strictObject({
    scores: z.strictObject({
      naturalness: score,
      spellingGrammar: score,
      register: score,
      culturalFit: score,
      clarity: score,
    }),
    notes: z
      .array(z.strictObject({ criterion: z.enum(BANGLA_CRITERIA), note: line }))
      .max(MAX_NOTES),
  })
  .superRefine(({ scores, notes }, ctx) => {
    for (const criterion of BANGLA_CRITERIA) {
      const given = scores[criterion];
      const noted = notes.some((each) => each.criterion === criterion);
      if (given < PASS_SCORE && !noted) {
        ctx.addIssue({
          code: 'custom',
          path: ['notes'],
          message: `${criterion} scored ${String(given)}: give a note saying what to change`,
        });
      }
      if (given === 5 && noted) {
        ctx.addIssue({
          code: 'custom',
          path: ['notes'],
          message: `${criterion} scored 5 and has a note: a 5 has nothing to change, so give no note or a lower score`,
        });
      }
    }
  });

type JudgeAnswerValue = z.infer<typeof JudgeAnswer>;

const judgementOf = ({ scores, notes }: JudgeAnswerValue): BanglaJudgement => ({
  promptVersion: banglaJudgePrompt.version,
  scores: { ...scores },
  notes: notes.map(
    ({ criterion, note }) => `${LABELS[criterion]}: ${note.normalize('NFC').trim()}`,
  ),
});

/** The criteria a judgement scored below 4, in the rubric's order. */
const weakOf = ({ scores }: BanglaJudgement): BanglaCriterion[] =>
  BANGLA_CRITERIA.filter((criterion) => scores[criterion] < PASS_SCORE);

const scored = (judgement: BanglaJudgement, criteria: readonly BanglaCriterion[]) =>
  criteria
    .map((criterion) => `${LABELS[criterion]} ${String(judgement.scores[criterion])}/5`)
    .join(', ');

async function judge(runTask: RunTask, input: BanglaJudgeInput, content: PostContent) {
  const built = buildPrompt(banglaJudgePrompt, JudgeAnswer, {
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
        label: 'the post',
        text: JSON.stringify({ slides: content.slides, captions: content.captions }),
      },
    ],
    request: JSON.stringify({ language: 'bn', networks: input.networks }),
  });
  return judgementOf(await runTask(built.definition, built.input));
}

/**
 * The rewrite's instruction: the weak criteria with their scores, then as many of their notes as fit in the rewrite's
 * limit (`MAX_INSTRUCTION`), the last one cut short with "…" when it doesn't fit whole.
 */
function instructionFor(judgement: BanglaJudgement, weak: readonly BanglaCriterion[]): string {
  let instruction = `Make the Bangla read as a native speaker writes it. Below 4: ${weak
    .map(
      (criterion) => `${LABELS[criterion].toLowerCase()} ${String(judgement.scores[criterion])}/5`,
    )
    .join(', ')}.`;
  const labels = weak.map((criterion) => `${LABELS[criterion]}: `);
  for (const note of judgement.notes.filter((each) =>
    labels.some((label) => each.startsWith(label)),
  )) {
    const room = MAX_INSTRUCTION - instruction.length - 1;
    if (note.length <= room) {
      instruction = `${instruction}\n${note}`;
    } else {
      // A note too long for the room left is cut, so the rewrite still sees where to look.
      if (room > 40) instruction = `${instruction}\n${note.slice(0, room - 1).trimEnd()}…`;
      break;
    }
  }
  return instruction;
}

/**
 * Judges a Bangla post and, when it is below 4 on any criterion, rewrites it once and judges the rewrite (§09).
 * Rejects with the runner's errors, or with a `BanglaJudgeInputError` before any call.
 */
export async function banglaJudge(
  runTask: RunTask,
  input: BanglaJudgeInput,
): Promise<BanglaJudgeResult> {
  const unknown = unknownNetwork(input.networks);
  if (unknown !== undefined) throw new BanglaJudgeInputError(`banglaJudge: ${unknown}`);
  const parsed = PostContentSchema.safeParse(input.content);
  if (!parsed.success) {
    throw new BanglaJudgeInputError(
      `banglaJudge: the content is not a post (${parsed.error.message})`,
    );
  }
  const content = parsed.data;

  const first = await judge(runTask, input, content);
  const weak = weakOf(first);
  if (weak.length === 0) {
    return {
      content,
      rewritten: false,
      judgement: first,
      judgements: [first],
      warning: null,
      editorNotes: [],
    };
  }

  const below = `Bangla below ${String(PASS_SCORE)}: ${scored(first, weak)}`;
  let rewritten: PostContent;
  try {
    rewritten = await rewrite(runTask, {
      scope: input.scope,
      brand: input.brand,
      language: 'bn',
      networks: input.networks,
      content,
      target: 'post',
      instruction: instructionFor(first, weak),
      mayChangeFacts: false,
    });
  } catch (error) {
    if (!(error instanceof AiOutputError)) throw error;
    return {
      content,
      rewritten: false,
      judgement: first,
      judgements: [first],
      warning: `${below}; the automatic rewrite didn't pass its checks, so the post is as it was and the notes are for the editor`,
      editorNotes: first.notes,
    };
  }

  const second = await judge(runTask, input, rewritten);
  const still = weakOf(second);
  return {
    content: rewritten,
    rewritten: true,
    judgement: second,
    judgements: [first, second],
    warning:
      still.length === 0
        ? `${below}; rewritten once automatically`
        : `${below}; rewritten once automatically, still below ${String(PASS_SCORE)} (${scored(second, still)}): the notes are for the editor`,
    editorNotes: still.length === 0 ? [] : second.notes,
  };
}
