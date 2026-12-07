// A post's status against real Postgres (#450; §11 Post statuses; §13: "Every change goes through it, writes an
// audit_event, and is refused if the move isn't allowed (an unapproved post can't become Exported)"). `movePostStatus`
// moves a post along @lzp/core's moves for its brand's approval mode and each change writes one audit event; every other
// move is refused twice: by the machine, and, for an UPDATE that goes past it, by 0014's trigger. Runs in
// `pnpm check:services` and CI's `services` job; every row is this run's and goes with its workspace.
import { randomUUID } from 'node:crypto';
import { loadEnv } from '@lzp/config';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  checkStatusMove,
  POST_STATUSES,
  type ApprovalMode,
  type PostStatus,
} from '../../core/src/post-status/index.ts';
import { createDb, type Db } from './db.ts';
import { migrate } from './migrate.ts';
import {
  movePostStatus,
  PostStatusError,
  type PostStatusChange,
  type StatusActor,
} from './post-status.ts';
import { auditEvent, post } from './schema.ts';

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

type Mode = ApprovalMode | null;
const MODES: readonly Mode[] = [...APPROVAL_MODES, null];
const modeKey = (mode: Mode) => mode ?? 'unset';

const run = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });
let db: Db;

interface Workspace {
  id: string;
  /** Nadia, an editor of this workspace. */
  editor: string;
  /** A batch per approval mode, of a brand in that mode. */
  batches: Record<string, { batchId: string; brandId: string }>;
}
const ws: Record<'a' | 'b', Workspace> = {
  a: { id: '', editor: '', batches: {} },
  b: { id: '', editor: '', batches: {} },
};

async function one(query: string, values: unknown[]): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(query, values);
  return String(rows[0]?.id);
}

beforeAll(async () => {
  await migrate(ownerUrl);
  await owner.connect();
  for (const label of ['a', 'b'] as const) {
    const id = await one('insert into workspace (name, slug) values ($1, $2) returning id', [
      `Post status ${label} ${run}`,
      `post-status-${label}-${run}`,
    ]);
    const editor = await one('insert into "user" (name, email) values ($1, $2) returning id', [
      `Nadia ${label}`,
      `post-status-${label}-${run}@tenancy.invalid`,
    ]);
    await owner.query(
      "insert into member (workspace_id, user_id, role) values ($1, $2, 'editor')",
      [id, editor],
    );
    const batches: Workspace['batches'] = {};
    for (const mode of MODES) {
      const brandId = await one(
        'insert into brand (workspace_id, name_en, approval_mode) values ($1, $2, $3) returning id',
        [id, `Golpo Café ${modeKey(mode)}`, mode],
      );
      await owner.query(
        "insert into brand_kit_version (workspace_id, brand_id, version, kit) values ($1, $2, 1, '{}')",
        [id, brandId],
      );
      const batchId = await one(
        "insert into batch (workspace_id, brand_id, job, period_start, period_end) values ($1, $2, 'calendar', '2027-04-01', '2027-04-30') returning id",
        [id, brandId],
      );
      batches[modeKey(mode)] = { batchId, brandId };
    }
    ws[label] = { id, editor, batches };
  }
  db = createDb(appUrl);
}, 60_000);

afterAll(async () => {
  await db.close();
  await owner.query('delete from workspace where id = any($1)', [[ws.a.id, ws.b.id]]);
  await owner.query('delete from "user" where email like $1', [
    `post-status-%-${run}@tenancy.invalid`,
  ]);
  await owner.end();
});

const ctx = (label: 'a' | 'b') => ({ workspaceId: ws[label].id });
const nadia = (label: 'a' | 'b'): StatusActor => ({ kind: 'member', userId: ws[label].editor });
const SYSTEM: StatusActor = { kind: 'system' };
const REVIEWER: StatusActor = {
  kind: 'reviewer',
  reviewLinkId: '019ab8c2-7f00-7000-8000-0000000000d1',
};
/** Who acts in a path below, by name: A's editor exists only once `beforeAll` has made her. */
type ActorName = 'nadia' | 'system' | 'reviewer';
const actorNamed = (name: ActorName): StatusActor =>
  name === 'nadia' ? nadia('a') : name === 'system' ? SYSTEM : REVIEWER;

/** A new post of workspace `label`'s brand in `mode`, added by the app role: it starts as generating. */
async function newPost(label: 'a' | 'b', mode: Mode): Promise<string> {
  const { batchId, brandId } = ws[label].batches[modeKey(mode)] ?? { batchId: '', brandId: '' };
  const [row] = await db.forWorkspace(ctx(label)).transaction((tx) =>
    tx
      .insert(post)
      .values({
        workspaceId: ws[label].id,
        batchId,
        brandId,
        language: 'bn',
        networks: ['facebook'],
        date: new Date('2027-04-14T09:00:00+06:00'),
        kitVersion: 1,
      })
      .returning({ id: post.id, status: post.status }),
  );
  expect(row?.status).toBe('generating');
  return String(row?.id);
}

