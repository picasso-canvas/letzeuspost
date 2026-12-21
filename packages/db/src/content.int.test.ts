// The content tables against real Postgres (#450, §13 Data model, Content): a post's versions and the renders are
// append-only for lzp_app (an UPDATE or a DELETE is refused); every key to a parent stays in the row's own workspace,
// and a post's brand is its batch's; deleting a post removes its versions, and a member leaving empties only the column
// that named them. Runs in `pnpm check:services` and CI's `services` job; every row is this run's and goes with its
// workspace. The tenancy suite (tests/tenancy/content.test.ts) checks one workspace's unit of work against the other's
// rows, and post-status.int.test.ts the status moves.
import { randomUUID } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkStatusMove } from '../../core/src/post-status/index.ts';
import { createDb, type Db, type Tx } from './db.ts';
import { migrate } from './migrate.ts';
import { recordPolicyEvent } from './policy-event.ts';
import { movePostStatus } from './post-status.ts';
import { batch, brand, idea, post, postVersion, render } from './schema.ts';

const { DATABASE_OWNER_URL: ownerUrl } = loadEnv('migrate');
const { DATABASE_URL: appUrl } = loadEnv('worker');

/** The SQLSTATE under whatever wraps the driver's error (Drizzle puts it in `cause`). */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (typeof current === 'object' && current !== null) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

/** The SQLSTATE the promise was refused with; fails the test if it wasn't refused by Postgres. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const code = sqlState(error);
    if (code === undefined) throw error;
    return code;
  }
  throw new Error('expected Postgres to refuse this, and it did not');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const FOREIGN_KEY_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;

interface Workspace {
  id: string;
  editor: string;
  brandId: string;
  otherBrandId: string;
  batchId: string;
}
const ws: Record<'a' | 'b', Workspace> = {
  a: { id: '', editor: '', brandId: '', otherBrandId: '', batchId: '' },
  b: { id: '', editor: '', brandId: '', otherBrandId: '', batchId: '' },
};

async function one(query: string, values: unknown[]): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(query, values);
  return String(rows[0]?.id);
}

async function brandWithKit(workspaceId: string, name: string): Promise<string> {
  const brandId = await one(
    "insert into brand (workspace_id, name_en, approval_mode) values ($1, $2, 'agency') returning id",
    [workspaceId, name],
  );
  await owner.query(
    "insert into brand_kit_version (workspace_id, brand_id, version, kit) values ($1, $2, 1, '{}')",
    [workspaceId, brandId],
  );
  return brandId;
}

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  for (const label of ['a', 'b'] as const) {
    const id = await one('insert into workspace (name, slug) values ($1, $2) returning id', [
      `Content ${label} ${run}`,
      `content-${label}-${run}`,
    ]);
    const editor = await one('insert into "user" (name, email) values ($1, $2) returning id', [
      `Nadia ${label}`,
      `content-${label}-${run}@tenancy.invalid`,
    ]);
    await owner.query(
      "insert into member (workspace_id, user_id, role) values ($1, $2, 'editor')",
      [id, editor],
    );
    const brandId = await brandWithKit(id, `Golpo Café ${label}`);
    const otherBrandId = await brandWithKit(id, `Ironline Studio ${label}`);
    ws[label] = { id, editor, brandId, otherBrandId, batchId: '' };
  }
  db = createDb(appUrl);
  for (const label of ['a', 'b'] as const) ws[label].batchId = await newBatch(label);
}, 60_000);

afterAll(async () => {
  await db.close();
  // A and B, and the workspaces the deletion cases below make (if one stopped before removing its own).
  await owner.query('delete from workspace where slug like $1', [`content-%-${run}`]);
  await owner.query('delete from "user" where email like $1', [`content-%-${run}@tenancy.invalid`]);
  await owner.end();
});

const ctx = (label: 'a' | 'b') => ({ workspaceId: ws[label].id });
/** A unit of work in workspace `label`, as the app runs one. */
const as = <T>(label: 'a' | 'b', work: (tx: Tx) => Promise<T>): Promise<T> =>
  db.forWorkspace(ctx(label)).transaction(work);

async function newBatch(label: 'a' | 'b', brandId = ws[label].brandId): Promise<string> {
  const [row] = await db.forWorkspace(ctx(label)).transaction((tx) =>
    tx
      .insert(batch)
      .values({
        workspaceId: ws[label].id,
        brandId,
        job: 'calendar',
        periodStart: '2027-04-01',
        periodEnd: '2027-04-30',
        ownerId: ws[label].editor,
      })
      .returning({ id: batch.id }),
  );
  return String(row?.id);
}

