// The Generate feature's journey (§19 Features, §09 How a batch runs, Cost, Done when; §22 Controls 2 and 7): an
// agency asks for two weeks of posts in English and Bangla, Claude plans the ideas, and every idea becomes a linked
// EN + BN pair, each written natively in its own language, never translated from the other, that goes through picking
// images, QC and (for Bangla) the Bangla judge to Ready. Every AI call is recorded in the brand's workspace.
//
// It is the feature's first task (#420): the provider, the runner and the model config exist, but the `planBatch`,
// `writePost`, `pickImages`, `qc` and `banglaJudge` tasks and the `generateBatch` step that chains them don't yet. So it
// is marked as an expected failure (`it.fails`, Vitest's `test.fail()`): CI stays green while it fails, and goes red
// the day it passes with the mark still on. The feature's last task (the end-to-end task) takes the mark off.
//
// What it calls that doesn't exist yet is `@lzp/ai`'s `generateBatch`, loaded at the point of use so the test fails
// there with a clear message. That failure (`NoGenerateBatchYet`) is the only one the mark accepts: any other, such as a
// bad migration or a database that isn't there, makes the test return and the mark turn it red (#495 Argus F1). A
// later task may change the call to follow its real API (the worker's jobs, the post rows and their status machine),
// and the recorded answers below to each task's output schema and prompt version, but never weaken an assertion.
//
// Runs only in `pnpm check:services` and CI's `services` job (the `.int.test.ts` name; Postgres comes from
// docker/compose.yml). Every workspace, person and row here is this run's (`run`), as in data.int.test.ts. The model is
// the mock: no network call (§09 Development and tests).
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../config/env.ts';
import { plans } from '../../config/plans.ts';
import {
  createRunner,
  mockProvider,
  type AiFixture,
  type AiResponse,
  type AiScope,
} from '../../packages/ai/src/index.ts';
import { fullKit } from '../../packages/core/src/brand/test-fixtures.ts';
import {
  BrandKitSchema,
  PostSchema,
  type BrandKit,
  type Post,
} from '../../packages/core/src/index.ts';
import { canAddBrand } from '../../packages/core/src/quotas/index.ts';
import {
  brandKits,
  createDb,
  member,
  migrate,
  recordAiUsage,
  workspace,
  type Db,
  type WorkspaceCtx,
} from '../../packages/db/src/index.ts';

/** A result row: the columns by name. */
type Row = Record<string, string | boolean | undefined>;

/** A query as text: each `${value}` becomes a quoted SQL literal (every value is one this test made). */
function text(strings: TemplateStringsArray, ...values: string[]): string {
  let query = '';
  strings.forEach((part, i) => {
    query += part;
    const value = values[i];
    if (value !== undefined) query += `'${value.replaceAll("'", "''")}'`;
  });
  return query;
}

/** What the agency asks for (§04 J1): a period, posts per week, networks and languages. */
interface Brief {
  readonly from: string;
  readonly to: string;
  readonly postsPerWeek: number;
  readonly networks: readonly string[];
  readonly languages: readonly ('en' | 'bn')[];
}

/** A post the batch made: one language of one idea, linked to the other language's post. */
interface GeneratedPost {
  readonly id: string;
  readonly idea: string;
  readonly language: 'en' | 'bn';
  readonly linkedPostId: string | null;
  /** §09: Ready, or Needs a fix with the reason. */
  readonly status: string;
  readonly content: Post;
}

/** The step the feature's later tasks add to `@lzp/ai` (named here as the journey expects it). */
interface GenerateApi {
  /**
   * Plans the batch (`planBatch`), then for each idea writes the EN and the BN post (`writePost`, each in its own
   * language), picks images (`pickImages`), checks them (`qc`, and `banglaJudge` for Bangla) and marks each Ready.
   */
  generateBatch: (
    runner: ReturnType<typeof createRunner>,
    input: { scope: AiScope; kit: BrandKit; brief: Brief },
  ) => Promise<{ readonly posts: readonly GeneratedPost[] }>;
}

/** The one failure the `it.fails` mark expects: `@lzp/ai` has no `generateBatch` yet. */
class NoGenerateBatchYet extends Error {
  constructor() {
    super(
      '@lzp/ai has no generateBatch yet: the planBatch, writePost, pickImages, qc and banglaJudge tasks of the Generate feature add it',
    );
    this.name = 'NoGenerateBatchYet';
  }
}

async function loadGenerateApi(): Promise<GenerateApi> {
  const exports = (await import('../../packages/ai/src/index.ts')) as Record<string, unknown>;
  if (typeof exports['generateBatch'] !== 'function') throw new NoGenerateBatchYet();
  return exports as unknown as GenerateApi;
}

