// What the cost caps' reads and writes refuse before they reach the database (#431): ids that are no ids, times that
// are no times, a cap hit that is no policy event. Nothing is read or written and no transaction is opened. What they
// read and write, and what the database refuses, is in ai-spend.int.test.ts (CI's services job).
import { describe, expect, it } from 'vitest';
import { globalAiSpendToday, workspaceAiSpend } from './ai-spend.ts';
import type { Db } from './db.ts';
import { recordCapHit, type NewCapHit } from './policy-event.ts';

/** A database that counts the transactions opened on it, and refuses them all. */
function countingDb(): { db: Db; opened: () => number } {
  let opened = 0;
  const db: Db = {
    forWorkspace: () => ({
      transaction: () => {
        opened += 1;
        return Promise.reject(new Error('no database in a unit test'));
      },
    }),
    ping: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { db, opened: () => opened };
}

const ctx = { workspaceId: '019ab8c2-7f00-7000-8000-000000000001' };
const monthStart = new Date('2026-12-01T00:00:00Z');

describe('workspaceAiSpend(db, ctx, since)', () => {
  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(workspaceAiSpend(db, { workspaceId: 'northwind' }, monthStart)).rejects.toThrow(
      /workspace id/,
    );
    expect(opened()).toBe(0);
  });

  it('refuses a time that is no time, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(workspaceAiSpend(db, ctx, new Date('the first of the month'))).rejects.toThrow(
      /date and time/,
    );
    expect(opened()).toBe(0);
  });

  it('reads in a transaction scoped to the workspace when its arguments are sound', async () => {
    const { db, opened } = countingDb();
    await expect(workspaceAiSpend(db, ctx, monthStart)).rejects.toThrow(/no database/);
    expect(opened()).toBe(1);
  });
});

describe('globalAiSpendToday(db, ctx)', () => {
  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(globalAiSpendToday(db, { workspaceId: 'northwind' })).rejects.toThrow(
      /workspace id/,
    );
    expect(opened()).toBe(0);
  });

  it('reads in a transaction scoped to the workspace being checked when its id is sound', async () => {
    const { db, opened } = countingDb();
    await expect(globalAiSpendToday(db, ctx)).rejects.toThrow(/no database/);
    expect(opened()).toBe(1);
  });
});

describe('recordCapHit(db, ctx, hit)', () => {
  const hit: NewCapHit = {
    rule: 'monthly-cap',
    note: 'The workspace’s AI spend since 2026-12-01 (UTC) reached its monthly ceiling: $75.01 of $75.00.',
    since: monthStart,
  };

  it.each<[string, Partial<Record<keyof NewCapHit, unknown>>]>([
    ['a rule that is no rule name', { rule: 'Monthly Cap' }],
    ['no rule', { rule: '' }],
    ['a blank note', { note: '  ' }],
    ['a note past 2000 characters', { note: 'ক'.repeat(2001) }],
    ['a period start that is no time', { since: new Date(Number.NaN) }],
    ['a period start that is no date', { since: '2026-12-01' }],
  ])('refuses a hit with %s, without opening a transaction', async (_, change) => {
    const { db, opened } = countingDb();
    const malformed: unknown = { ...hit, ...change };
    await expect(recordCapHit(db, ctx, malformed as NewCapHit)).rejects.toThrow();
    expect(opened()).toBe(0);
  });

  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(recordCapHit(db, { workspaceId: 'northwind' }, hit)).rejects.toThrow(
      /workspace id/,
    );
    expect(opened()).toBe(0);
  });

  it('writes in a transaction scoped to the workspace when the hit is sound', async () => {
    const { db, opened } = countingDb();
    await expect(recordCapHit(db, ctx, hit)).rejects.toThrow(/no database/);
    expect(opened()).toBe(1);
  });
});
