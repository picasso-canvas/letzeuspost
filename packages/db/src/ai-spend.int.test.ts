// The cost caps' reads and writes against real Postgres (#431, §22 Controls 8 and 9): `workspaceAiSpend` adds up a
// workspace's own `ai_usage` since a time, with its plan and the ceiling Zeus raised it to; only the owner role sets
// that ceiling, to more than 0 (0016's trigger), and the app role still changes the workspace's other columns; and
// `recordCapHit` writes one `cap-hit` event per cap and period; and `ai_spend_today()` (0017) gives the app role
// today's total across every workspace as one number, and nothing else. Runs in `pnpm check:services` and CI's
// `services` job; every row is this run's and goes with its workspace.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { globalAiSpendToday, workspaceAiSpend } from './ai-spend.ts';
import { createDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import { recordCapHit } from './policy-event.ts';
import { aiUsage, workspace } from './schema.ts';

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
const CHECK_VIOLATION = '23514';

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;
const ids = { a: '', b: '', brandA: '', brandB: '' };

const monthStart = new Date('2026-12-01T00:00:00Z');

/** One AI call of `cost` micro-dollars in the workspace and brand, at `at`, written as the owner role. */
async function call(workspaceId: string, brandId: string, cost: number, at: string): Promise<void> {
  await owner.query(
    `insert into ai_usage (workspace_id, brand_id, task, model, prompt_version, input_tokens, output_tokens,
       cached_tokens, cache_write_tokens, cost_micro_usd, created_at)
     values ($1, $2, 'writePost', 'claude-opus-5-5', 1, 1000, 500, 0, 0, $3, $4)`,
    [workspaceId, brandId, cost, at],
  );
}

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  for (const label of ['a', 'b'] as const) {
    const { rows } = await owner.query<{ id: string }>(
      "insert into workspace (name, slug, plan) values ($1, $2, 'agency') returning id",
      [`AI spend ${label} ${run}`, `ai-spend-${label}-${run}`],
    );
    ids[label] = String(rows[0]?.id);
    const brand = await owner.query<{ id: string }>(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [ids[label], `Brand ${label} ${run}`],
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

describe('workspaceAiSpend', () => {
  it("adds up only the workspace's own calls since the time, with its plan and no raised ceiling", async () => {
    await call(ids.a, ids.brandA, 1_250_000, '2026-11-30T23:59:59.999Z');
    await call(ids.a, ids.brandA, 2_000_000, '2026-12-01T00:00:00Z');
    await call(ids.a, ids.brandA, 3_500_001, '2026-12-08T03:00:00Z');
    await call(ids.b, ids.brandB, 9_000_000, '2026-12-08T03:00:00Z');

    expect(await workspaceAiSpend(db, { workspaceId: ids.a }, monthStart)).toEqual({
      plan: 'agency',
      aiCeilingMicroUsd: null,
      spentMicroUsd: 5_500_001,
    });
    expect(await workspaceAiSpend(db, { workspaceId: ids.b }, monthStart)).toMatchObject({
      spentMicroUsd: 9_000_000,
    });
    expect(
      await workspaceAiSpend(db, { workspaceId: ids.a }, new Date('2027-01-01T00:00:00Z')),
    ).toMatchObject({ spentMicroUsd: 0 });
  });

  it("counts a deleted brand's calls: the workspace's spend stays", async () => {
    const { rows } = await owner.query<{ id: string }>(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [ids.b, `Gone ${run}`],
    );
    const gone = String(rows[0]?.id);
    await call(ids.b, gone, 1_000_000, '2026-12-08T04:00:00Z');
    await owner.query('delete from brand where id = $1', [gone]);
    expect(await workspaceAiSpend(db, { workspaceId: ids.b }, monthStart)).toMatchObject({
      spentMicroUsd: 10_000_000,
    });
  });
});

describe("ai_spend_today() and globalAiSpendToday, the global daily cap's read (0017)", () => {
  /** Far past any day's real spend: if it were counted, the total would show it. */
  const YESTERDAY_COST = 1_000_000_000_000_000;
  const FUNCTION = "'public.ai_spend_today()'::regprocedure";

  it("adds up today's calls (UTC) across every workspace, as one number, and nothing from yesterday", async () => {
    const today = new Date();
    const yesterday = new Date(today.getTime() - 86_400_000);
    await call(ids.a, ids.brandA, 1_000_001, today.toISOString());
    await call(ids.b, ids.brandB, 2_000_002, today.toISOString());
    await call(ids.a, ids.brandA, YESTERDAY_COST, yesterday.toISOString());

    // What the app role reads of today's calls in workspace A's scope: A's own, never B's.
    const aOnly = await db.forWorkspace({ workspaceId: ids.a }).transaction(async (tx) => {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${aiUsage.costMicroUsd}), 0)::text` })
        .from(aiUsage)
        .where(sql`${aiUsage.createdAt} >= date_trunc('day', now(), 'UTC')`);
      return Number(row?.total);
    });
    expect(aOnly).toBeGreaterThanOrEqual(1_000_001);

    const total = await globalAiSpendToday(db, { workspaceId: ids.a });
    expect(Number.isSafeInteger(total)).toBe(true);
    // B's call is in it, though A's scope can't read it; other runs' calls today may be in it too.
    expect(total).toBeGreaterThanOrEqual(aOnly + 2_000_002);
    expect(total).toBeLessThan(YESTERDAY_COST);
  });

  it("lets the app role call it, while the app role still reads no row of another workspace's ai_usage", async () => {
    const seen = await db.forWorkspace({ workspaceId: ids.a }).transaction(async (tx) => ({
      total: await tx.execute<{ total: string }>(sql`select ai_spend_today()::text as total`),
      bRows: await tx
        .select({ id: aiUsage.id })
        .from(aiUsage)
        .where(eq(aiUsage.workspaceId, ids.b)),
    }));
    expect(seen.total.rows).toHaveLength(1);
    expect(Number(seen.total.rows[0]?.total)).toBeGreaterThanOrEqual(2_000_002);
    expect(seen.bRows).toEqual([]);
  });

  it("is the owner role's definer function, with a fixed search path, returning one bigint from no arguments", async () => {
    const { rows } = await owner.query<{
      owned: boolean;
      definer: boolean;
      config: string[] | null;
      args: number;
      returns: string;
      retset: boolean;
    }>(
      `select pg_get_userbyid(proowner) = current_user as owned, prosecdef as definer, proconfig as config,
              pronargs::int as args, pg_get_function_result(oid) as returns, proretset as retset
         from pg_proc where oid = ${FUNCTION}`,
    );
    expect(rows).toEqual([
      {
        owned: true,
        definer: true,
        config: ['search_path=pg_catalog'],
        args: 0,
        returns: 'bigint',
        retset: false,
      },
    ]);
  });

  it('refuses every role but the app role and its owner: PUBLIC, lzp_auth and the rest', async () => {
    const { rows } = await owner.query<{ me: string; acl: string[] }>(
      `select current_user as me, proacl::text[] as acl from pg_proc where oid = ${FUNCTION}`,
    );
    const me = String(rows[0]?.me);
    // No entry that starts with "=" (PUBLIC): only the owner and lzp_app hold EXECUTE.
    expect([...(rows[0]?.acl ?? [])].sort()).toEqual([`${me}=X/${me}`, `lzp_app=X/${me}`].sort());
    const others = await owner.query<{ rolname: string }>(
      `select rolname from pg_roles
        where not rolsuper and rolname not in (current_user, 'lzp_app')
          and has_function_privilege(oid, ${FUNCTION}, 'EXECUTE')`,
    );
    expect(others.rows).toEqual([]);

    // lzp_auth, taken the way the auth handle takes it (lzp_app switching to it), is refused the call.
    const plain = new pg.Client({ connectionString: appUrl });
    await plain.connect();
    try {
      await plain.query('set role lzp_auth');
      expect(await refusal(plain.query('select ai_spend_today()'))).toBe(INSUFFICIENT_PRIVILEGE);
    } finally {
      await plain.end();
    }
  });
});

describe("the workspace's raised ceiling (0016)", () => {
  it('is set only by the owner role, and read back by workspaceAiSpend', async () => {
    const selfRaised = randomUUIDv7();
    const slipped = [
      () =>
        db
          .forWorkspace({ workspaceId: ids.a })
          .transaction((tx) =>
            tx
              .update(workspace)
              .set({ aiCeilingMicroUsd: 500_000_000 })
              .where(eq(workspace.id, ids.a)),
          ),
      // A new workspace's own transaction, so row-level security lets the row in and only the trigger refuses it.
      () =>
        db.forWorkspace({ workspaceId: selfRaised }).transaction((tx) =>
          tx.insert(workspace).values({
            id: selfRaised,
            name: `Self-raised ${run}`,
            slug: `self-raised-${run}`,
            aiCeilingMicroUsd: 500_000_000,
          }),
        ),
    ];
    for (const attempt of slipped) expect(await refusal(attempt())).toBe(INSUFFICIENT_PRIVILEGE);

    await owner.query('update workspace set ai_ceiling_micro_usd = 150000000 where id = $1', [
      ids.a,
    ]);
    expect(await workspaceAiSpend(db, { workspaceId: ids.a }, monthStart)).toMatchObject({
      aiCeilingMicroUsd: 150_000_000,
    });

    // The app role still renames the workspace, which leaves the raised ceiling as it is ...
    const renamed = await db.forWorkspace({ workspaceId: ids.a }).transaction((tx) =>
      tx
        .update(workspace)
        .set({ name: `Renamed ${run}` })
        .where(eq(workspace.id, ids.a))
        .returning({ aiCeilingMicroUsd: workspace.aiCeilingMicroUsd }),
    );
    expect(renamed).toEqual([{ aiCeilingMicroUsd: 150_000_000 }]);
    // ... and can't take it away either.
    expect(
      await refusal(
        db
          .forWorkspace({ workspaceId: ids.a })
          .transaction((tx) =>
            tx.update(workspace).set({ aiCeilingMicroUsd: null }).where(eq(workspace.id, ids.a)),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('is more than 0, even from the owner role', async () => {
    for (const ceiling of [0, -1]) {
      expect(
        await refusal(
          owner.query('update workspace set ai_ceiling_micro_usd = $1 where id = $2', [
            ceiling,
            ids.b,
          ]),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });
});

describe('recordCapHit', () => {
  const hit = (rule: string, since: Date) => ({
    rule,
    note: `A cap was reached (${run}).`,
    since,
  });
  const capHits = async (workspaceId: string) =>
    (
      await owner.query<{ rule: string; brand_id: string | null; post_id: string | null }>(
        "select rule, brand_id, post_id from policy_event where workspace_id = $1 and kind = 'cap-hit' order by created_at",
        [workspaceId],
      )
    ).rows;

  it('writes one cap-hit event per cap and period, in the workspace, about no brand or post', async () => {
    const ctx = { workspaceId: ids.a };
    expect(await recordCapHit(db, ctx, hit('monthly-cap', monthStart))).toEqual({ recorded: true });
    expect(await recordCapHit(db, ctx, hit('monthly-cap', monthStart))).toEqual({
      recorded: false,
    });
    // Two at once write one row between them.
    const both = await Promise.all([
      recordCapHit(db, ctx, hit('global-daily-cap', new Date('2026-12-08T00:00:00Z'))),
      recordCapHit(db, ctx, hit('global-daily-cap', new Date('2026-12-08T00:00:00Z'))),
    ]);
    expect(both.filter(({ recorded }) => recorded)).toHaveLength(1);
    // A new period gets its own row: the hit before it was written before it began.
    expect(await recordCapHit(db, ctx, hit('monthly-cap', new Date(Date.now() + 1_000)))).toEqual({
      recorded: true,
    });

    expect(await capHits(ids.a)).toEqual([
      { rule: 'monthly-cap', brand_id: null, post_id: null },
      { rule: 'global-daily-cap', brand_id: null, post_id: null },
      { rule: 'monthly-cap', brand_id: null, post_id: null },
    ]);
    // Another workspace's hit is its own: A's rows don't stop B's.
    expect(await recordCapHit(db, { workspaceId: ids.b }, hit('monthly-cap', monthStart))).toEqual({
      recorded: true,
    });
    expect(await capHits(ids.b)).toHaveLength(1);
  });
});