/**
 * Runs the journey and lets only the expected failure through (#495 Argus F1): any other one (a bad migration, the
 * database down, a broken cleanup, or an assertion once `generateBatch` exists) is logged and the test returns, so the
 * `it.fails` mark turns it red instead of counting it as the failure it expects.
 */
async function onlyNoGenerateBatchYet(journey: () => Promise<void>): Promise<void> {
  try {
    await journey();
  } catch (error) {
    if (error instanceof NoGenerateBatchYet) throw error;
    console.error('the Generate journey failed, but not for want of generateBatch:', error);
  }
}

/** A workspace and one member (an editor), made by the owner role as data.int.test.ts makes its Owners. */
async function seedWorkspace(
  owner: Db,
  label: string,
  run: string,
): Promise<{ workspaceId: string; userId: string }> {
  const workspaceId = randomUUIDv7();
  const userId = await owner.forWorkspace({ workspaceId }).transaction(async (tx) => {
    const { rows } = await tx.execute<Row>(
      text`insert into "user" (name, email) values (${`Member ${label} ${run}`}, ${`member-${label}-${run}@journey.invalid`}) returning id`,
    );
    const id = String(rows[0]?.id);
    await tx.insert(workspace).values({
      id: workspaceId,
      name: `Generate journey ${label} ${run}`,
      slug: `generate-journey-${label}-${run}`,
    });
    await tx.insert(member).values({ workspaceId, userId: id, role: 'editor' });
    return id;
  });
  return { workspaceId, userId };
}

/** Two weeks, 3 posts a week, in English and Bangla: 6 ideas, 12 posts. */
const brief: Brief = {
  from: '2026-12-14',
  to: '2026-12-27',
  postsPerWeek: 3,
  networks: ['instagram', 'facebook'],
  languages: ['en', 'bn'],
};
const IDEAS = 6;

const usage = { inputTokens: 2_400, outputTokens: 900, cachedTokens: 6_000, cacheWriteTokens: 0 };
const answers = (task: AiFixture['task'], outputs: readonly unknown[]): AiFixture => ({
  task,
  promptVersion: 1,
  responses: outputs.map((output): AiResponse => ({ output, usage })),
});

/** Each idea's headline, in each language: written for that language, never one translated from the other. */
const headlines: readonly { en: string; bn: string }[] = [
  { en: 'Pitha week is back', bn: 'ফিরে এল পিঠা সপ্তাহ' },
  { en: 'Our winter menu', bn: 'শীতের নতুন মেনু' },
  { en: 'Meet our head cook', bn: 'আমাদের রাঁধুনির গল্প' },
  { en: 'Lunch for two, ৳450', bn: 'দুজনের দুপুরের খাবার ৳৪৫০' },
  { en: 'Which pitha do you love?', bn: 'কোন পিঠা আপনার প্রিয়?' },
  { en: 'Open late on Friday', bn: 'শুক্রবার রাত পর্যন্ত খোলা' },
];

/**
 * The recorded answers. The shapes are a guess at the tasks' output schemas; the task that builds each one may change
 * them (and the prompt versions). The mock replays each task's answers in the order of the calls.
 */
const fixtures: AiFixture[] = [
  answers('planBatch', [
    {
      ideas: headlines.map(({ en }, index) => ({
        date: `2026-12-${String(14 + index * 2)}`,
        kind: 'single',
        layout: 'cover',
        pillar: 'food',
        hook: en,
        networks: brief.networks,
        languages: brief.languages,
      })),
    },
  ]),
  answers(
    'writePost',
    headlines.flatMap(({ en, bn }) =>
      [en, bn].map((title) => ({
        slides: [{ layout: 'cover', title, alt: title }],
        captions: { instagram: { text: title }, facebook: { text: title } },
        sources: [],
      })),
    ),
  ),
  answers(
    'pickImages',
    Array.from({ length: IDEAS * 2 }, () => ({ slides: [{ typeOnly: true }] })),
  ),
  answers(
    'qc',
    Array.from({ length: IDEAS * 2 }, () => ({ verdict: 'pass', checks: [] })),
  ),
  answers(
    'banglaJudge',
    Array.from({ length: IDEAS }, () => ({
      scores: { naturalness: 5, spelling: 5, grammar: 5, register: 5, culturalFit: 5, clarity: 5 },
      notes: [],
    })),
  ),
];

const writtenHeadlines = headlines.flatMap(({ en, bn }) => [en, bn]);

