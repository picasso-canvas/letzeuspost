// The kit draft's store against real Postgres (#407, §06 Every way to start a kit, §13 Keeping workspaces apart;
// Zeus's decisions 1 and 2), in `pnpm check:services` and CI's `services` job: it loads a brand's current kit, its
// answers and its ready files (newest first, within the limits); a draft is one row per brand, so saving again
// replaces it and adds none; and a workspace's handle reaches nothing of another's, by brand id. Every row is this
// run's and is removed after it.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db.ts';
import { migrate } from '../migrate.ts';
import { kitDrafts, type DraftToSave } from './kit-draft.ts';

const { DATABASE_OWNER_URL: ownerUrl } = loadEnv('migrate');
const { DATABASE_URL: appUrl } = loadEnv('worker');

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;

interface Space {
  id: string;
  brandId: string;
}
const ws: { a: Space; b: Space } = { a: { id: '', brandId: '' }, b: { id: '', brandId: '' } };

const schemas = {
  kit: z.looseObject({ voice: z.looseObject({}) }),
  answers: z.strictObject({ sells: z.string().nullable(), colours: z.string().nullable() }),
};
const storeOf = (space: Space) =>
  kitDrafts(db.forWorkspace({ workspaceId: space.id }), schemas, {
    screenshots: 2,
    documents: 2,
  });

const sha = () => randomUUID().replaceAll('-', '').repeat(2);
const phash = () => randomUUID().replaceAll('-', '').slice(0, 16);

/** Adds an asset of `space`'s brand as the owner role, `minutesAgo` old; its id. */
async function addAsset(
  space: Space,
  kind: string,
  minutesAgo: number,
  change: { status?: string; extractedText?: string | null; picture?: boolean } = {},
): Promise<string> {
  const id = randomUUIDv7();
  const picture = change.picture ?? kind !== 'document';
  await owner.query(
    `insert into asset (id, workspace_id, brand_id, kind, storage_key, source, status, sha256, perceptual_hash,
       extracted_text, created_at)
     values ($1, $2, $3, $4, $5, 'own', $6, $7, $8, $9, now() - make_interval(mins => $10))`,
    [
      id,
      space.id,
      space.brandId,
      kind,
      `ws/${space.id}/brands/${space.brandId}/assets/${id}/original`,
      change.status ?? 'ready',
      sha(),
      picture ? phash() : null,
      change.extractedText ?? null,
      minutesAgo,
    ],
  );
  return id;
}

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  const space = async (label: string): Promise<Space> => {
    const one = async (query: string, values: unknown[]) =>
      String((await owner.query<{ id: string }>(query, values)).rows[0]?.id);
    const id = await one('insert into workspace (name, slug) values ($1, $2) returning id', [
      `Kit draft ${label} ${run}`,
      `kit-draft-${label}-${run}`,
    ]);
    const brandId = await one(
      'insert into brand (workspace_id, name_en) values ($1, $2) returning id',
      [id, `Golpo Cafe ${label} ${run}`],
    );
    return { id, brandId };
  };
  ws.a = await space('a');
  ws.b = await space('b');
  db = createDb(appUrl);
}, 60_000);

afterAll(async () => {
  await db.close();
  // Deleting the workspaces removes their brands, assets, kit versions and drafts.
  await owner.query('delete from workspace where id = any($1)', [[ws.a.id, ws.b.id]]);
  await owner.end();
});

const draft = (tone: string): DraftToSave => ({
  kit: { voice: { tone } },
  needsYou: ['facts.locations'],
  failed: ['extractSource:x'],
  temporaryWordmark: true,
  lookFonts: { en: { heading: 'Nunito', body: 'Nunito' } },
});

describe('kitDrafts: a brand’s answers', () => {
  it('saves them on the brand, with their day, and loads them back', async () => {
    const store = storeOf(ws.a);
    await store.saveAnswers(ws.a.brandId, { sells: 'Tea', colours: null }, '2026-12-05');
    const loaded = await store.load(ws.a.brandId);
    expect(loaded?.answers).toEqual({ sells: 'Tea', colours: null });
    expect(loaded?.answersOn).toBe('2026-12-05');
  });

  it('saves nothing on another workspace’s brand', async () => {
    await expect(
      storeOf(ws.a).saveAnswers(ws.b.brandId, { sells: 'Spam', colours: null }, '2026-12-05'),
    ).rejects.toThrow('no such brand');
    const { rows } = await owner.query('select answers from brand where id = $1', [ws.b.brandId]);
    expect(rows).toEqual([{ answers: null }]);
  });
});

