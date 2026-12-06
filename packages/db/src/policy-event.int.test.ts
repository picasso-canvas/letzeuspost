// The policy event log against real Postgres (#429, §22 Controls 4, 7 and 9): `recordPolicyEvent` writes one row per
// policy rule that fired, in its workspace, as lzp_app, which can read and add events but never change or remove one;
// another workspace sees none of them, can't name another's brand and can't write into another's log; and a deleted
// brand's events go with it. Runs in `pnpm check:services` and CI's `services` job; every row is this run's and goes
// with its workspace.
import { randomUUID } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import { recordPolicyEvent, type NewPolicyEvent } from './policy-event.ts';
import { policyEvent } from './schema.ts';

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
const CHECK_VIOLATION = '23514';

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
      [`Policy events ${label} ${run}`, `policy-events-${label}-${run}`],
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
/** A post id: the post table comes later (M3), so the column has no key yet. */
const POST = '019ab8c2-7f00-7000-8000-0000000000c1';

/** QC flagged a health claim on one of `brandId`'s posts. */
const eventFor = (brandId: string): NewPolicyEvent => ({
  brandId,
  postId: POST,
  kind: 'flag',
  rule: 'health-claim',
  note: 'Slide 2: "Ginger tea eases a cold" (source cited); an editor must tick confirmed',
});

/** The workspace's events, as the owner role (which row-level security doesn't bind) finds them. */
async function eventsOf(workspaceId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await owner.query<Record<string, unknown>>(
    'select * from policy_event where workspace_id = $1 order by created_at, id',
    [workspaceId],
  );
  return rows;
}

describe('recordPolicyEvent(db, ctx, event)', () => {
  it('writes one row per event, with its kind, rule, note, workspace, brand and post', async () => {
    const { id } = await recordPolicyEvent(db, ctx('a'), eventFor(ids.brandA));
    const rows = await eventsOf(ids.a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      workspace_id: ids.a,
      brand_id: ids.brandA,
      post_id: POST,
      kind: 'flag',
      rule: 'health-claim',
      note: eventFor(ids.brandA).note,
    });
    expect(rows[0]?.['created_at']).toBeInstanceOf(Date);
  });

  it('writes a cap hit with no brand or post', async () => {
    const { id } = await recordPolicyEvent(db, ctx('a'), {
      brandId: null,
      postId: null,
      kind: 'cap-hit',
      rule: 'monthly-cap',
      note: 'The workspace reached 100% of its monthly AI cost cap',
    });
    const [row] = (await eventsOf(ids.a)).filter((event) => event['id'] === id);
    expect(row).toMatchObject({ brand_id: null, post_id: null, kind: 'cap-hit' });
  });

  it('keeps each workspace’s events apart: B sees none of A’s, can’t name A’s brand, can’t write into A’s log', async () => {
    await recordPolicyEvent(db, ctx('a'), eventFor(ids.brandA));
    const seenByB = await db
      .forWorkspace(ctx('b'))
      .transaction((tx) =>
        tx
          .select({ id: policyEvent.id })
          .from(policyEvent)
          .where(eq(policyEvent.workspaceId, ids.a)),
      );
    expect(seenByB).toEqual([]);
    // Even a query that leaves out the workspace filter finds only B's own rows (row-level security).
    const unfiltered = await db
      .forWorkspace(ctx('b'))
      .transaction((tx) => tx.select({ workspaceId: policyEvent.workspaceId }).from(policyEvent));
    expect(unfiltered.every((row) => row.workspaceId === ids.b)).toBe(true);
    // B's event naming A's brand: the brand key names the workspace too, so it finds no brand.
    const before = (await eventsOf(ids.b)).length;
    const beforeA = (await eventsOf(ids.a)).length;
    expect(await refusal(recordPolicyEvent(db, ctx('b'), eventFor(ids.brandA)))).toBe(
      FOREIGN_KEY_VIOLATION,
    );
    expect(await eventsOf(ids.b)).toHaveLength(before);
    // Nor can B write a row into A's workspace: §13's policy refuses it.
    expect(
      await refusal(
        db
          .forWorkspace(ctx('b'))
          .transaction((tx) =>
            tx.insert(policyEvent).values({ ...eventFor(ids.brandA), workspaceId: ids.a }),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await eventsOf(ids.a)).toHaveLength(beforeA);
  });

  it('runs as lzp_app, which can’t change or remove an event', async () => {
    const { id } = await recordPolicyEvent(db, ctx('a'), eventFor(ids.brandA));
    const who = await db
      .forWorkspace(ctx('a'))
      .transaction((tx) => tx.execute<{ who: string }>(sql`select current_user as who`));
    expect(who.rows[0]?.who).toBe('lzp_app');
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) =>
            tx.update(policyEvent).set({ note: 'nothing to see' }).where(eq(policyEvent.id, id)),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) => tx.delete(policyEvent).where(eq(policyEvent.id, id))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const [row] = (await eventsOf(ids.a)).filter((event) => event['id'] === id);
    expect(row?.['note']).toBe(eventFor(ids.brandA).note);
  });

  it('refuses a kind the log doesn’t know, in the database too', async () => {
    expect(
      await refusal(
        db.forWorkspace(ctx('a')).transaction((tx) =>
          tx.insert(policyEvent).values({
            ...eventFor(ids.brandA),
            kind: 'warning' as NewPolicyEvent['kind'],
            workspaceId: ids.a,
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('removes a deleted brand’s events with it', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [ids.a, 'Ironline Studio'],
    );
    const brandId = String(rows[0]?.id);
    const { id } = await recordPolicyEvent(db, ctx('a'), eventFor(brandId));
    await owner.query('delete from brand where id = $1', [brandId]);
    expect((await eventsOf(ids.a)).filter((event) => event['id'] === id)).toEqual([]);
  });
});
