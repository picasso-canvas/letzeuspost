// What `recordAiUsage` refuses before it reaches the database (#404): a call with no brand, ids that are no ids, and
// counts or costs that are no whole, non-negative numbers. Nothing is written and no transaction is opened. What it
// writes, and what the database refuses, is in ai-usage.int.test.ts (CI's services job).
import { describe, expect, it } from 'vitest';
import { recordAiUsage, type NewAiUsage } from './ai-usage.ts';
import type { Db } from './db.ts';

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

/** One brandProfile call on Opus 5.5: 1,200 tokens in, 800 out, 9,000 read from the cache, none written to it. */
const call: NewAiUsage = {
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
  task: 'brandProfile',
  model: 'claude-opus-5-5',
  promptVersion: 1,
  inputTokens: 1_200,
  outputTokens: 800,
  cachedTokens: 9_000,
  cacheWriteTokens: 0,
  costMicroUsd: 22_600,
};

describe('recordAiUsage(db, ctx, call)', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no brand', { brandId: undefined }],
    ['a brand id that is no UUIDv7', { brandId: 'golpo-cafe' }],
    ['no task', { task: '' }],
    ['no model', { model: '' }],
    ['prompt version 0', { promptVersion: 0 }],
    ['a negative token count', { inputTokens: -1 }],
    ['a fraction of a token', { outputTokens: 0.5 }],
    ['no cache-write count', { cacheWriteTokens: undefined }],
    ['a negative cache-write count', { cacheWriteTokens: -1 }],
    ['a fraction of a micro-dollar', { costMicroUsd: 1.5 }],
    ['a cost past the largest safe integer', { costMicroUsd: Number.MAX_SAFE_INTEGER + 2 }],
    ['a field the log has no place for', { workspaceId: ctx.workspaceId }],
  ])('refuses a call with %s, without opening a transaction', async (_, change) => {
    const { db, opened } = countingDb();
    const malformed: unknown = { ...call, ...change };
    await expect(recordAiUsage(db, ctx, malformed as NewAiUsage)).rejects.toThrow();
    expect(opened()).toBe(0);
  });

  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(recordAiUsage(db, { workspaceId: 'northwind' }, call)).rejects.toThrow(
      /workspace id/,
    );
    expect(opened()).toBe(0);
  });

  it('writes a well-formed call in its workspace’s transaction', async () => {
    const { db, opened } = countingDb();
    await expect(recordAiUsage(db, ctx, call)).rejects.toThrow('no database in a unit test');
    expect(opened()).toBe(1);
  });
});
