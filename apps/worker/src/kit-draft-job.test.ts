// The kit draft job (#407, §06 Every way to start a kit, Missing pieces, The brand editor; §09 extractSource and
// brandProfile; §22 Controls 8), on the mock provider, with the brand's rows and the bucket in memory. The pictures are
// real PNGs, so the colours are sampled as the worker samples them. The store in memory keeps one draft per brand,
// as packages/db's does (its upsert). tests/journeys/brand-ai.int.test.ts runs the job on the real store and bucket.
import { randomUUIDv7 } from 'node:crypto';
import { createRunner, mockProvider, type AiFixture, type AiScope } from '@lzp/ai';
import type { JobContext, Scoped } from '@lzp/db';
import { assetKey, UploadLimitError, type Storage } from '@lzp/storage';
import { describe, expect, it } from 'vitest';
import {
  BrandKitSchema,
  TEMPORARY_WORDMARK,
  type BrandKit,
} from '../../../packages/core/src/brand/index.ts';
import { MAX_SOURCE_CHARS } from '../../../packages/ai/src/tasks/extract-source.ts';
import type { Answers } from '../../../packages/ai/src/tasks/brand-profile.ts';
import type {
  DraftToSave,
  KitDraftInputs,
  KitDrafts,
} from '../../../packages/db/src/jobs/kit-draft.ts';
import { png } from './asset-fixtures.ts';
import {
  ANSWERS,
  FOUND_FONTS,
  kitDraftRecordings,
  MENU_TEXT,
  menuRead,
  profileAnswer,
  WRONG_SHAPE,
} from './kit-draft-fixtures.ts';
import { KitDraftError, kitDraftJob, MAX_DRAFT_IMAGE_BYTES } from './kit-draft-job.ts';
import type { CostCap } from './asset-tag-job.ts';
import type { LogFields } from './log.ts';

const workspaceId = randomUUIDv7();
const ctx = { workspaceId };
const NOW = new Date('2026-12-05T09:30:00.000Z');
const AT = NOW.toISOString();

/** One colour, filling the picture: its sampled colour is that colour. */
const solid = (rgb: readonly [number, number, number]) => png(32, 32, () => rgb);
const RED = solid([255, 0, 0]);
const BLUE = solid([0, 0, 255]);

interface Files {
  logo?: Uint8Array | null;
  screenshots?: readonly Uint8Array[];
  menu?: string | null;
}

interface SetUp {
  files?: Files;
  /** The brand's current kit; none before its first Save. */
  kit?: BrandKit | null;
  answers?: Answers | null;
  answersOn?: string | null;
  fixtures?: readonly AiFixture[];
  /** The cost-cap check; room left by default, none at all when null. */
  underCostCap?: CostCap | null;
  storage?: Pick<Storage, 'get'>;
}

