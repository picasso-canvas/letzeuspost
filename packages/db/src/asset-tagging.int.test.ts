// The tagging job's rows against real Postgres (#405, §09 `tagAsset`, §10 Licences, consent and credits, §13 Keeping
// workspaces apart), in `pnpm check:services` and CI's `services` job: only a processed picture of the job's workspace
// and brand is loaded; a fill writes each field only where the row's is still empty, and the people answer only as a
// yes, never consent, status or anything else; an agency edit made before the fill is kept; and a workspace's handle
// reaches nothing of another's, by id or by brand. Every row is this run's and is removed after it.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assetTagging, type TagFields } from './asset-tagging.ts';
import { createDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import { asset } from './schema.ts';

const { DATABASE_OWNER_URL: ownerUrl } = loadEnv('migrate');
const { DATABASE_URL: appUrl } = loadEnv('worker');

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;

interface Space {
  id: string;
  brandId: string;
  /** A second brand of the same workspace. */
  otherBrandId: string;
}
const ws: { a: Space; b: Space } = {
  a: { id: '', brandId: '', otherBrandId: '' },
  b: { id: '', brandId: '', otherBrandId: '' },
};
const ctx = (space: Space) => ({ workspaceId: space.id });

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  const space = async (label: string): Promise<Space> => {
    const one = async (query: string, values: unknown[]) =>
      String((await owner.query<{ id: string }>(query, values)).rows[0]?.id);
    const id = await one('insert into workspace (name, slug) values ($1, $2) returning id', [
      `Tagging ${label} ${run}`,
      `asset-tagging-${label}-${run}`,
    ]);
    const brand = (name: string) =>
      one('insert into brand (workspace_id, name_en) values ($1, $2) returning id', [id, name]);
    return {
      id,
      brandId: await brand(`Golpo Cafe ${label} ${run}`),
      otherBrandId: await brand(`Northwind ${label} ${run}`),
    };
  };
  ws.a = await space('a');
  ws.b = await space('b');
  db = createDb(appUrl);
}, 60_000);

afterAll(async () => {
  await db.close();
  // Deleting the workspaces removes their brands and assets.
  await owner.query('delete from workspace where id = any($1)', [[ws.a.id, ws.b.id]]);
  await owner.end();
});

type NewAsset = typeof asset.$inferInsert;

const sha = () => randomUUID().replaceAll('-', '').repeat(2);

/** A picture of `space`'s brand the `asset` job has processed: ready, with its hashes, and nothing tagged yet. */
function processed(space: Space, change: Partial<NewAsset> = {}): NewAsset {
  const id = randomUUIDv7();
  const brandId = change.brandId ?? space.brandId;
  return {
    id,
    workspaceId: space.id,
    brandId,
    kind: 'photo',
    storageKey: `ws/${space.id}/brands/${brandId}/assets/${id}/original`,
    source: 'own',
    status: 'ready',
    sha256: sha(),
    perceptualHash: 'a1b2c3d4e5f60718',
    sizeBytes: 48_000,
    ...change,
  };
}

/** Adds an asset as the app role, in `space`'s unit of work; its id. */
async function add(space: Space, row: NewAsset): Promise<string> {
  const [added] = await db
    .forWorkspace(ctx(space))
    .transaction((tx) => tx.insert(asset).values(row).returning({ id: asset.id }));
  if (added === undefined) throw new Error('asset not added');
  return added.id;
}

/** The asset's row as the owner role (which row-level security doesn't bind) finds it. */
async function rowOf(id: string) {
  const { rows } = await owner.query<Record<string, unknown>>(
    'select description, tags, people_present, consent, status, licence, credit, focus_x from asset where id = $1',
    [id],
  );
  return rows[0];
}

const answer: TagFields = {
  description: 'A plate of beef tehari with a boiled egg on a wooden table, in warm light.',
  tags: ['food', 'tehari', 'ভাত'],
  peoplePresent: true,
};