describe('the Generate feature: a 12-post EN + BN batch goes from plan to Ready', () => {
  it.fails(
    'plans 6 ideas, writes each natively in English and Bangla, checks every post to Ready, and records every call',
    { timeout: 60_000 },
    () =>
      onlyNoGenerateBatchYet(async () => {
        const env = loadEnv('migrate');
        const run = randomUUID();
        const cleanups: (() => Promise<void>)[] = [];
        try {
          await migrate(env.DATABASE_OWNER_URL);
          const db = createDb(loadEnv('worker').DATABASE_URL);
          cleanups.push(() => db.close());
          const ownerDb = createDb(env.DATABASE_OWNER_URL);
          cleanups.push(() => ownerDb.close());

          // Two workspaces, each with a member.
          const a = await seedWorkspace(ownerDb, 'a', run);
          const b = await seedWorkspace(ownerDb, 'b', run);
          const ctxA = { workspaceId: a.workspaceId };
          const ctxB = { workspaceId: b.workspaceId };
          cleanups.push(async () => {
            // Deleting a workspace removes its brands and its ai_usage rows.
            const clean = (ctx: WorkspaceCtx, query: string) =>
              ownerDb.forWorkspace(ctx).transaction((tx) => tx.execute(query));
            await clean(ctxA, text`delete from workspace where id = ${a.workspaceId}`);
            await clean(ctxB, text`delete from workspace where id = ${b.workspaceId}`);
            await clean(ctxA, text`delete from "user" where id in (${a.userId}, ${b.userId})`);
          });

          // A's brand, added under the Starter plan's limit, with its kit.
          const { id: brandId } = await brandKits(db, BrandKitSchema).createBrand(
            ctxA,
            { nameEn: 'Golpo Café' },
            (n) => canAddBrand(plans.starter, n),
          );

          // The runner on the mock, recording each call in ai_usage as the app does.
          const mock = mockProvider(fixtures);
          const runner = createRunner({
            providers: { anthropic: mock },
            recordUsage: (ctx, row) => recordAiUsage(db, ctx, row),
          });

          const { generateBatch } = await loadGenerateApi();
          const { posts } = await generateBatch(runner, {
            scope: { workspaceId: a.workspaceId, brandId },
            kit: fullKit(),
            brief,
          });

          // 12 posts: each idea once in English and once in Bangla, the two linked to each other (§09 step 3).
          expect(posts).toHaveLength(IDEAS * 2);
          const ideas = new Set(posts.map(({ idea }) => idea));
          expect(ideas.size).toBe(IDEAS);
          for (const idea of ideas) {
            const pair = posts.filter((post) => post.idea === idea);
            expect(pair.map(({ language }) => language).sort()).toEqual(['bn', 'en']);
            const [first, second] = pair;
            expect(first?.linkedPostId).toBe(second?.id);
            expect(second?.linkedPostId).toBe(first?.id);
          }

          // Every post reached Ready, with content that passes the post schema in its own language.
          for (const post of posts) {
            expect(post.status).toBe('ready');
            expect(PostSchema.safeParse(post.content).success).toBe(true);
            expect(post.content.lang).toBe(post.language);
          }

          // Every step ran on the mock: one plan; per post a write, an image pick and a QC; a Bangla judge per BN post.
          const count = (task: string) => mock.calls.filter((call) => call.task === task).length;
          expect(count('planBatch')).toBe(1);
          expect(count('writePost')).toBe(IDEAS * 2);
          expect(count('pickImages')).toBe(IDEAS * 2);
          expect(count('qc')).toBe(IDEAS * 2);
          expect(count('banglaJudge')).toBe(IDEAS);

          // Each post is written natively: no writePost call sees another post's written words (never translated).
          for (const call of mock.calls.filter(({ task }) => task === 'writePost')) {
            for (const headline of writtenHeadlines) expect(call.data).not.toContain(headline);
          }

          // One ai_usage row per call, in A's workspace and for A's brand, priced in micro-dollars (§09 Cost).
          const usageOf = (ctx: WorkspaceCtx) =>
            db.forWorkspace(ctx).transaction(async (tx) => {
              const { rows } = await tx.execute<Row>(
                text`select task, model, workspace_id, brand_id, cost_micro_usd from ai_usage where brand_id = ${brandId}`,
              );
              return rows;
            });
          const rows = await usageOf(ctxA);
          expect(rows).toHaveLength(mock.calls.length);
          for (const row of rows) {
            expect(row).toMatchObject({
              model: 'claude-opus-5-5',
              workspace_id: a.workspaceId,
              brand_id: brandId,
            });
            expect(Number(row.cost_micro_usd)).toBeGreaterThan(0);
          }

          // B's member sees none of A's AI calls.
          expect(await usageOf(ctxB)).toEqual([]);
        } finally {
          for (const cleanup of cleanups.reverse()) await cleanup();
        }
      }),
  );
});
