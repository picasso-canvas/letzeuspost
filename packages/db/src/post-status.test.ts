// What `movePostStatus` refuses before it reaches the database (#450): a post id, status, reason or actor that isn't
// one. Nothing is written and no transaction is opened. The moves themselves, the refused ones, the audit events and
// the trigger behind them are in post-status.int.test.ts (CI's services job).
import { describe, expect, it } from 'vitest';
import { checkStatusMove } from '../../core/src/post-status/index.ts';
import type { Db } from './db.ts';
import { movePostStatus, PostStatusError, type PostStatusChange } from './post-status.ts';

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

/** Nadia approves Golpo Café's post for Pohela Boishakh. */
const change: PostStatusChange = {
  postId: '019ab8c2-7f00-7000-8000-0000000000c1',
  to: 'approved',
  actor: { kind: 'member', userId: '019ab8c2-7f00-7000-8000-0000000000a1' },
};

describe('movePostStatus(db, ctx, change, check)', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a post id that is no UUIDv7', { postId: 'post_123_en' }],
    ['a status §11 doesn’t have', { to: 'published' }],
    ['a blank reason', { reason: '   ' }],
    ['a reason past 2000 characters', { reason: 'ক'.repeat(2001) }],
    ['no actor', { actor: undefined }],
    ['an actor of a kind it doesn’t know', { actor: { kind: 'admin' } }],
    ['a member with no user id', { actor: { kind: 'member' } }],
    ['a member whose id is no UUIDv7', { actor: { kind: 'member', userId: 'nadia' } }],
    ['a reviewer with no link', { actor: { kind: 'reviewer' } }],
    ['the system naming a person', { actor: { kind: 'system', userId: change.postId } }],
    ['a field it has no place for', { workspaceId: ctx.workspaceId }],
  ])('refuses a change with %s, without opening a transaction', async (_, edit) => {
    const { db, opened } = countingDb();
    const malformed: unknown = { ...change, ...edit };
    await expect(
      movePostStatus(db, ctx, malformed as PostStatusChange, checkStatusMove),
    ).rejects.toThrow();
    expect(opened()).toBe(0);
  });

  it('refuses a workspace id that is no UUIDv7, without opening a transaction', async () => {
    const { db, opened } = countingDb();
    await expect(
      movePostStatus(db, { workspaceId: 'northwind' }, change, checkStatusMove),
    ).rejects.toThrow(/workspace id/);
    expect(opened()).toBe(0);
  });

  it.each<[string, Partial<PostStatusChange>]>([
    ['a member’s move', {}],
    [
      'a reviewer’s move, through their link',
      {
        to: 'changes-requested',
        actor: { kind: 'reviewer', reviewLinkId: '019ab8c2-7f00-7000-8000-0000000000d1' },
      },
    ],
    [
      'the pipeline’s move, with its plain reason',
      { to: 'failed', reason: 'The image service was down', actor: { kind: 'system' } },
    ],
    ['a Bangla reason of exactly 2000 characters', { reason: 'ক'.repeat(2000) }],
  ])('moves %s in its workspace’s transaction', async (_, edit) => {
    const { db, opened } = countingDb();
    await expect(movePostStatus(db, ctx, { ...change, ...edit }, checkStatusMove)).rejects.toThrow(
      'no database in a unit test',
    );
    expect(opened()).toBe(1);
  });

  it('names what went wrong: the post not found, or the move refused with the machine’s reason', () => {
    const missing = new PostStatusError('not-found', 'post: not found in this workspace');
    const refused = new PostStatusError('refused', 'Only an approved post can be exported');
    expect([missing.code, missing.message]).toEqual([
      'not-found',
      'post: not found in this workspace',
    ]);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.name).toBe('PostStatusError');
  });
});