describe('loading an asset to tag', () => {
  it('finds a processed picture by its id and its brand’s, with what it holds', async () => {
    const id = await add(ws.a, processed(ws.a, { description: 'Ours', tags: ['menu'] }));
    expect(
      await assetTagging(db.forWorkspace(ctx(ws.a))).load({ brandId: ws.a.brandId, assetId: id }),
    ).toEqual({
      asset: {
        id,
        brandId: ws.a.brandId,
        description: 'Ours',
        tags: ['menu'],
        peoplePresent: null,
      },
    });
  });

  it('finds a client’s processed photo still waiting for the agency’s approval', async () => {
    const id = await add(ws.a, processed(ws.a, { source: 'client', status: 'waiting' }));
    const found = await assetTagging(db.forWorkspace(ctx(ws.a))).load({
      brandId: ws.a.brandId,
      assetId: id,
    });
    expect(found).toMatchObject({ asset: { id } });
  });

  it.each<[string, Partial<NewAsset>]>([
    [
      'still being processed',
      { status: 'waiting', sha256: null, perceptualHash: null, sizeBytes: null },
    ],
    ['rejected', { status: 'rejected', rejectReason: 'This file is too large: at most 20 MB.' }],
    [
      'a PDF (no perceptual hash)',
      { kind: 'document', perceptualHash: null, extractedText: 'Menu' },
    ],
  ])('skips an asset %s: no picture to tag', async (_, change) => {
    const id = await add(ws.a, processed(ws.a, change));
    expect(
      await assetTagging(db.forWorkspace(ctx(ws.a))).load({ brandId: ws.a.brandId, assetId: id }),
    ).toEqual({
      skip: 'no-picture',
    });
  });

  it('finds nothing under another brand of the workspace, or of another workspace', async () => {
    const id = await add(ws.a, processed(ws.a));
    const inA = assetTagging(db.forWorkspace(ctx(ws.a)));
    expect(await inA.load({ brandId: ws.a.otherBrandId, assetId: id })).toEqual({
      skip: 'missing',
    });
    const inB = assetTagging(db.forWorkspace(ctx(ws.b)));
    expect(await inB.load({ brandId: ws.a.brandId, assetId: id })).toEqual({ skip: 'missing' });
    expect(await inB.load({ brandId: ws.b.brandId, assetId: id })).toEqual({ skip: 'missing' });
  });
});

describe('filling an asset', () => {
  it('writes the answer into an untagged picture, and nothing else', async () => {
    const id = await add(ws.a, processed(ws.a));
    expect(await assetTagging(db.forWorkspace(ctx(ws.a))).fill(id, answer)).toBe(true);
    expect(await rowOf(id)).toEqual({
      description: answer.description,
      tags: answer.tags,
      people_present: true,
      consent: false,
      status: 'ready',
      licence: null,
      credit: null,
      focus_x: null,
    });
  });

  it('never overwrites what the agency filled in, a "no people" included', async () => {
    const id = await add(
      ws.a,
      processed(ws.a, { description: 'Our signature tehari', peoplePresent: false }),
    );
    expect(await assetTagging(db.forWorkspace(ctx(ws.a))).fill(id, answer)).toBe(true);
    expect(await rowOf(id)).toMatchObject({
      description: 'Our signature tehari',
      tags: answer.tags,
      people_present: false,
    });
  });

  it('never writes a people answer of "no": the row stays unanswered, so the asset still needs consent', async () => {
    const id = await add(ws.a, processed(ws.a));
    const sneaky = { ...answer, peoplePresent: false } as unknown as TagFields;
    await assetTagging(db.forWorkspace(ctx(ws.a))).fill(id, sneaky);
    expect(await rowOf(id)).toMatchObject({ people_present: null, consent: false });
  });

  it('keeps an agency edit made after the load and before the fill, and writes nothing on a second fill', async () => {
    const id = await add(ws.a, processed(ws.a));
    const rows = assetTagging(db.forWorkspace(ctx(ws.a)));
    await rows.load({ brandId: ws.a.brandId, assetId: id });
    await db
      .forWorkspace(ctx(ws.a))
      .transaction((tx) =>
        tx.update(asset).set({ description: 'Edited by the agency' }).where(eq(asset.id, id)),
      );
    expect(await rows.fill(id, answer)).toBe(true);
    expect(await rowOf(id)).toMatchObject({
      description: 'Edited by the agency',
      tags: answer.tags,
    });
    expect(await rows.fill(id, { ...answer, tags: ['other'] })).toBe(false);
    expect(await rowOf(id)).toMatchObject({ tags: answer.tags });
  });

  it('writes nothing into a picture that is rejected or not processed', async () => {
    const rejected = await add(
      ws.a,
      processed(ws.a, { status: 'rejected', rejectReason: 'Refused.' }),
    );
    const waiting = await add(
      ws.a,
      processed(ws.a, { status: 'waiting', sha256: null, perceptualHash: null }),
    );
    const rows = assetTagging(db.forWorkspace(ctx(ws.a)));
    expect(await rows.fill(rejected, answer)).toBe(false);
    expect(await rows.fill(waiting, answer)).toBe(false);
    expect(await rowOf(rejected)).toMatchObject({ description: null, tags: [] });
    expect(await rowOf(waiting)).toMatchObject({ description: null, tags: [] });
  });

  it('reaches nothing of another workspace: B’s asset filled from A’s handle stays as it was', async () => {
    const theirs = await add(ws.b, processed(ws.b));
    expect(await assetTagging(db.forWorkspace(ctx(ws.a))).fill(theirs, answer)).toBe(false);
    expect(await rowOf(theirs)).toMatchObject({
      description: null,
      tags: [],
      people_present: null,
    });
  });
});
