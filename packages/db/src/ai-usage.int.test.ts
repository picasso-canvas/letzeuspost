// The AI usage log against real Postgres (#404, §09 Cost, §22 Controls 7 and 9): `recordAiUsage` writes one row per
// call in its workspace, as lzp_app, which can read and add calls but never change or remove one; another workspace
// sees none of them and can't name another's brand; and a deleted brand's calls stay, with the brand emptied. Runs in
// `pnpm check:services` and CI's `services` job; every row is this run's and goes with its workspace.
import { randomUUID } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAiUsage, type NewAiUsage } from './ai-usage.ts';
import { createDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import { aiUsage } from './schema.ts';

const { DATABASE_OWNER_URL: ownerUrl } = loadEnv('migrate');
const { DATABASE_URL: appUrl } = loadEnv('worker');

/** The SQLSTATE under whatever wraps the driver's error (Drizzle puts it in `cause`). */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (typeof current === 'object' && current !== null) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

/** The SQLSTATE the promise was refused with; fails the test if it wasn't refused by Postgres. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const code = sqlState(error);
    if (code === undefined) throw error;
    return code;
  }
  throw new Error('expected Postgres to refuse this, and it did not');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const FOREIGN_KEY_VIOLATION = '23503';

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;
const ids = { a: '', b: '', brandA: '', brandB: '' };

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  for (const label of ['a', 'b'] as const) {
    const { rows } = await owner.query<{ id: string }>(
      'insert into workspace (name, slug) values ($1, $2) returning id',
      [`AI usage ${label} ${run}`, `ai-usage-${label}-${run}`],
    );
    ids[label] = String(rows[0]?.id);
    const brand = await owner.query<{ id: string }>(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [ids[label], `Golpo Café ${label}`],
    );
    ids[label === 'a' ? 'brandA' : 'brandB'] = String(brand.rows[0]?.id);
  }
  db = createDb(appUrl);
}, 60_000);

afterAll(async () => {
  await db.close();
  await owner.query('delete from workspace where id = any($1)', [[ids.a, ids.b]]);
  await owner.end();
});

const ctx = (label: 'a' | 'b') => ({ workspaceId: ids[label] });

/**
 * One brandProfile call on Opus 5.5, for `brandId`. The log stores what the runner priced; it doesn't price, so the
 * cache writes here only check that their column is written.
 */
const callFor = (brandId: string): NewAiUsage => ({
  brandId,
  task: 'brandProfile',
  model: 'claude-opus-5-5',
  promptVersion: 3,
  inputTokens: 1_200,
  outputTokens: 800,
  cachedTokens: 9_000,
  cacheWriteTokens: 300,
  costMicroUsd: 22_600,
});

/** The workspace's calls, as the owner role (which row-level security doesn't bind) finds them. */
async function callsOf(workspaceId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await owner.query<Record<string, unknown>>(
    'select * from ai_usage where workspace_id = $1 order by created_at, id',
    [workspaceId],
  );
  return rows;
}

describe('recordAiUsage(db, ctx, call)', () => {
  it('writes one row per call, with its task, model, prompt version, tokens, cost, workspace and brand', async () => {
    const { id } = await recordAiUsage(db, ctx('a'), callFor(ids.brandA));
    const rows = await callsOf(ids.a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      workspace_id: ids.a,
      brand_id: ids.brandA,
      task: 'brandProfile',
      model: 'claude-opus-5-5',
      // pg returns bigint as text: the exact value, never rounded.
      prompt_version: '3',
      input_tokens: '1200',
      output_tokens: '800',
      cached_tokens: '9000',
      cache_write_tokens: '300',
      cost_micro_usd: '22600',
    });
    expect(rows[0]?.['created_at']).toBeInstanceOf(Date);
  });

  it('keeps each workspace’s calls apart: B sees none of A’s, and can’t name A’s brand', async () => {
    await recordAiUsage(db, ctx('a'), callFor(ids.brandA));
    const seenByB = await db
      .forWorkspace(ctx('b'))
      .transaction((tx) =>
        tx.select({ id: aiUsage.id }).from(aiUsage).where(eq(aiUsage.workspaceId, ids.a)),
      );
    expect(seenByB).toEqual([]);
    // B's call naming A's brand: the brand key names the workspace too, so it finds no brand.
    const before = (await callsOf(ids.b)).length;
    expect(await refusal(recordAiUsage(db, ctx('b'), callFor(ids.brandA)))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    expect(await callsOf(ids.b)).toHaveLength(before);
    // Nor can A write a row into B's workspace: §13's policy refuses it.
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) =>
            tx.insert(aiUsage).values({ ...callFor(ids.brandB), workspaceId: ids.b }),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('runs as lzp_app, which can’t change or remove a call', async () => {
    const { id } = await recordAiUsage(db, ctx('a'), callFor(ids.brandA));
    const who = await db
      .forWorkspace(ctx('a'))
      .transaction((tx) => tx.execute<{ who: string }>(sql`select current_user as who`));
    expect(who.rows[0]?.who).toBe('lzp_app');
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) =>
            tx.update(aiUsage).set({ costMicroUsd: 0 }).where(eq(aiUsage.id, id)),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await refusal(
        db.forWorkspace(ctx('a')).transaction((tx) => tx.delete(aiUsage).where(eq(aiUsage.id, id))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const [row] = (await callsOf(ids.a)).filter((call) => call['id'] === id);
    expect(row?.['cost_micro_usd']).toBe('22600');
  });

  it('keeps a deleted brand’s calls, with the brand emptied, so the workspace’s spend stays counted', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [ids.a, 'Ironline Studio'],
    );
    const brandId = String(rows[0]?.id);
    const { id } = await recordAiUsage(db, ctx('a'), callFor(brandId));
    await owner.query('delete from brand where id = $1', [brandId]);
    const [row] = (await callsOf(ids.a)).filter((call) => call['id'] === id);
    expect(row).toMatchObject({ workspace_id: ids.a, brand_id: null, cost_micro_usd: '22600' });
  });
});
