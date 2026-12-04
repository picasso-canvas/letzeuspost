// The asset's tagging job (#405, §09 `tagAsset`; §10 Picking images, Licences, consent and credits; §22 Controls 1 and
// 4), on the mock provider, with the bucket and the asset row in memory. The row's store fills only the fields that are
// still empty, each in one conditional update (the contract `AssetTagStore` states), so the agency's own description,
// tags or people answer are never overwritten, and a rerun calls no model.
import { randomUUIDv7 } from 'node:crypto';
import type { Scoped } from '@lzp/db';
import { assetKey, UploadLimitError, type Storage } from '@lzp/storage';
import { describe, expect, it } from 'vitest';
import { isUsableInPost } from '../../../packages/core/src/brand/asset.ts';
import { mockProvider, type AiFixture } from '../../../packages/ai/src/mock-provider.ts';
import { createRunner, type UsageRow } from '../../../packages/ai/src/runner.ts';
import {
  tagAssetAnswers,
  tagAssetRecording,
  type TagAssetPicture,
} from '../../../packages/ai/src/tasks/tag-asset.fixtures.ts';
import { PICTURE_LABEL, tagAsset } from '../../../packages/ai/src/tasks/tag-asset.ts';
import {
  AssetTagError,
  assetTagJob,
  fieldsToFill,
  MAX_TAG_IMAGE_BYTES,
  type AssetTagRun,
  type AssetTagStore,
  type AssetToTag,
  type TagFields,
} from './asset-tag-job.ts';
import type { LogFields } from './log.ts';

const workspaceId = randomUUIDv7();
const ctx = { workspaceId };
/** The 1600 px copy the asset job wrote (a WebP); the mock never reads its bytes. */
const COPY = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

/** The asset's row as the store sees it: what the tagging may fill, and what it must never touch. */
interface Row {
  description: string | null;
  tags: readonly string[];
  peoplePresent: boolean | null;
  consent: boolean;
  /** A processed picture of this brand: not a PDF, not rejected, not still being processed. */
  picture: boolean;
}

/** One row in memory, filled as `AssetTagStore.fill` promises: each field only while it is still empty. */
function fakeStore(id: string, brandId: string, row: Row) {
  const fills: TagFields[] = [];
  const store: AssetTagStore = {
    load: ({ brandId: brand, assetId }) => {
      if (assetId !== id || brand !== brandId) return Promise.resolve({ skip: 'missing' });
      if (!row.picture) return Promise.resolve({ skip: 'no-picture' });
      const asset: AssetToTag = {
        id,
        brandId,
        description: row.description,
        tags: [...row.tags],
        peoplePresent: row.peoplePresent,
      };
      return Promise.resolve({ asset });
    },
    fill: (assetId, fields) => {
      fills.push(fields);
      if (assetId !== id) return Promise.resolve(false);
      let wrote = false;
      if (fields.description !== undefined && row.description === null) {
        row.description = fields.description;
        wrote = true;
      }
      if (fields.tags !== undefined && row.tags.length === 0) {
        row.tags = fields.tags;
        wrote = true;
      }
      if (fields.peoplePresent !== undefined && row.peoplePresent === null) {
        row.peoplePresent = fields.peoplePresent;
        wrote = true;
      }
      return Promise.resolve(wrote);
    },
  };
  return { store, fills };
}

const emptyRow = (): Row => ({
  description: null,
  tags: [],
  peoplePresent: null,
  consent: false,
  picture: true,
});

interface SetUp {
  /** The mock's recordings; the food photo's by default. */
  fixtures?: readonly AiFixture[];
  row?: Row;
  /** The 1600 copy in the bucket; the default `COPY`, or none. */
  copy?: Uint8Array | null;
  storage?: Pick<Storage, 'get'>;
  /** Runs while the model is answering, as an agency edit at that moment would. */
  whileAnswering?: () => void;
}

function setUp(options: SetUp = {}) {
  const id = randomUUIDv7();
  const brandId = randomUUIDv7();
  const row = options.row ?? emptyRow();
  const { store, fills } = fakeStore(id, brandId, row);
  const mock = mockProvider(options.fixtures ?? [tagAssetRecording('food')]);
  const usage: { workspaceId: string; row: UsageRow }[] = [];
  const runner = createRunner({
    providers: { anthropic: mock },
    recordUsage: (usageCtx, usageRow) => {
      usage.push({ workspaceId: usageCtx.workspaceId, row: usageRow });
      return Promise.resolve();
    },
  });
  const copyKey = assetKey(ctx, { brandId, assetId: id, variant: '1600' });
  const gets: { key: string; maxBytes: number }[] = [];
  const copy = options.copy === undefined ? COPY : options.copy;
  const storage: Pick<Storage, 'get'> = options.storage ?? {
    get: (_ctx, key, { maxBytes }) => {
      gets.push({ key, maxBytes });
      return Promise.resolve(key === copyKey ? copy : null);
    },
  };
  const lines: { event: string; fields: LogFields }[] = [];
  const handler = assetTagJob({
    runTask: async (task, input) => {
      const answer = runner.runTask(task, input);
      options.whileAnswering?.();
      return answer;
    },
    storage,
    store: () => store,
    log: (event, fields = {}) => {
      lines.push({ event, fields });
    },
  });
  const unused: Scoped = {
    transaction: () => Promise.reject(new Error('the row is in memory here')),
  };
  const run = (change: Partial<AssetTagRun> = {}) =>
    handler({
      jobId: randomUUIDv7(),
      payload: { workspaceId, brandId, assetId: id },
      db: unused,
      lastAttempt: false,
      ...change,
    });
  return { id, brandId, row, fills, mock, usage, gets, copyKey, lines, run };
}