const move = (postId: string, to: PostStatus, actor: StatusActor, reason?: string) => {
  const change: PostStatusChange = {
    postId,
    to,
    actor,
    ...(reason === undefined ? {} : { reason }),
  };
  return movePostStatus(db, ctx('a'), change, checkStatusMove);
};

/** The post's status and its audit events, oldest first, as the owner role (which row-level security doesn't bind) finds them. */
async function stateOf(postId: string) {
  const { rows: posts } = await owner.query<{ status: string }>(
    'select status from post where id = $1',
    [postId],
  );
  const { rows: events } = await owner.query<Record<string, unknown>>(
    'select * from audit_event where post_id = $1 order by created_at, id',
    [postId],
  );
  return { status: posts[0]?.status, events };
}

/** A raw UPDATE of the status, by the app role in A's unit of work, with an actor named: past the machine, not past the trigger. */
const rawMove = (postId: string, to: string, actor = true) =>
  db.forWorkspace(ctx('a')).transaction(async (tx) => {
    if (actor) {
      await tx.execute(
        sql`select set_config('app.actor_kind', 'member', true), set_config('app.actor_id', ${ws.a.editor}, true)`,
      );
    }
    await tx.execute(sql`update post set status = ${to} where id = ${postId}`);
  });

/** The steps, from Generating, that bring a post in `mode` to `status` along §11's moves; none if it can't get there. */
function pathTo(status: PostStatus, mode: Mode): PostStatus[] | undefined {
  const approved: Record<string, PostStatus[]> = {
    none: ['approved'],
    agency: ['in-review', 'approved'],
    'agency-then-client': ['in-review', 'with-client', 'approved'],
  };
  const reviewed = mode === 'agency' || mode === 'agency-then-client';
  const client = mode === 'agency-then-client';
  const paths: Partial<Record<PostStatus, PostStatus[] | undefined>> = {
    generating: [],
    'needs-fix': ['needs-fix'],
    failed: ['failed'],
    'in-review': reviewed ? ['in-review'] : undefined,
    'with-client': client ? ['in-review', 'with-client'] : undefined,
    'changes-requested': client ? ['in-review', 'with-client', 'changes-requested'] : undefined,
    approved: mode === null ? undefined : approved[mode],
    exported: mode === null ? undefined : [...(approved[mode] ?? []), 'exported'],
  };
  return paths[status];
}

