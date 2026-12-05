// What the tagging may write into an asset's row (#405), decided before the database is reached: each field only where
// the row's is still empty, so the agency's description, tags or people answer are never overwritten; and the people
// answer only as a yes, so the model's "no people" never lifts the consent gate (Cerberus F1 on #405: an untagged
// picture counts as showing people until an agency member says otherwise, §10). The update itself, under its row lock,
// is in asset-tagging.int.test.ts (CI's services job).
import { describe, expect, it } from 'vitest';
import { assetTagging, emptyOnly, type TagFields } from './asset-tagging.ts';
import type { Scoped } from './db.ts';

const untagged = { description: null, tags: [], peoplePresent: null } as const;
const answer: TagFields = {
  description: 'A plate of beef tehari with a boiled egg on a wooden table.',
  tags: ['food', 'tehari', 'ভাত'],
  peoplePresent: true,
};

describe('emptyOnly(row, fields)', () => {
  it('gives every field to an untagged row', () => {
    expect(emptyOnly(untagged, answer)).toEqual(answer);
  });

  it('leaves out each field the row holds already: an empty description and a "no" count as held', () => {
    expect(emptyOnly({ ...untagged, description: '' }, answer)).toEqual({
      tags: answer.tags,
      peoplePresent: true,
    });
    expect(emptyOnly({ ...untagged, tags: ['menu'] }, answer)).toEqual({
      description: answer.description,
      peoplePresent: true,
    });
    expect(emptyOnly({ ...untagged, peoplePresent: false }, answer)).toEqual({
      description: answer.description,
      tags: answer.tags,
    });
    expect(emptyOnly({ description: 'Ours', tags: ['menu'], peoplePresent: true }, answer)).toEqual(
      {},
    );
  });

  it('never gives a people answer of "no", even to an empty row', () => {
    const sneaky = { ...answer, peoplePresent: false } as unknown as TagFields;
    expect(emptyOnly(untagged, sneaky)).toEqual({
      description: answer.description,
      tags: answer.tags,
    });
  });

  it('gives no tags when the answer has none', () => {
    expect(emptyOnly(untagged, { description: 'd', tags: [] })).toEqual({ description: 'd' });
  });
});

describe('assetTagging(db)', () => {
  /** A workspace's handle that counts the transactions opened on it, and refuses them all. */
  function countingDb(): { db: Scoped; opened: () => number } {
    let opened = 0;
    return {
      db: {
        transaction: () => {
          opened += 1;
          return Promise.reject(new Error('no database in a unit test'));
        },
      },
      opened: () => opened,
    };
  }
  const id = '019ab8c2-7f00-7000-8000-0000000000a1';

  it('refuses ids that are no UUIDv7 without opening a transaction', async () => {
    const { db, opened } = countingDb();
    const rows = assetTagging(db);
    await expect(rows.load({ brandId: 'golpo-cafe', assetId: id })).rejects.toThrow();
    await expect(rows.load({ brandId: id, assetId: "1' or '1'='1" })).rejects.toThrow();
    await expect(rows.fill('not-an-id', answer)).rejects.toThrow();
    expect(opened()).toBe(0);
  });

  it('opens no transaction when there is nothing to write', async () => {
    const { db, opened } = countingDb();
    expect(await assetTagging(db).fill(id, {})).toBe(false);
    expect(opened()).toBe(0);
  });
});