const postValues = (label: 'a' | 'b') => ({
  workspaceId: ws[label].id,
  batchId: ws[label].batchId,
  brandId: ws[label].brandId,
  language: 'bn' as const,
  networks: ['facebook'],
  date: new Date('2027-04-14T09:00:00+06:00'),
  kitVersion: 1,
});

async function newPost(label: 'a' | 'b'): Promise<string> {
  const [row] = await db
    .forWorkspace(ctx(label))
    .transaction((tx) => tx.insert(post).values(postValues(label)).returning({ id: post.id }));
  return String(row?.id);
}

const versionValues = (label: 'a' | 'b', postId: string, version = 1) => ({
  workspaceId: ws[label].id,
  postId,
  version,
  content: { version: 2, slides: [{ headline: 'শুভ নববর্ষ' }] },
  authorKind: 'member' as const,
  authorId: ws[label].editor,
  changedFields: ['slides.0.headline'],
});

async function newVersion(label: 'a' | 'b', postId: string, version = 1): Promise<string> {
  const [row] = await db.forWorkspace(ctx(label)).transaction((tx) =>
    tx
      .insert(postVersion)
      .values(versionValues(label, postId, version))
      .returning({ id: postVersion.id }),
  );
  return String(row?.id);
}

const HASH = 'a'.repeat(64);
const renderValues = (label: 'a' | 'b', hash = HASH) => ({
  workspaceId: ws[label].id,
  contentHash: hash,
  size: '1080x1350',
  format: 'png' as const,
  storageKey: `ws/${ws[label].id}/renders/${hash}.png`,
  rendererVersion: '1.0.0',
  lookVersion: 'warm-1',
});

/** A row as the owner role (which row-level security doesn't bind) finds it. */
async function rowOf(table: string, id: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await owner.query<Record<string, unknown>>(
    `select * from ${table} where id = $1`,
    [id],
  );
  return rows[0];
}