function setUp(options: SetUp = {}) {
  const brandId = randomUUIDv7();
  const files = options.files ?? {};
  const logoBytes = files.logo === undefined ? RED : files.logo;
  const logo = logoBytes === null ? null : { id: randomUUIDv7(), createdAt: NOW };
  const shotBytes = files.screenshots ?? [BLUE];
  const screenshots = shotBytes.map(() => ({ id: randomUUIDv7(), createdAt: NOW }));
  const menuText = files.menu === undefined ? MENU_TEXT : files.menu;
  const menu =
    menuText === null
      ? null
      : { id: randomUUIDv7(), createdAt: new Date('2026-11-30T12:00:00Z'), text: menuText };

  const bucket = new Map<string, Uint8Array>();
  const copyKey = (assetId: string) => assetKey(ctx, { brandId, assetId, variant: '1600' });
  if (logo !== null && logoBytes !== null) bucket.set(copyKey(logo.id), logoBytes);
  screenshots.forEach((shot, i) => {
    const bytes = shotBytes[i];
    if (bytes !== undefined) bucket.set(copyKey(shot.id), bytes);
  });
  const gets: { key: string; maxBytes: number }[] = [];
  const storage: Pick<Storage, 'get'> = options.storage ?? {
    get: (_ctx, key, { maxBytes }) => {
      gets.push({ key, maxBytes });
      return Promise.resolve(bucket.get(key) ?? null);
    },
  };

  const inputs: KitDraftInputs<BrandKit, Answers> = {
    brand: { id: brandId, nameEn: 'Golpo Cafe' },
    kit: options.kit ?? null,
    answers: options.answers === undefined ? ANSWERS : options.answers,
    answersOn: options.answersOn === undefined ? '2026-12-01' : options.answersOn,
    logo,
    screenshots,
    documents: menu === null ? [] : [menu],
  };
  /** One draft per brand, as packages/db's upsert keeps it. */
  const drafts = new Map<string, DraftToSave>();
  const loads: string[] = [];
  const store: KitDrafts<BrandKit, Answers> = {
    load: (id) => {
      loads.push(id);
      return Promise.resolve(id === brandId ? inputs : null);
    },
    save: (id, draft) => {
      if (id !== brandId) return Promise.reject(new Error('no such brand in this workspace'));
      drafts.set(id, { ...draft, kit: BrandKitSchema.parse(draft.kit) });
      return Promise.resolve();
    },
    saveAnswers: () => Promise.reject(new Error('the job never writes answers')),
    draft: () => Promise.reject(new Error('the job never reads a draft')),
  };

  const mock = mockProvider(options.fixtures ?? kitDraftRecordings());
  const runner = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  const lines: { event: string; fields: LogFields }[] = [];
  const capChecks: AiScope[] = [];
  const cap =
    options.underCostCap === undefined ? () => Promise.resolve(true) : options.underCostCap;
  const handler = kitDraftJob({
    runTask: runner.runTask,
    storage,
    store: () => store,
    now: () => NOW,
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
    transaction: () => Promise.reject(new Error('the rows are in memory here')),
  };
  const run = (change: Partial<JobContext<'kit-draft'>> = {}) =>
    handler({
      jobId: randomUUIDv7(),
      payload: { workspaceId, brandId },
      db: unused,
      retryCount: 0,
      lastAttempt: false,
      ...change,
    });
  const saved = () => {
    const draft = drafts.get(brandId);
    if (draft === undefined) throw new Error('no draft was saved');
    return { ...draft, kit: draft.kit as BrandKit };
  };
  return {
    brandId,
    logo,
    screenshots,
    menu,
    mock,
    gets,
    loads,
    drafts,
    lines,
    capChecks,
    run,
    saved,
    copyKey,
  };
}

async function failureOf(run: Promise<void>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('expected the run to fail, and it did not');
}

/** A kit item; `ref` is the asset id, the question, or none (undefined only when the test's asset is missing). */
const item = (
  value: unknown,
  source: string,
  ref: string | null | undefined,
  confidence = 'found',
) => ({ value, source, ref: ref ?? null, at: AT, confidence });
const typed = (value: unknown) => item(value, 'typed', null);

/** A kit with only these parts filled, checked by the kit's schema; every other part empty. */
const kitWith = (parts: Readonly<Record<string, unknown>>): BrandKit =>
  BrandKitSchema.parse({
    identity: {},
    voice: {},
    facts: {},
    look: {},
    rules: {},
    publishing: {},
    holidays: {},
    ...parts,
  });

describe('drafting a kit from the brand’s files and answers', () => {
  it('reads the menu, then drafts from it, the logo, the screenshots and the answers, in two model calls', async () => {
    const { run, mock, logo, screenshots, gets, copyKey } = setUp();
    await run();
    expect(mock.calls.map(({ task }) => task)).toEqual(['extractSource', 'brandProfile']);
    expect(mock.calls[0]?.data).toContain(MENU_TEXT);
    // The logo first, then the screenshots, each its 1600 px copy (a WebP), named by its asset id.
    const profileCall = mock.calls[1];
    expect(profileCall?.images).toHaveLength(2);
    expect(profileCall?.data).toContain(`logo ${String(logo?.id)}`);
    expect(profileCall?.data).toContain(`post screenshot ${String(screenshots[0]?.id)}`);
    expect(profileCall?.images.every(({ mediaType }) => mediaType === 'image/webp')).toBe(true);
    expect(gets).toEqual([
      { key: copyKey(String(logo?.id)), maxBytes: MAX_DRAFT_IMAGE_BYTES },
      { key: copyKey(String(screenshots[0]?.id)), maxBytes: MAX_DRAFT_IMAGE_BYTES },
    ]);
  });

  it('saves the draft: each item with its source and reference, the answers’ and the files’', async () => {
    const { run, saved, logo, menu } = setUp();
    await run();
    const { kit, failed } = saved();
    expect(failed).toEqual([]);
    expect(kit.voice.toneWords).toEqual(
      ['warm', 'friendly', 'playful'].map((word) => item(word, 'answer', '3 tone words')),
    );
    expect(kit.voice.audience).toEqual(
      item('Students near Dhanmondi', 'answer', 'Who their customers are'),
    );
    expect(kit.facts.sells).toEqual([item('Milk tea', 'file', menu?.id)]);
    // A price is dated with the day its file was uploaded.
    expect(kit.facts.prices).toEqual([
      item({ what: 'Milk tea', price: '৳30', checkedOn: '2026-11-30' }, 'file', menu?.id),
    ]);
    expect(kit.facts.openingHours).toEqual(
      item('Open every day from 8am to 10pm', 'file', menu?.id),
    );
    expect(kit.facts.locations).toEqual([item('Dhanmondi, Dhaka', 'answer', 'City and country')]);
    // The model's palette: primary, accent, background and ink.
    expect(kit.identity.colors?.primary).toEqual(item('#c0392b', 'file', logo?.id));
    expect(kit.identity.colors?.accent).toEqual(item('#f1c40f', 'file', logo?.id, 'guessed'));
    expect(kit.identity.logo?.light).toEqual(item(logo?.id, 'file', logo?.id));
  });

  it('says what the agency still has to fill, as kit paths', async () => {
    const { run, saved } = setUp();
    await run();
    const { needsYou } = saved();
    expect(needsYou).toEqual(
      expect.arrayContaining([
        'voice.pillars',
        'voice.wordsToUse',
        'identity.colors.background',
        'identity.fonts.en.heading',
        'identity.fonts.bn.body',
        'facts.contacts',
      ]),
    );
    expect(needsYou).not.toContain('voice.toneWords');
    expect(needsYou).not.toContain('identity.colors.primary');
    expect(needsYou).not.toContain('identity.logo');
  });
});

describe('the sampled colours (Zeus’s decision 4)', () => {
  it('fill identity.colors.extras: the logo’s first, then the screenshots’, each from its file', async () => {
    const { run, saved, logo, screenshots } = setUp();
    await run();
    expect(saved().kit.identity.colors?.extras).toEqual([
      item('#ff0000', 'file', logo?.id),
      item('#0000ff', 'file', screenshots[0]?.id),
    ]);
  });

  it('are the same on every run of the same files', async () => {
    const twoColours = png(32, 32, (x) => (x < 20 ? [16, 120, 64] : [250, 240, 200]));
    const first = setUp({ files: { logo: twoColours } });
    await first.run();
    const second = setUp({ files: { logo: twoColours } });
    await second.run();
    const values = (kit: BrandKit) => kit.identity.colors?.extras?.map(({ value }) => value);
    expect(values(first.saved().kit)).toEqual(values(second.saved().kit));
    expect(values(first.saved().kit)).toEqual(['#107840', '#faf0c8', '#0000ff']);
  });

  it('keep a colour once, from the first file that has it', async () => {
    const { run, saved, logo } = setUp({ files: { screenshots: [RED, BLUE] } });
    await run();
    expect(saved().kit.identity.colors?.extras?.map(({ value, ref }) => [value, ref])).toEqual([
      ['#ff0000', logo?.id],
      ['#0000ff', expect.any(String)],
    ]);
  });
});

describe('a rerun on a kit the agency edited (§06 The brand editor)', () => {
  it('adds suggestions only: what the agency typed is never overwritten', async () => {
    const current = kitWith({
      identity: {
        colors: { primary: typed('#000000') },
        logo: { light: typed('agency-logo') },
      },
      voice: {
        toneWords: [typed('bold'), typed('direct')],
        audience: item('Office workers', 'file', 'old-file'),
      },
      facts: { sells: [typed('Coffee')] },
    });
    const { run, saved } = setUp({ kit: current });
    await run();
    const { kit } = saved();
    expect(kit.identity.colors?.primary).toEqual(typed('#000000'));
    expect(kit.identity.logo?.light).toEqual(typed('agency-logo'));
    expect(kit.voice.toneWords).toEqual([typed('bold'), typed('direct')]);
    expect(kit.facts.sells).toEqual([typed('Coffee')]);
    // An item the agency didn't type takes the new suggestion.
    expect(kit.voice.audience).toEqual(
      item('Students near Dhanmondi', 'answer', 'Who their customers are'),
    );
    expect(kit.identity.colors?.accent?.value).toBe('#f1c40f');
  });

  it('runs twice to the same one draft: no item twice, nothing added', async () => {
    const fixtures = kitDraftRecordings({
      reads: [menuRead, menuRead],
      profiles: [profileAnswer(), profileAnswer()],
    });
    const { run, saved, drafts, mock } = setUp({ fixtures });
    await run();
    const first = saved();
    await run();
    expect(mock.calls).toHaveLength(4);
    expect(drafts.size).toBe(1);
    expect(saved()).toEqual(first);
    expect(saved().kit.identity.colors?.extras).toHaveLength(2);
    expect(saved().kit.facts.sells).toHaveLength(1);
  });
});

describe('missing pieces (§06)', () => {
  it('no logo: the draft carries the temporary-wordmark marker, and the logo is asked for', async () => {
    const { run, saved, mock } = setUp({ files: { logo: null } });
    await run();
    const draft = saved();
    expect(draft.temporaryWordmark).toBe(true);
    expect(draft.kit.identity.logo).toBeUndefined();
    expect(draft.needsYou).toContain('identity.logo');
    expect(JSON.stringify(draft.kit)).not.toContain(TEMPORARY_WORDMARK);
    expect(mock.calls[1]?.images).toHaveLength(1); // the screenshot alone
  });

  it('no logo, but one the agency typed: no marker', async () => {
    const current = kitWith({ identity: { logo: { light: typed('agency-logo') } } });
    const { run, saved } = setUp({ files: { logo: null }, kit: current });
    await run();
    expect(saved().temporaryWordmark).toBe(false);
    expect(saved().needsYou).not.toContain('identity.logo');
  });

  it('no fonts: the draft gives the look’s default pair, Clean when no look is chosen', async () => {
    const { run, saved } = setUp();
    await run();
    expect(saved().lookFonts).toEqual({
      look: 'clean',
      en: { heading: 'Nunito', body: 'Nunito' },
      bn: { heading: 'Hind Siliguri', body: 'Hind Siliguri' },
    });
    expect(saved().kit.identity.fonts).toBeUndefined();
  });

  it('no fonts, with the Playful look chosen: Playful’s pair', async () => {
    const current = kitWith({ look: { look: typed({ name: 'playful', switches: {} }) } });
    const { run, saved } = setUp({ kit: current });
    await run();
    expect(saved().lookFonts).toEqual({
      look: 'playful',
      en: { heading: 'Bagel Fat One', body: 'Baloo 2' },
      bn: { heading: 'Baloo Da 2', body: 'Baloo Da 2' },
    });
  });

  it('fonts found: no default pair, and the found fonts are suggested', async () => {
    const fixtures = kitDraftRecordings({ profiles: [profileAnswer({ fonts: FOUND_FONTS })] });
    const { run, saved, logo } = setUp({ fixtures });
    await run();
    expect(saved().lookFonts).toBeNull();
    expect(saved().kit.identity.fonts?.bn?.heading).toEqual(
      item('Hind Siliguri', 'file', logo?.id, 'guessed'),
    );
  });

  it('no photos at all is fine: drafted from the menu and the answers, with no colours sampled', async () => {
    const { run, saved, mock, gets } = setUp({ files: { logo: null, screenshots: [] } });
    await run();
    expect(gets).toEqual([]);
    expect(mock.calls[1]?.images).toEqual([]);
    const draft = saved();
    expect(draft.failed).toEqual([]);
    expect(draft.kit.identity.colors?.extras).toBeUndefined();
    expect(draft.kit.voice.toneWords).toHaveLength(3);
    // The palette cited the logo, which wasn't sent: it needs the agency.
    expect(draft.needsYou).toContain('identity.colors.primary');
  });

  it('no answers saved: every answer goes as left out, dated the run’s day', async () => {
    const { run, saved, mock } = setUp({ answers: null, answersOn: null });
    await run();
    expect(mock.calls[1]?.data).not.toContain('answer:');
    expect(saved().needsYou).toContain('voice.toneWords');
  });

  it('nothing to draft from (no files, no answers): no model call, and a draft that asks for everything', async () => {
    const { run, saved, mock } = setUp({
      files: { logo: null, screenshots: [], menu: null },
      answers: null,
    });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(saved().failed).toEqual([]);
    expect(saved().temporaryWordmark).toBe(true);
    expect(saved().needsYou).toEqual(
      expect.arrayContaining(['identity.logo', 'voice.toneWords', 'facts.sells']),
    );
  });

  it('a copy missing from the bucket: that picture is left out, the rest drafted', async () => {
    const holder: { logoId?: string } = {};
    const storage: Pick<Storage, 'get'> = {
      get: (_ctx, key) =>
        Promise.resolve(holder.logoId !== undefined && key.includes(holder.logoId) ? null : BLUE),
    };
    const { run, saved, mock, logo, screenshots } = setUp({ storage });
    holder.logoId = logo?.id;
    await run();
    expect(mock.calls[1]?.images).toHaveLength(1);
    expect(mock.calls[1]?.data).not.toContain(`logo ${String(logo?.id)}`);
    expect(saved().failed).toEqual([]);
    expect(saved().kit.identity.colors?.extras).toEqual([
      item('#0000ff', 'file', screenshots[0]?.id),
    ]);
    // The logo row is ready, so it is still the kit's logo: only its picture couldn't be read this run.
    expect(saved().kit.identity.logo?.light?.value).toBe(logo?.id);
  });

  it('a copy too large to send: that picture is left out', async () => {
    const { run, saved, mock } = setUp({
      storage: { get: () => Promise.reject(new UploadLimitError('The file is too large.')) },
    });
    await run();
    expect(mock.calls[1]?.images).toEqual([]);
    expect(saved().kit.identity.colors?.extras).toBeUndefined();
  });
});

describe('a failed AI step (§06; Zeus’s decision 2)', () => {
  it('brandProfile refused twice: the rest of the kit is saved, and the draft says brandProfile failed', async () => {
    const fixtures = kitDraftRecordings({ profiles: [WRONG_SHAPE, WRONG_SHAPE] });
    const { run, saved, logo } = setUp({ fixtures });
    await run();
    const draft = saved();
    expect(draft.failed).toEqual(['brandProfile']);
    expect(draft.kit.identity.logo?.light?.value).toBe(logo?.id);
    expect(draft.kit.identity.colors?.extras).toHaveLength(2);
    expect(draft.needsYou).toEqual(
      expect.arrayContaining(['voice.toneWords', 'facts.sells', 'identity.colors.primary']),
    );
  });

  it('a file’s read refused twice: the draft is made from the rest, and says which file', async () => {
    const fixtures = kitDraftRecordings({ reads: [WRONG_SHAPE, WRONG_SHAPE] });
    const { run, saved, menu, mock } = setUp({ fixtures });
    await run();
    const draft = saved();
    expect(draft.failed).toEqual([`extractSource:${String(menu?.id)}`]);
    expect(mock.calls.at(-1)?.task).toBe('brandProfile');
    expect(draft.kit.voice.toneWords).toHaveLength(3);
    expect(draft.kit.facts.sells).toBeUndefined(); // it cited the menu, which wasn't read
  });

  it('a file too long to read in one call: not sent, and named in failed', async () => {
    const { run, saved, menu, mock } = setUp({
      files: { menu: `${MENU_TEXT} ${'x'.repeat(MAX_SOURCE_CHARS)}` },
    });
    await run();
    expect(mock.calls.map(({ task }) => task)).toEqual(['brandProfile']);
    expect(saved().failed).toEqual([`extractSource:${String(menu?.id)}`]);
  });

  it('a provider that fails: the run fails with a code only, nothing saved, and pg-boss retries it', async () => {
    const { run, drafts, lines } = setUp({ fixtures: [] });
    const error = await failureOf(run());
    expect(error).toBeInstanceOf(KitDraftError);
    expect(error.message).toBe('kit draft failed (MissingFixtureError)');
    expect(drafts.size).toBe(0);
    expect(lines.at(-1)).toMatchObject({
      event: 'kit-draft.retry',
      fields: { error: 'MissingFixtureError' },
    });
  });

  it('on the last try, a failing step is recorded and the rest saved', async () => {
    const { run, saved } = setUp({ fixtures: [] });
    await run({ lastAttempt: true });
    expect(saved().failed).toEqual([expect.stringMatching(/^extractSource:/), 'brandProfile']);
  });
});

describe('the cost cap (§22 Controls 8; Zeus’s decision 3)', () => {
  it('none supplied: fails closed, with nothing loaded, read, called or saved', async () => {
    const { run, mock, loads, gets, drafts, lines } = setUp({ underCostCap: null });
    await run();
    expect([mock.calls, loads, gets]).toEqual([[], [], []]);
    expect(drafts.size).toBe(0);
    expect(lines.at(-1)).toMatchObject({
      event: 'kit-draft.skipped',
      fields: { reason: 'no-cost-cap' },
    });
  });

  it('is checked for the brand before every model call', async () => {
    const { run, capChecks, brandId } = setUp();
    await run();
    expect(capChecks).toEqual([
      { workspaceId, brandId },
      { workspaceId, brandId },
    ]);
  });

  it('reached: no model call, the steps named in failed, and the rest (logo, colours) saved', async () => {
    const { run, mock, saved, menu } = setUp({ underCostCap: () => Promise.resolve(false) });
    await run();
    expect(mock.calls).toHaveLength(0);
    expect(saved().failed).toEqual([`extractSource:${String(menu?.id)}`, 'brandProfile']);
    expect(saved().kit.identity.colors?.extras).toHaveLength(2);
  });
});

describe('another workspace’s brand, or one that is gone', () => {
  it('is left alone: no cap checked, no file read, no model called, no draft written', async () => {
    const { run, mock, gets, capChecks, drafts, lines } = setUp();
    await run({ payload: { workspaceId, brandId: randomUUIDv7() } });
    expect([mock.calls, gets, capChecks]).toEqual([[], [], []]);
    expect(drafts.size).toBe(0);
    expect(lines.at(-1)).toMatchObject({
      event: 'kit-draft.skipped',
      fields: { reason: 'missing' },
    });
  });
});

describe('the log', () => {
  it('names the brand by id and outcomes by code: never an answer, a fact or a store’s message', async () => {
    const drafting = setUp();
    await drafting.run();
    const failing = setUp({
      storage: { get: () => Promise.reject(new Error('ws/x/brands/y: connection reset')) },
    });
    await failureOf(failing.run());
    const written = JSON.stringify([...drafting.lines, ...failing.lines]);
    expect(drafting.lines.at(-1)).toMatchObject({ event: 'kit-draft.saved' });
    for (const text of ['Students near Dhanmondi', 'Milk tea', '#c0392b', 'connection reset']) {
      expect(written).not.toContain(text);
    }
  });
});
