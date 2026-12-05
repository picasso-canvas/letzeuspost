// The asset's tagging job (#405, §09 `tagAsset`; §10 Picking images, Licences, consent and credits; §22 Controls 1, 4
// and 8), on the mock provider, with the bucket and the asset row in memory. The row in memory is filled as packages/db's
// store fills it (its `emptyOnly`: each field only while it is still empty, a people answer only as a yes), so the
// agency's own description, tags or people answer are never overwritten, the model's "no people" never lifts the
// consent gate, and a rerun calls no model. tests/journeys/brand-ai.int.test.ts runs it on the real store and bucket.
import { randomUUIDv7 } from 'node:crypto';
import { createRunner, mockProvider, type AiFixture, type AiScope, type UsageRow } from '@lzp/ai';
import {
  emptyOnly,
  type AssetTagging,
  type AssetToTag,
  type JobContext,
  type Scoped,
  type TagFields,
} from '@lzp/db';
import { assetKey, UploadLimitError, type Storage } from '@lzp/storage';
import { describe, expect, it } from 'vitest';
import { isUsableInPost } from '../../../packages/core/src/brand/asset.ts';
import {
  tagAssetAnswers,
  tagAssetRecording,
  type TagAssetPicture,
} from '../../../packages/ai/src/tasks/tag-asset.fixtures.ts';
import { PICTURE_LABEL, tagAsset } from '../../../packages/ai/src/tasks/tag-asset.ts';
import { AssetTagError, assetTagJob, MAX_TAG_IMAGE_BYTES, type CostCap } from './asset-tag-job.ts';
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