describe('a post’s versions (append-only, §13)', () => {
  it('can be read and added by lzp_app, never changed or removed', async () => {
    const postId = await newPost('a');
    const id = await newVersion('a', postId);
    await newVersion('a', postId, 2);
    const before = await rowOf('post_version', id);
    expect(before).toMatchObject({ post_id: postId, version: '1', author_kind: 'member' });
    expect(
      await refusal(
        as('a', (tx) =>
          tx
            .update(postVersion)
            .set({ content: { version: 2, slides: [] } })
            .where(eq(postVersion.id, id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await refusal(as('a', (tx) => tx.delete(postVersion).where(eq(postVersion.id, id)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await rowOf('post_version', id)).toEqual(before);
    // A version's number is the post's own: the same one twice is refused.
    expect(await refusal(newVersion('a', postId, 2))).toBe('23505');
  });

  it('go with their post when it is deleted, and keep their author’s member only while they stay', async () => {
    const postId = await newPost('a');
    const id = await newVersion('a', postId);
    await as('a', (tx) => tx.delete(post).where(eq(post.id, postId)));
    expect(await rowOf('post_version', id)).toBeUndefined();

    const { rows } = await owner.query<{ id: string }>(
      'insert into "user" (name, email) values ($1, $2) returning id',
      ['Rafiq', `content-rafiq-${run}@tenancy.invalid`],
    );
    const rafiq = String(rows[0]?.id);
    await owner.query(
      "insert into member (workspace_id, user_id, role) values ($1, $2, 'editor')",
      [ws.a.id, rafiq],
    );
    const kept = await newPost('a');
    const [made] = await as<{ id: string }[]>('a', (tx) =>
      tx
        .insert(postVersion)
        .values({ ...versionValues('a', kept), authorId: rafiq })
        .returning({ id: postVersion.id }),
    );
    await owner.query('delete from member where workspace_id = $1 and user_id = $2', [
      ws.a.id,
      rafiq,
    ]);
    expect(await rowOf('post_version', String(made?.id))).toMatchObject({
      workspace_id: ws.a.id,
      post_id: kept,
      author_id: null,
    });
  });

  it('name an AI task or a member, never both', async () => {
    const postId = await newPost('a');
    expect(
      await refusal(
        as('a', (tx) =>
          tx
            .insert(postVersion)
            .values({ ...versionValues('a', postId), authorKind: 'ai', authorTask: 'writePost' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await as('a', (tx) =>
      tx.insert(postVersion).values({
        ...versionValues('a', postId),
        authorKind: 'ai',
        authorId: null,
        authorTask: 'writePost',
      }),
    );
  });
});

/** An AI version of a Bangla post with `banglaJudge`'s scores (#430): register 3, so one note. */
const judgedValues = (label: 'a' | 'b', postId: string, version = 1) => ({
  ...versionValues(label, postId, version),
  authorKind: 'ai' as const,
  authorId: null,
  authorTask: 'rewrite',
  banglaNaturalness: 5,
  banglaSpellingGrammar: 5,
  banglaRegister: 3,
  banglaCulturalFit: 4,
  banglaClarity: 5,
  banglaNotes: ['Register: Slide 1 body: "তুমি চলে এসো" in a post that uses আপনি.'],
  banglaJudgeVersion: 1,
});

describe('a version’s banglaJudge scores (#430, §09 Native Bangla)', () => {
  it('are written with the version by lzp_app, read back as given, and never changed', async () => {
    const postId = await newPost('a');
    const [made] = await as<{ id: string }[]>('a', (tx) =>
      tx.insert(postVersion).values(judgedValues('a', postId)).returning({ id: postVersion.id }),
    );
    const id = String(made?.id);
    const [read] = await as('a', (tx) =>
      tx.select().from(postVersion).where(eq(postVersion.id, id)),
    );
    expect(read).toMatchObject({
      banglaNaturalness: 5,
      banglaSpellingGrammar: 5,
      banglaRegister: 3,
      banglaCulturalFit: 4,
      banglaClarity: 5,
      banglaNotes: ['Register: Slide 1 body: "তুমি চলে এসো" in a post that uses আপনি.'],
      banglaJudgeVersion: 1,
    });
    expect(
      await refusal(
        as('a', (tx) =>
          tx.update(postVersion).set({ banglaRegister: 5 }).where(eq(postVersion.id, id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // A version nobody judged (a member's edit) keeps all seven empty.
    const plain = await newVersion('a', postId, 2);
    expect(await rowOf('post_version', plain)).toMatchObject({
      bangla_naturalness: null,
      bangla_notes: null,
      bangla_judge_version: null,
    });
  });

  it('hold a whole judgement or none: each score 1 to 5, at most 10 notes, a note for any score below 4', async () => {
    const postId = await newPost('a');
    const refused = (over: Record<string, unknown>) =>
      refusal(
        as('a', (tx) => tx.insert(postVersion).values({ ...judgedValues('a', postId), ...over })),
      );
    expect(await refused({ banglaRegister: 0 })).toBe(CHECK_VIOLATION);
    expect(await refused({ banglaClarity: 6 })).toBe(CHECK_VIOLATION);
    // Part of a judgement: a NULL must not let the check pass.
    expect(await refused({ banglaClarity: null })).toBe(CHECK_VIOLATION);
    expect(await refused({ banglaNotes: null })).toBe(CHECK_VIOLATION);
    expect(await refused({ banglaJudgeVersion: null })).toBe(CHECK_VIOLATION);
    expect(await refused({ banglaJudgeVersion: 0 })).toBe(CHECK_VIOLATION);
    // Register 3 with no note: the editor would have nothing to go on.
    expect(await refused({ banglaNotes: [] })).toBe(CHECK_VIOLATION);
    expect(await refused({ banglaNotes: Array.from({ length: 11 }, () => 'Clarity: x') })).toBe(
      CHECK_VIOLATION,
    );
    expect(await refused({ banglaNotes: ['x'.repeat(6001)] })).toBe(CHECK_VIOLATION);
    // Scores on a version that isn't judged at all.
    expect(
      await refusal(
        as('a', (tx) =>
          tx.insert(postVersion).values({ ...versionValues('a', postId), banglaRegister: 4 }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // 4 or more everywhere needs no note.
    await as('a', (tx) =>
      tx
        .insert(postVersion)
        .values({ ...judgedValues('a', postId), banglaRegister: 4, banglaNotes: [] }),
    );
  });
});

describe('the renders (append-only, reused by hash)', () => {
  it('can be read and added by lzp_app, never changed or removed', async () => {
    const [made] = await as<{ id: string }[]>('a', (tx) =>
      tx.insert(render).values(renderValues('a')).returning({ id: render.id }),
    );
    const id = String(made?.id);
    const before = await rowOf('render', id);
    expect(
      await refusal(
        as('a', (tx) => tx.update(render).set({ lookVersion: 'warm-2' }).where(eq(render.id, id))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await refusal(as('a', (tx) => tx.delete(render).where(eq(render.id, id))))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await rowOf('render', id)).toEqual(before);
  });

  it('keeps each render’s file in its own workspace’s folder', async () => {
    const hash = 'b'.repeat(64);
    expect(
      await refusal(
        as('a', (tx) =>
          tx.insert(render).values({
            ...renderValues('a', hash),
            storageKey: `ws/${ws.b.id}/renders/${hash}.png`,
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });
});

describe('the keys between the content tables', () => {
  it('never reach another workspace’s brand, batch, idea or post', async () => {
    const postA = await newPost('a');
    const [ideaA] = await as<{ id: string }[]>('a', (tx) =>
      tx
        .insert(idea)
        .values({
          workspaceId: ws.a.id,
          batchId: ws.a.batchId,
          date: new Date('2027-04-14T09:00:00+06:00'),
          kind: 'festival',
          layout: 'headline',
          hook: 'Pohela Boishakh at Golpo Café',
          networks: ['facebook'],
          languages: ['bn', 'en'],
        })
        .returning({ id: idea.id }),
    );
    const postB = await newPost('b');
    // Each a function, run one at a time below: a refusal never waits unheard while another runs.
    const attempts: [string, () => Promise<unknown>][] = [
      ['a batch of A’s brand', () => newBatch('b', ws.a.brandId)],
      [
        'an idea in A’s batch',
        () =>
          as('b', (tx) =>
            tx.insert(idea).values({
              workspaceId: ws.b.id,
              batchId: ws.a.batchId,
              date: new Date(),
              kind: 'festival',
              layout: 'headline',
              hook: 'x',
              networks: ['facebook'],
              languages: ['en'],
            }),
          ),
      ],
      [
        'a post in A’s batch',
        () =>
          as('b', (tx) => tx.insert(post).values({ ...postValues('b'), batchId: ws.a.batchId })),
      ],
      [
        'a post from A’s idea',
        () =>
          as('b', (tx) =>
            tx.insert(post).values({ ...postValues('b'), ideaId: String(ideaA?.id) }),
          ),
      ],
      [
        'a post linked to A’s post',
        () => as('b', (tx) => tx.insert(post).values({ ...postValues('b'), linkedPostId: postA })),
      ],
      [
        'a version of A’s post',
        () => as('b', (tx) => tx.insert(postVersion).values({ ...versionValues('b', postA) })),
      ],
      [
        'a version by A’s editor',
        () =>
          as('b', (tx) =>
            tx.insert(postVersion).values({ ...versionValues('b', postB), authorId: ws.a.editor }),
          ),
      ],
      [
        'a batch owned by A’s editor',
        () =>
          as('b', (tx) =>
            tx.insert(batch).values({
              workspaceId: ws.b.id,
              brandId: ws.b.brandId,
              job: 'one-off',
              ownerId: ws.a.editor,
            }),
          ),
      ],
    ];
    for (const [what, attempt] of attempts) {
      expect(await refusal(attempt()), what).toBe(FOREIGN_KEY_VIOLATION);
    }
  });

  it('keep a post’s brand its batch’s, and its kit version one its brand saved', async () => {
    expect(
      await refusal(
        as('a', (tx) => tx.insert(post).values({ ...postValues('a'), brandId: ws.a.otherBrandId })),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await refusal(as('a', (tx) => tx.insert(post).values({ ...postValues('a'), kitVersion: 2 }))),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('let lzp_app change a post’s content columns, never its workspace, brand or batch', async () => {
    const postId = await newPost('a');
    await as('a', (tx) =>
      tx
        .update(post)
        .set({ currentVersion: 1, flags: { claimsConfirmed: true } })
        .where(eq(post.id, postId)),
    );
    for (const change of [
      { workspaceId: ws.b.id },
      { brandId: ws.a.otherBrandId },
      { batchId: ws.a.batchId },
      { kitVersion: 1 },
    ]) {
      expect(
        await refusal(as('a', (tx) => tx.update(post).set(change).where(eq(post.id, postId)))),
        Object.keys(change).join(),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });
});

describe('deleting a brand or a workspace', () => {
  /** A workspace of its own, with an editor, a brand and its kit, a batch, an idea, and a post made from the idea
   * that has a version, has moved once (its audit event), a policy event that names it, and a render beside it. */
  async function workspaceWithContent(label: string) {
    const id = await one('insert into workspace (name, slug) values ($1, $2) returning id', [
      `Content ${label} ${run}`,
      `content-${label}-${run}`,
    ]);
    const editor = await one('insert into "user" (name, email) values ($1, $2) returning id', [
      `Nadia ${label}`,
      `content-${label}-${run}@tenancy.invalid`,
    ]);
    await owner.query(
      "insert into member (workspace_id, user_id, role) values ($1, $2, 'editor')",
      [id, editor],
    );
    const brandId = await brandWithKit(id, `Golpo Café ${label}`);
    const ctxOf = { workspaceId: id };
    const made = await db.forWorkspace(ctxOf).transaction(async (tx) => {
      const [madeBatch] = await tx
        .insert(batch)
        .values({ workspaceId: id, brandId, job: 'calendar', ownerId: editor })
        .returning({ id: batch.id });
      const batchId = String(madeBatch?.id);
      const [madeIdea] = await tx
        .insert(idea)
        .values({
          workspaceId: id,
          batchId,
          date: new Date('2027-04-14T09:00:00+06:00'),
          kind: 'festival',
          layout: 'headline',
          hook: 'Pohela Boishakh at Golpo Café',
          networks: ['facebook'],
          languages: ['bn'],
        })
        .returning({ id: idea.id });
      const [madePost] = await tx
        .insert(post)
        .values({
          workspaceId: id,
          batchId,
          brandId,
          ideaId: String(madeIdea?.id),
          language: 'bn',
          networks: ['facebook'],
          date: new Date('2027-04-14T09:00:00+06:00'),
          kitVersion: 1,
        })
        .returning({ id: post.id });
      const postId = String(madePost?.id);
      await tx.insert(postVersion).values({
        workspaceId: id,
        postId,
        version: 1,
        content: { version: 2, slides: [{ headline: 'শুভ নববর্ষ' }] },
        authorKind: 'member',
        authorId: editor,
      });
      await tx.insert(render).values({
        workspaceId: id,
        contentHash: HASH,
        size: '1080x1350',
        format: 'png',
        storageKey: `ws/${id}/renders/${HASH}.png`,
        rendererVersion: '1.0.0',
        lookVersion: 'warm-1',
      });
      return { batchId, postId };
    });
    await movePostStatus(
      db,
      ctxOf,
      {
        postId: made.postId,
        to: 'failed',
        reason: 'the render timed out',
        actor: { kind: 'system' },
      },
      checkStatusMove,
    );
    // QC's flag on the post: a policy event that names it (#450, Argus F1).
    await recordPolicyEvent(db, ctxOf, {
      brandId,
      postId: made.postId,
      kind: 'flag',
      rule: 'health-claim',
      note: 'Slide 2: "Ginger tea eases a cold" (source cited); an editor must tick confirmed',
    });
    return { id, brandId, ...made };
  }

  async function countWhere(table: string, column: string, value: string): Promise<number> {
    const { rows } = await owner.query<{ count: string }>(
      `select count(*) from ${table} where ${column} = $1`,
      [value],
    );
    return Number(rows[0]?.count);
  }

  it('removes a brand with its batches, ideas, posts, versions and policy events; its posts’ audit events stay', async () => {
    const c = await workspaceWithContent('c');
    expect(await countWhere('audit_event', 'post_id', c.postId)).toBe(1);
    expect(await countWhere('policy_event', 'post_id', c.postId)).toBe(1);
    // As the app removes a brand: lzp_app, in the workspace's unit of work.
    await db
      .forWorkspace({ workspaceId: c.id })
      .transaction((tx) => tx.delete(brand).where(eq(brand.id, c.brandId)));
    for (const table of ['batch', 'post', 'brand_kit_version', 'policy_event']) {
      expect(await countWhere(table, 'brand_id', c.brandId), table).toBe(0);
    }
    expect(await countWhere('idea', 'batch_id', c.batchId)).toBe(0);
    expect(await countWhere('post_version', 'post_id', c.postId)).toBe(0);
    const { rows } = await owner.query<{ post_id: string | null }>(
      "select post_id from audit_event where workspace_id = $1 and action = 'post.status'",
      [c.id],
    );
    expect(rows).toEqual([{ post_id: null }]);
  });

  it('removes a workspace with every content row in it', async () => {
    const d = await workspaceWithContent('d');
    // As the owner role removes one (an account deletion, and every suite's clean-up).
    await owner.query('delete from workspace where id = $1', [d.id]);
    for (const table of [
      'member',
      'brand',
      'brand_kit_version',
      'batch',
      'idea',
      'post',
      'post_version',
      'render',
      'audit_event',
      'policy_event',
    ]) {
      expect(await countWhere(table, 'workspace_id', d.id), table).toBe(0);
    }
  });

  it('still refuses to remove, on its own, a kit version a post was made with', async () => {
    await newPost('a');
    expect(
      await refusal(
        owner.query('delete from brand_kit_version where brand_id = $1 and version = 1', [
          ws.a.brandId,
        ]),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(await countWhere('brand_kit_version', 'brand_id', ws.a.brandId)).toBe(1);
  });
});