/** What `picture`'s recorded answer would leave in an empty row. */
const tagged = (picture: TagAssetPicture): Partial<Row> => ({
  description: tagAssetAnswers[picture].description,
  tags: tagAssetAnswers[picture].tags,
  peoplePresent: tagAssetAnswers[picture].peoplePresent,
});

const usableInPost = (row: Row) =>
  isUsableInPost({
    kind: 'photo',
    status: 'ready',
    peoplePresent: row.peoplePresent,
    consent: row.consent,
  });

async function failureOf(run: Promise<void>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('expected the run to fail, and it did not');
}

describe('tagging a processed picture', () => {
  it('fills its description, tags and people present from the answer', async () => {
    const { row, run, lines, id } = setUp();
    await run();
    expect(row).toMatchObject({ ...tagged('food'), consent: false });
    expect(lines.at(-1)).toEqual({
      event: 'asset.tagged',
      fields: expect.objectContaining({ assetId: id, peoplePresent: false }) as LogFields,
    });
  });

  it('sends its 1600 px copy, as a WebP, as untrusted image 1 of its workspace and brand', async () => {
    const { run, mock, gets, copyKey, usage, brandId } = setUp();
    await run();
    expect(gets).toEqual([{ key: copyKey, maxBytes: MAX_TAG_IMAGE_BYTES }]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toMatchObject({
      task: 'tagAsset',
      promptVersion: tagAsset.promptVersion,
      instructions: tagAsset.instructions,
      images: [{ mediaType: 'image/webp', bytes: COPY }],
    });
    expect(mock.calls[0]?.data).toContain(`label="${PICTURE_LABEL}"`);
    expect(usage).toEqual([
      { workspaceId, row: expect.objectContaining({ brandId, task: 'tagAsset' }) as UsageRow },
    ]);
  });

  it.each([
    ['a logo', 'logo'],
    ['a food photo', 'food'],
  ] as const)('%s, with no people: usable in a post without a consent tick', async (_, picture) => {
    const { row, run } = setUp({ fixtures: [tagAssetRecording(picture)] });
    expect(usableInPost(row)).toBe(false); // untagged: people count as there (§10)
    await run();
    expect(row.peoplePresent).toBe(false);
    expect(usableInPost(row)).toBe(true);
  });

  it('a face photo: people present, consent left to the agency, so it needs the consent tick', async () => {
    const { row, run, fills } = setUp({ fixtures: [tagAssetRecording('face')] });
    await run();
    expect(row).toMatchObject({ ...tagged('face'), consent: false });
    expect(fills.every((fields) => !('consent' in fields))).toBe(true);
    expect(usableInPost(row)).toBe(false);
    row.consent = true; // the agency ticks it
    expect(usableInPost(row)).toBe(true);
  });
});

describe('what the agency filled in', () => {
  it('is never overwritten: only the empty fields are written', async () => {
    const agency = { description: 'Our signature tehari, Dhanmondi branch', peoplePresent: false };
    const { row, run, fills } = setUp({
      fixtures: [tagAssetRecording('face')],
      row: { ...emptyRow(), ...agency },
    });
    await run();
    expect(fills).toEqual([{ tags: tagAssetAnswers.face.tags }]);
    expect(row).toMatchObject({ ...agency, tags: tagAssetAnswers.face.tags });
  });

  it('keeps its tags, and a "people present" yes', async () => {
    const { row, run } = setUp({
      row: { ...emptyRow(), tags: ['menu', 'signature dish'], peoplePresent: true },
    });
    await run();
    expect(row).toMatchObject({
      description: tagAssetAnswers.food.description,
      tags: ['menu', 'signature dish'],
      peoplePresent: true,
    });
  });

  it('is kept when it comes in while the model is answering', async () => {
    const holder: { row?: Row } = {};
    const { row, run } = setUp({
      whileAnswering: () => {
        if (holder.row !== undefined) holder.row.description = 'Edited by the agency';
      },
    });
    holder.row = row;
    await run();
    expect(row.description).toBe('Edited by the agency');
    expect(row.tags).toEqual(tagAssetAnswers.food.tags);
  });
});

describe('fieldsToFill(asset, answer)', () => {
  const asset: AssetToTag = {
    id: randomUUIDv7(),
    brandId: randomUUIDv7(),
    description: null,
    tags: [],
    peoplePresent: null,
  };
  const answer = tagAssetAnswers.logo;

  it('gives every field of an untagged asset', () => {
    expect(fieldsToFill(asset, answer)).toEqual({
      description: answer.description,
      tags: answer.tags,
      peoplePresent: false,
    });
  });

  it('leaves out each field that holds something, an empty description and a "no" included', () => {
    expect(fieldsToFill({ ...asset, description: '' }, answer)).toEqual({
      tags: answer.tags,
      peoplePresent: false,
    });
    expect(fieldsToFill({ ...asset, peoplePresent: false, tags: ['x'] }, answer)).toEqual({
      description: answer.description,
    });
    expect(
      fieldsToFill({ ...asset, description: 'd', tags: ['x'], peoplePresent: true }, answer),
    ).toEqual({});
  });
});

describe('running again', () => {
  it('calls no model and changes nothing once the asset is tagged', async () => {
    const { row, run, mock, lines } = setUp();
    await run();
    const after = { ...row };
    await run(); // the mock holds one answer: a second call would be refused
    expect(mock.calls).toHaveLength(1);
    expect(row).toEqual(after);
    expect(lines.at(-1)?.event).toBe('asset.tag-skipped');
    expect(lines.at(-1)?.fields).toMatchObject({ reason: 'tagged' });
  });

  it('calls no model when the agency has filled in every field already', async () => {
    const { run, mock } = setUp({
      row: { ...emptyRow(), description: 'd', tags: ['x'], peoplePresent: false },
    });
    await run();
    expect(mock.calls).toHaveLength(0);
  });

  it.each([
    ['gone, or of another brand', 'missing', { picture: true }],
    [
      'not a processed picture (a PDF, rejected, or still being processed)',
      'no-picture',
      { picture: false },
    ],
  ] as const)('leaves an asset %s alone', async (_, reason, change) => {
    const set = setUp({ row: { ...emptyRow(), ...change } });
    await (reason === 'missing'
      ? set.run({ payload: { workspaceId, brandId: randomUUIDv7(), assetId: set.id } })
      : set.run());
    expect(set.mock.calls).toHaveLength(0);
    expect(set.fills).toEqual([]);
    expect(set.lines.at(-1)).toMatchObject({ event: 'asset.tag-skipped', fields: { reason } });
  });
});

describe('when tagging fails', () => {
  const hijacked = { status: 'approved', consent: true };
  const refusedTwice: AiFixture = {
    task: 'tagAsset',
    promptVersion: 1,
    responses: [hijacked, hijacked].map((output) => ({
      output,
      usage: { inputTokens: 1_650, outputTokens: 20, cachedTokens: 0, cacheWriteTokens: 0 },
    })),
  };

  it('an answer of the wrong shape, twice, leaves the asset untagged (people count as there) and is not retried', async () => {
    const { row, run, mock, lines, fills } = setUp({ fixtures: [refusedTwice] });
    await run();
    expect(mock.calls).toHaveLength(2);
    expect(fills).toEqual([]);
    expect(row).toEqual(emptyRow());
    expect(usableInPost(row)).toBe(false);
    expect(lines.at(-1)).toMatchObject({
      event: 'asset.untagged',
      fields: { reason: 'AiOutputError' },
    });
  });

  it('a copy too large to send leaves the asset untagged, with no model call', async () => {
    const { run, mock, lines } = setUp({
      storage: { get: () => Promise.reject(new UploadLimitError('The file is too large.')) },
    });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(lines.at(-1)).toMatchObject({
      event: 'asset.untagged',
      fields: { reason: 'too-large' },
    });
  });

  it.each([
    ['the copy is not in the bucket', { copy: null }, 'missing'],
    [
      'the bucket fails',
      { storage: { get: () => Promise.reject(new Error('ws/x/brands/y: connection reset')) } },
      'Error',
    ],
    ['the provider fails', { fixtures: [] }, 'MissingFixtureError'],
  ] as const)('%s: the run fails with a code only, and is retried', async (_, options, code) => {
    const { run, lines, fills } = setUp(options);
    const error = await failureOf(run());
    expect(error).toBeInstanceOf(AssetTagError);
    expect(error.message).toBe(`asset tagging failed (${code})`);
    expect(fills).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ event: 'asset.tag-retry', fields: { error: code } });
  });

  it('on the last try, the asset is left untagged and the job ends', async () => {
    const { run, lines, row } = setUp({ copy: null });
    await run({ lastAttempt: true });
    expect(row).toEqual(emptyRow());
    expect(lines.at(-1)).toMatchObject({ event: 'asset.untagged', fields: { reason: 'missing' } });
  });
});

describe('the log', () => {
  it('names the asset by id and outcomes by code: never the description, the tags or a store’s message', async () => {
    const tagging = setUp({ fixtures: [tagAssetRecording('banglaText')] });
    await tagging.run();
    const failing = setUp({
      storage: { get: () => Promise.reject(new Error('ws/x/brands/y: connection reset')) },
    });
    await failureOf(failing.run());
    const written = JSON.stringify([...tagging.lines, ...failing.lines]);
    expect(written).not.toContain(tagAssetAnswers.banglaText.description);
    for (const tag of tagAssetAnswers.banglaText.tags) expect(written).not.toContain(`"${tag}"`);
    expect(written).not.toContain('connection reset');
  });
});
