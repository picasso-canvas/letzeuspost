// The kit draft's store (#407, Zeus's decisions 1 and 2): what it refuses before the database is reached. A brand's
// answers are checked by the schema the app passes (@lzp/ai's `AnswersSchema`) and a draft's kit by the kit's
// (`BrandKitSchema`), so nothing unchecked is written; ids must be UUIDv7s. Loading, the upsert and row security are in
// kit-draft.int.test.ts (CI's services job).
import { randomUUIDv7 } from 'node:crypto';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { Scoped } from '../db.ts';
import { kitDrafts } from './kit-draft.ts';

/** A handle that fails the test if the store reaches the database. */
const unreachable: Scoped = {
  transaction: () => Promise.reject(new Error('the database was reached')),
};

const schemas = {
  kit: z.strictObject({ voice: z.strictObject({ tone: z.string() }) }),
  answers: z.strictObject({ sells: z.string().max(20).nullable() }),
};
const store = kitDrafts(unreachable, schemas);
const brandId = randomUUIDv7();

describe('kitDrafts(db, schemas)', () => {
  it('refuses answers its answers schema refuses, before any query', async () => {
    await expect(
      store.saveAnswers(brandId, { sells: 'x'.repeat(21) }, '2026-12-05'),
    ).rejects.toThrow(z.ZodError);
    await expect(
      store.saveAnswers(brandId, { sells: 'Tea', customers: 'Students' }, '2026-12-05'),
    ).rejects.toThrow(z.ZodError);
  });

  it('refuses a day that is not YYYY-MM-DD, before any query', async () => {
    await expect(store.saveAnswers(brandId, { sells: 'Tea' }, '5 Dec 2026')).rejects.toThrow(
      z.ZodError,
    );
  });

  it('refuses a draft whose kit its kit schema refuses, before any query', async () => {
    const draft = {
      kit: { voice: { tone: 3 } },
      needsYou: [],
      failed: [],
      temporaryWordmark: false,
      lookFonts: null,
    };
    await expect(store.save(brandId, draft)).rejects.toThrow(z.ZodError);
  });

  it('refuses a brand id that is not a UUIDv7, before any query', async () => {
    const draft = {
      kit: { voice: { tone: 'warm' } },
      needsYou: [],
      failed: [],
      temporaryWordmark: false,
      lookFonts: null,
    };
    await expect(store.save('Golpo Café', draft)).rejects.toThrow('not a brand id');
    await expect(store.load('Golpo Café')).rejects.toThrow('not a brand id');
    await expect(store.draft('Golpo Café')).rejects.toThrow('not a brand id');
    await expect(store.saveAnswers('Golpo Café', { sells: null }, '2026-12-05')).rejects.toThrow(
      'not a brand id',
    );
  });
});