describe('movePostStatus(db, ctx, change, check)', () => {
  it.each<[string, Mode, [PostStatus, ActorName][]]>([
    [
      'None: QC passes → Approved → Exported',
      'none',
      [
        ['approved', 'system'],
        ['exported', 'system'],
      ],
    ],
    [
      'Agency: In review → an editor approves → an edit sends it back → approved again → Exported',
      'agency',
      [
        ['in-review', 'system'],
        ['approved', 'nadia'],
        ['in-review', 'nadia'],
        ['approved', 'nadia'],
        ['exported', 'nadia'],
      ],
    ],
    [
      'Agency then client: sent → changes asked for → resent → the client approves → Exported',
      'agency-then-client',
      [
        ['in-review', 'system'],
        ['with-client', 'nadia'],
        ['changes-requested', 'reviewer'],
        ['with-client', 'nadia'],
        ['approved', 'reviewer'],
        ['exported', 'nadia'],
      ],
    ],
    [
      'any mode, none chosen yet: Failed with a reason → retried → Needs a fix → retried',
      null,
      [
        ['failed', 'system'],
        ['generating', 'nadia'],
        ['needs-fix', 'system'],
        ['generating', 'nadia'],
      ],
    ],
  ])('moves a post along %s, writing one audit event per change', async (_, mode, steps) => {
    const postId = await newPost('a', mode);
    let from: PostStatus = 'generating';
    for (const [index, [to, name]] of steps.entries()) {
      const actor = actorNamed(name);
      const reason = to === 'failed' ? 'The image service was down' : undefined;
      await expect(move(postId, to, actor, reason)).resolves.toEqual({ from, to });
      const { status, events } = await stateOf(postId);
      expect(status).toBe(to);
      expect(events).toHaveLength(index + 1);
      expect(events[index]).toMatchObject({
        workspace_id: ws.a.id,
        action: 'post.status',
        actor_kind: actor.kind,
        actor_user_id: actor.kind === 'member' ? actor.userId : null,
        review_link_id: actor.kind === 'reviewer' ? actor.reviewLinkId : null,
        post_id: postId,
        detail: { from, to, reason: reason ?? null },
      });
      from = to;
    }
  });

  it.each(MODES.map((mode) => [modeKey(mode), mode] as const))(
    'refuses every move §11 doesn’t allow in mode %s, by the machine and by the database, and writes nothing',
    async (_, mode) => {
      for (const from of POST_STATUSES) {
        const path = pathTo(from, mode);
        if (path === undefined) continue;
        const postId = await newPost('a', mode);
        for (const step of path) await move(postId, step, SYSTEM);
        const before = await stateOf(postId);
        expect(before.status).toBe(from);
        for (const to of POST_STATUSES) {
          const answer = checkStatusMove({ from, to, mode });
          if (answer.ok) continue;
          await expect(move(postId, to, nadia('a')), `${from} → ${to}`).rejects.toEqual(
            new PostStatusError('refused', answer.reason),
          );
          if (to !== from) {
            expect(await refusal(rawMove(postId, to)), `${from} → ${to}, raw`).toBe(
              CHECK_VIOLATION,
            );
          }
        }
        expect(await stateOf(postId)).toEqual(before);
      }
    },
    60_000,
  );

  it('never lets a post that isn’t Approved become Exported, even past the machine', async () => {
    let tried = 0;
    for (const mode of MODES) {
      for (const from of POST_STATUSES) {
        const path = pathTo(from, mode);
        if (from === 'approved' || from === 'exported' || path === undefined) continue;
        const postId = await newPost('a', mode);
        for (const step of path) await move(postId, step, SYSTEM);
        await expect(move(postId, 'exported', nadia('a'))).rejects.toEqual(
          new PostStatusError('refused', 'Only an approved post can be exported'),
        );
        expect(await refusal(rawMove(postId, 'exported'))).toBe(CHECK_VIOLATION);
        expect((await stateOf(postId)).status).toBe(from);
        tried += 1;
      }
    }
    expect(tried).toBeGreaterThanOrEqual(15);
  }, 60_000);

  it('refuses a change with no actor named, and a new post that doesn’t start as generating', async () => {
    const postId = await newPost('a', 'agency');
    expect(await refusal(rawMove(postId, 'in-review', false))).toBe(CHECK_VIOLATION);
    expect(await stateOf(postId)).toEqual({ status: 'generating', events: [] });
    const { batchId, brandId } = ws.a.batches['none'] ?? { batchId: '', brandId: '' };
    expect(
      await refusal(
        db.forWorkspace(ctx('a')).transaction((tx) =>
          tx.insert(post).values({
            workspaceId: ws.a.id,
            batchId,
            brandId,
            language: 'en',
            networks: ['instagram'],
            date: new Date('2027-04-14T09:00:00+06:00'),
            kitVersion: 1,
            status: 'exported',
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('names only a member of the post’s own workspace as its actor', async () => {
    const postId = await newPost('a', 'agency');
    // B's editor isn't a member of A: the audit event's key to the member names the workspace, so the change fails.
    expect(await refusal(move(postId, 'in-review', nadia('b')))).toBe(FOREIGN_KEY_VIOLATION);
    expect(await stateOf(postId)).toEqual({ status: 'generating', events: [] });
  });

  it('finds no post of another workspace, and changes nothing there', async () => {
    const postId = await newPost('a', 'none');
    await expect(
      movePostStatus(db, ctx('b'), { postId, to: 'approved', actor: nadia('b') }, checkStatusMove),
    ).rejects.toEqual(new PostStatusError('not-found', 'post: not found in this workspace'));
    expect(await stateOf(postId)).toEqual({ status: 'generating', events: [] });
  });

  it('keeps every audit event as written: lzp_app can’t change or remove one', async () => {
    const postId = await newPost('a', 'none');
    await move(postId, 'approved', SYSTEM);
    const [event] = (await stateOf(postId)).events;
    const eventId = String(event?.['id']);
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) =>
            tx.update(auditEvent).set({ actorKind: 'member' }).where(eq(auditEvent.id, eventId)),
          ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await refusal(
        db
          .forWorkspace(ctx('a'))
          .transaction((tx) => tx.delete(auditEvent).where(eq(auditEvent.id, eventId))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect((await stateOf(postId)).events).toEqual([event]);
  });

  it('keeps a deleted post’s audit events, with the post no longer named', async () => {
    const postId = await newPost('a', 'none');
    await move(postId, 'approved', SYSTEM);
    const [event] = (await stateOf(postId)).events;
    await db.forWorkspace(ctx('a')).transaction((tx) => tx.delete(post).where(eq(post.id, postId)));
    const { rows } = await owner.query<Record<string, unknown>>(
      'select * from audit_event where id = $1',
      [event?.['id']],
    );
    expect(rows).toEqual([{ ...event, post_id: null }]);
  });

  it('never moves a post to another batch, whose brand may have another approval mode', async () => {
    const other = await newPost('a', 'agency');
    expect(
      await refusal(
        db.forWorkspace(ctx('a')).transaction((tx) =>
          tx
            .update(post)
            .set({ batchId: ws.a.batches['none']?.batchId ?? '' })
            .where(eq(post.id, other)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await db
        .forWorkspace(ctx('a'))
        .transaction((tx) =>
          tx.select({ batchId: post.batchId }).from(post).where(eq(post.id, other)),
        ),
    ).toEqual([{ batchId: ws.a.batches['agency']?.batchId }]);
  });
});