/** One row in memory, filled as packages/db's `assetTagging` fills it. */
function fakeStore(id: string, brandId: string, row: Row) {
  const fills: TagFields[] = [];
  const store: AssetTagging = {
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
      if (assetId !== id || !row.picture) return Promise.resolve(false);
      const written = emptyOnly(row, fields);
      Object.assign(row, written);
      return Promise.resolve(Object.keys(written).length > 0);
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

/** A cost cap with room left: the default of `setUp`. */
const roomLeft: CostCap = () => Promise.resolve(true);

interface SetUp {
  /** The mock's recordings; the food photo's by default. */
  fixtures?: readonly AiFixture[];
  row?: Row;
  /** The 1600 copy in the bucket; the default `COPY`, or none. */
  copy?: Uint8Array | null;
  storage?: Pick<Storage, 'get'>;
  /** Runs while the model is answering, as an agency edit at that moment would. */
  whileAnswering?: () => void;
  /** The cost-cap check; `roomLeft` by default, and none at all when null. */
  underCostCap?: CostCap | null;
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
  const capChecks: AiScope[] = [];
  const cap = options.underCostCap === undefined ? roomLeft : options.underCostCap;
  const handler = assetTagJob({
    runTask: async (task, input) => {
      const answer = runner.runTask(task, input);
      options.whileAnswering?.();
      return answer;
    },
    storage,
    store: () => store,
    ...(cap === null
      ? {}
      : {
          underCostCap: (scope: AiScope) => {
            capChecks.push(scope);
            return cap(scope);
          },
        }),
    log: (event, fields = {}) => {
      lines.push({ event, fields });
    },
  });
  const unused: Scoped = {
    transaction: () => Promise.reject(new Error('the row is in memory here')),
  };
  const run = (change: Partial<JobContext<'ai'>> = {}) =>
    handler({
      jobId: randomUUIDv7(),
      payload: { workspaceId, brandId, assetId: id },
      db: unused,
      retryCount: 0,
      lastAttempt: false,
      ...change,
    });
  return { id, brandId, row, fills, mock, usage, gets, copyKey, lines, capChecks, run };
}

/** What `picture`'s recorded answer leaves in an empty row: its description and tags, and its people answer if yes. */
const tagged = (picture: TagAssetPicture): Partial<Row> => ({
  description: tagAssetAnswers[picture].description,
  tags: tagAssetAnswers[picture].tags,
  peoplePresent: tagAssetAnswers[picture].peoplePresent ? true : null,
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
  it('fills its description and tags from the answer', async () => {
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
  ] as const)(
    '%s the model says has no people: still unanswered, so not usable until the agency says so (Cerberus F1)',
    async (_, picture) => {
      const { row, run, fills } = setUp({ fixtures: [tagAssetRecording(picture)] });
      expect(usableInPost(row)).toBe(false); // untagged: people count as there (§10)
      await run();
      expect(fills.every((fields) => !('peoplePresent' in fields))).toBe(true);
      expect(row.peoplePresent).toBeNull();
      expect(usableInPost(row)).toBe(false);
      row.peoplePresent = false; // an agency member answers "no people"
      expect(usableInPost(row)).toBe(true);
    },
  );

  it('a face photo: people present, consent left to the agency, so it needs the consent tick', async () => {
    const { row, run, fills } = setUp({ fixtures: [tagAssetRecording('face')] });
    await run();
    expect(row).toMatchObject({ ...tagged('face'), peoplePresent: true, consent: false });
    expect(fills.every((fields) => !('consent' in fields))).toBe(true);
    expect(usableInPost(row)).toBe(false);
    row.consent = true; // the agency ticks it
    expect(usableInPost(row)).toBe(true);
  });
});

describe('the cost cap (§22 Controls 8)', () => {
  it('is checked for the asset’s workspace and brand before the model is called', async () => {
    const { run, capChecks, brandId, mock } = setUp();
    await run();
    expect(capChecks).toEqual([{ workspaceId, brandId }]);
    expect(mock.calls).toHaveLength(1);
  });

  it('when reached, leaves the asset untagged with no model call, and the job ends', async () => {
    const { run, row, mock, gets, lines } = setUp({ underCostCap: () => Promise.resolve(false) });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(gets).toEqual([]);
    expect(row).toEqual(emptyRow());
    expect(lines.at(-1)).toMatchObject({ event: 'asset.untagged', fields: { reason: 'cost-cap' } });
  });

  it('when none is supplied, fails closed: no model call, nothing read or written', async () => {
    const { run, row, mock, gets, fills, lines } = setUp({ underCostCap: null });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(gets).toEqual([]);
    expect(fills).toEqual([]);
    expect(row).toEqual(emptyRow());
    expect(lines.at(-1)).toMatchObject({
      event: 'asset.untagged',
      fields: { reason: 'no-cost-cap' },
    });
  });

  it('when the check itself fails, the run fails with a code only and is retried, with no model call', async () => {
    const { run, mock, lines } = setUp({
      underCostCap: () => Promise.reject(new Error('ws/x: connection reset')),
    });
    const error = await failureOf(run());
    expect(error).toBeInstanceOf(AssetTagError);
    expect(mock.calls).toHaveLength(0);
    expect(lines.at(-1)).toMatchObject({ event: 'asset.tag-retry', fields: { error: 'Error' } });
  });
});

describe('what the agency filled in', () => {
  it('is never overwritten: a description and a "no people" kept, the empty tags filled', async () => {
    const agency = { description: 'Our signature tehari, Dhanmondi branch', peoplePresent: false };
    const { row, run } = setUp({
      fixtures: [tagAssetRecording('face')],
      row: { ...emptyRow(), ...agency },
    });
    await run();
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

describe('running again', () => {
  it('calls no model and changes nothing once the asset is tagged, its people answer left to the agency', async () => {
    const { row, run, mock, lines } = setUp();
    await run();
    expect(row.peoplePresent).toBeNull();
    const after = { ...row };
    await run(); // the mock holds one answer: a second call would be refused
    expect(mock.calls).toHaveLength(1);
    expect(row).toEqual(after);
    expect(lines.at(-1)?.event).toBe('asset.tag-skipped');
    expect(lines.at(-1)?.fields).toMatchObject({ reason: 'tagged' });
  });

  it('calls no model when the agency has given a description and tags already', async () => {
    const { run, mock, capChecks } = setUp({
      row: { ...emptyRow(), description: 'd', tags: ['x'] },
    });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(capChecks).toEqual([]);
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

describe('a job of the ai queue that names no asset (a batch’s, whose tasks come later)', () => {
  it('is refused with a code only: no row read, no cap checked, no model called', async () => {
    const { run, mock, capChecks, gets, fills, lines } = setUp();
    const error = await failureOf(
      run({ payload: { workspaceId, batchId: randomUUIDv7(), postId: randomUUIDv7() } }),
    );
    expect(error).toBeInstanceOf(AssetTagError);
    expect(error.message).toBe('asset tagging failed (not-an-asset)');
    expect([mock.calls, capChecks, gets, fills]).toEqual([[], [], [], []]);
    expect(lines.at(-1)).toMatchObject({ event: 'ai.refused', fields: { reason: 'not-an-asset' } });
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