describe('kitDrafts: what a draft reads', () => {
  it('loads the brand’s current kit, its newest ready logo, screenshots and documents, within the limits', async () => {
    const store = storeOf(ws.a);
    await owner.query(
      'insert into brand_kit_version (workspace_id, brand_id, version, kit) values ($1, $2, 1, $3)',
      [ws.a.id, ws.a.brandId, JSON.stringify({ voice: { tone: 'old' } })],
    );
    await owner.query(
      'insert into brand_kit_version (workspace_id, brand_id, version, kit) values ($1, $2, 2, $3)',
      [ws.a.id, ws.a.brandId, JSON.stringify({ voice: { tone: 'current' } })],
    );
    await owner.query('update brand set current_kit_version = 2 where id = $1', [ws.a.brandId]);
    await addAsset(ws.a, 'logo', 30);
    const logo = await addAsset(ws.a, 'logo', 10);
    await addAsset(ws.a, 'logo', 1, { status: 'waiting' });
    await addAsset(ws.a, 'example', 30);
    const shot2 = await addAsset(ws.a, 'example', 20);
    const shot1 = await addAsset(ws.a, 'example', 5);
    await addAsset(ws.a, 'example', 1, { status: 'rejected' });
    await addAsset(ws.a, 'document', 30, { extractedText: 'Old menu' });
    const doc2 = await addAsset(ws.a, 'document', 20, { extractedText: 'Price list' });
    const doc1 = await addAsset(ws.a, 'document', 5, { extractedText: 'Menu' });
    await addAsset(ws.a, 'document', 2, { extractedText: null, picture: true });
    await addAsset(ws.a, 'photo', 1);
    // B's files never show in A's draft.
    await addAsset(ws.b, 'logo', 0);

    const loaded = await store.load(ws.a.brandId);
    expect(loaded?.brand).toEqual({ id: ws.a.brandId, nameEn: `Golpo Cafe a ${run}` });
    expect(loaded?.kit).toEqual({ voice: { tone: 'current' } });
    expect(loaded?.logo?.id).toBe(logo);
    expect(loaded?.screenshots.map(({ id }) => id)).toEqual([shot1, shot2]);
    expect(loaded?.documents.map(({ id, text }) => [id, text])).toEqual([
      [doc1, 'Menu'],
      [doc2, 'Price list'],
    ]);
  });

  it('loads a brand with nothing yet: no kit, no answers, no files', async () => {
    const loaded = await storeOf(ws.b).load(ws.b.brandId);
    expect(loaded).toMatchObject({
      kit: null,
      answers: null,
      answersOn: null,
      screenshots: [],
      documents: [],
    });
    expect(loaded?.logo?.id).toBeDefined(); // the one B logo above
  });

  it('finds nothing of another workspace’s brand', async () => {
    expect(await storeOf(ws.a).load(ws.b.brandId)).toBeNull();
    expect(await storeOf(ws.b).load(ws.a.brandId)).toBeNull();
  });
});

describe('kitDrafts: a draft is one row per brand', () => {
  it('saves a draft, and saving again replaces it: one row, the newer one', async () => {
    const store = storeOf(ws.a);
    await store.save(ws.a.brandId, draft('first'));
    await store.save(ws.a.brandId, { ...draft('second'), failed: [], temporaryWordmark: false });
    const { rows } = await owner.query<{ n: number }>(
      'select count(*)::int as n from brand_kit_draft where brand_id = $1',
      [ws.a.brandId],
    );
    expect(rows[0]?.n).toBe(1);
    expect(await store.draft(ws.a.brandId)).toMatchObject({
      kit: { voice: { tone: 'second' } },
      needsYou: ['facts.locations'],
      failed: [],
      temporaryWordmark: false,
      lookFonts: { en: { heading: 'Nunito', body: 'Nunito' } },
    });
  });

  it('writes no draft for another workspace’s brand, and reads none of its', async () => {
    await storeOf(ws.b).save(ws.b.brandId, draft('b’s own'));
    await expect(storeOf(ws.a).save(ws.b.brandId, draft('crossed'))).rejects.toThrow(
      'no such brand',
    );
    expect(await storeOf(ws.a).draft(ws.b.brandId)).toBeNull();
    const { rows } = await owner.query('select kit from brand_kit_draft where brand_id = $1', [
      ws.b.brandId,
    ]);
    expect(rows).toEqual([{ kit: { voice: { tone: 'b’s own' } } }]);
  });
});
