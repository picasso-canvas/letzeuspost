// What `recordPolicyEvent` refuses before it reaches the database (#429): a kind the log doesn't know, a rule or note
// that is no rule or note, ids that are no ids. Nothing is written and no transaction is opened. What it writes, and
// what the database refuses, is in policy-event.int.test.ts (CI's services job).
import { describe, expect, it } from 'vitest';
import type { Db } from './db.ts';
import { recordPolicyEvent, type NewPolicyEvent } from './policy-event.ts';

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

/** QC refused an election post of Golpo Café's. */
const event: NewPolicyEvent = {
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
  postId: '019ab8c2-7f00-7000-8000-0000000000c1',
  kind: 'refusal',
  rule: 'election',
  note: 'Slide 1 asks readers to vote for a candidate: "ভোট দিন"',
};

describe('recordPolicyEvent(db, ctx, event)', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a kind the log does not know', { kind: 'warning' }],
    ['no rule', { rule: '' }],
    ['a rule that is no rule name', { rule: 'Election Content' }],
    ['a rule past 64 characters', { rule: `r${'x'.repeat(64)}` }],
    ['no note', { note: '' }],
    ['a blank note', { note: '   ' }],
    ['a note past 2000 characters', { note: 'ক'.repeat(2001) }],
    ['a brand id that is no UUIDv7', { brandId: 'golpo-cafe' }],
    ['a post id that is no UUIDv7', { postId: 'post_123_en' }],
    ['a field the log has no place for', { workspaceId: ctx.workspaceId }],
  ])('refuses an event with %s, without opening a transaction', async (_, change) => {
    const { db, opened } = countingDb();
    const malformed: unknown = { ...event, ...change };
    await expect(recordPolicyEvent(db, ctx, malformed as NewPolicyEvent)).rejects.toThrow();
    expect(opened()).toBe(0);
  });

  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(recordPolicyEvent(db, { workspaceId: 'northwind' }, event)).rejects.toThrow(
      /workspace id/,
    );
    expect(opened()).toBe(0);
  });

  it.each<[string, Partial<NewPolicyEvent>]>([
    ['a QC event', {}],
    [
      'a cap hit, with no brand or post',
      { kind: 'cap-hit', rule: 'monthly-cap', brandId: null, postId: null },
    ],
    ['a Bangla note of exactly 2000 characters', { note: 'ক'.repeat(2000) }],
  ])('writes %s in its workspace’s transaction', async (_, change) => {
    const { db, opened } = countingDb();
    await expect(recordPolicyEvent(db, ctx, { ...event, ...change })).rejects.toThrow(
      'no database in a unit test',
    );
    expect(opened()).toBe(1);
  });
});
