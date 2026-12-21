// The content tables, one workspace against another (#450; §13 Keeping workspaces apart; §17 the tenancy suite): A's
// unit of work, run as the app runs one, can neither read nor write B's batches, ideas, posts, post versions, renders
// or audit events, whether a statement names B's rows, makes a row in B, or makes a row of A's that points at B's (a
// policy event of A's naming B's post, too).
// Afterwards B's rows, read by the owner role, are exactly as they were.
//
// Not a `tenancy(…)` block: those name entries of the inventory (routes, actions, queues, jobs), and these tables have
// no route or job yet. When the batch and the editor add theirs, their own cases join the inventory.
import { randomUUIDv7 } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkStatusMove } from '../../packages/core/src/post-status/index.ts';
import {
  auditEvent,
  batch,
  idea,
  movePostStatus,
  post,
  postVersion,
  render,
  type Tx,
  type WorkspaceCtx,
} from '../../packages/db/src/index.ts';
import { setUpTenancy, text, type Row, type Tenancy } from './fixtures.ts';

/** What one statement in A's unit of work came to: refused by Postgres, or its rows and the count it touched. */
type Outcome = { refused: string } | { rows: Row[]; count: number | null };

/** Refused for want of a privilege or by the policy (42501), or nothing came back and nothing was touched. */
const REACHED_NOTHING: Outcome[] = [{ refused: '42501' }, { rows: [], count: 0 }];

/** The SQLSTATE under whatever wraps the driver's error (Drizzle puts it in `cause`), if there is one. */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (typeof current === 'object' && current !== null) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

/** One workspace's content: a row in each of the six tables. */
interface Content {
  batchId: string;
  ideaId: string;
  postId: string;
  versionId: string;
  renderId: string;
  hash: string;
  auditId: string;
}

const TABLES = ['batch', 'idea', 'post', 'post_version', 'render', 'audit_event'] as const;

describe('the content tables: another workspace can neither read nor write a row', () => {
  let t: Tenancy;
  let made: Record<'a' | 'b', Content>;

  /** Workspace `letter`'s batch, idea, post (moved once, which writes its audit event), version and render. */
  async function contentOf(letter: 'a' | 'b'): Promise<Content> {
    const rows = t[letter];
    const ctx: WorkspaceCtx = rows.ctx;
    const workspaceId = ctx.workspaceId;
    // Lowercase hex, as the table's check wants: `aaa…` for A, `bbb…` for B.
    const hash = letter.repeat(64);
    const content = await t.app.forWorkspace(ctx).transaction(async (tx) => {
      const [newBatch] = await tx
        .insert(batch)
        .values({
          workspaceId,
          brandId: rows.brand.id,
          job: 'calendar',
          periodStart: '2027-04-01',
          periodEnd: '2027-04-30',
          ownerId: rows.owner.id,
        })
        .returning({ id: batch.id });
      const batchId = String(newBatch?.id);
      const [newIdea] = await tx
        .insert(idea)
        .values({
          workspaceId,
          batchId,
          date: new Date('2027-04-14T09:00:00+06:00'),
          kind: 'festival',
          layout: 'headline',
          hook: `Pohela Boishakh ${letter} ${t.run}`,
          networks: ['facebook'],
          languages: ['bn'],
        })
        .returning({ id: idea.id });
      const ideaId = String(newIdea?.id);
      const [newPost] = await tx
        .insert(post)
        .values({
          workspaceId,
          batchId,
          brandId: rows.brand.id,
          ideaId,
          language: 'bn',
          networks: ['facebook'],
          date: new Date('2027-04-14T09:00:00+06:00'),
          kitVersion: 1,
        })
        .returning({ id: post.id });
      const postId = String(newPost?.id);
      const [version] = await tx
        .insert(postVersion)
        .values({
          workspaceId,
          postId,
          version: 1,
          content: { version: 2, slides: [{ headline: `শুভ নববর্ষ ${letter}` }] },
          authorKind: 'ai',
          authorTask: 'writePost',
        })
        .returning({ id: postVersion.id });
      const [rendered] = await tx
        .insert(render)
        .values({
          workspaceId,
          contentHash: hash,
          size: '1080x1350',
          format: 'png',
          storageKey: `ws/${workspaceId}/renders/${hash}.png`,
          rendererVersion: '1.0.0',
          lookVersion: 'warm-1',
        })
        .returning({ id: render.id });
      return {
        batchId,
        ideaId,
        postId,
        versionId: String(version?.id),
        renderId: String(rendered?.id),
        hash,
      };
    });
    // The fixture's brand has no approval mode yet, so Needs a fix is a move it may make (§11).
    await movePostStatus(
      t.app,
      ctx,
      {
        postId: content.postId,
        to: 'needs-fix',
        reason: 'Slide 2’s text didn’t fit',
        actor: { kind: 'member', userId: rows.owner.id },
      },
      checkStatusMove,
    );
    const [event] = await t.app
      .forWorkspace(ctx)
      .transaction((tx) => tx.select({ id: auditEvent.id }).from(auditEvent));
    return { ...content, auditId: String(event?.id) };
  }

  /** Everything workspace `workspaceId` holds in the six tables, read by the owner role, in a fixed order. */
  async function everything(workspaceId: string): Promise<Record<string, Row[]>> {
    const found: Record<string, Row[]> = {};
    for (const table of TABLES) {
      found[table] = await t.asOwner(
        `select * from ${table} where workspace_id = '${workspaceId}' order by id`,
      );
    }
    return found;
  }

  beforeAll(async () => {
    t = await setUpTenancy('content');
    made = { a: await contentOf('a'), b: await contentOf('b') };
  }, 60_000);

  afterAll(async () => {
    await t.close();
  });

  /** One statement, alone in a unit of work of A's: Postgres's refusal, by its code, or what came back. */
  async function tryInA(statement: string): Promise<Outcome> {
    try {
      const result = await t.app
        .forWorkspace(t.a.ctx)
        .transaction((tx: Tx) => tx.execute<Row>(statement));
      return { rows: result.rows, count: result.rowCount };
    } catch (error) {
      const code = sqlState(error);
      if (code === undefined) throw error;
      return { refused: code };
    }
  }

  it('shows A only its own rows, even from a query with no workspace filter', async () => {
    const seen = await t.app.forWorkspace(t.a.ctx).transaction(async (tx) => ({
      batches: await tx.select({ id: batch.id }).from(batch),
      ideas: await tx.select({ id: idea.id }).from(idea),
      posts: await tx.select({ id: post.id }).from(post),
      versions: await tx.select({ id: postVersion.id }).from(postVersion),
      renders: await tx.select({ id: render.id }).from(render),
      events: await tx.select({ id: auditEvent.id }).from(auditEvent),
    }));
    expect(seen).toEqual({
      batches: [{ id: made.a.batchId }],
      ideas: [{ id: made.a.ideaId }],
      posts: [{ id: made.a.postId }],
      versions: [{ id: made.a.versionId }],
      renders: [{ id: made.a.renderId }],
      events: [{ id: made.a.auditId }],
    });
  });

  it('returns nothing, changes nothing and makes nothing when A’s unit of work names B’s rows', async () => {
    const b = t.b.ctx.workspaceId;
    const a = t.a.ctx.workspaceId;
    const before = await everything(b);
    const planted = `planted-${t.run}`;
    const plantedHash = 'c'.repeat(64);
    const statements = [
      // Batches.
      text`select id from batch where workspace_id = ${b}`,
      text`update batch set period_end = '2027-05-31' where workspace_id = ${b} returning id`,
      text`update batch set owner_id = null where id = ${made.b.batchId} returning id`,
      text`delete from batch where workspace_id = ${b} returning id`,
      text`insert into batch (workspace_id, brand_id, job) values (${b}, ${t.b.brand.id}, 'one-off') returning id`,
      // Ideas.
      text`select id, hook from idea where workspace_id = ${b}`,
      text`update idea set hook = ${planted} where workspace_id = ${b} returning id`,
      text`delete from idea where id = ${made.b.ideaId} returning id`,
      text`insert into idea (workspace_id, batch_id, date, kind, layout, hook, networks, languages)
           values (${b}, ${made.b.batchId}, now(), 'festival', 'headline', ${planted}, '{facebook}', '{en}')
           returning id`,
      // Posts: their status above all.
      text`select id, status from post where workspace_id = ${b}`,
      text`update post set status = 'generating' where id = ${made.b.postId} returning id`,
      text`update post set flags = '{"claimsConfirmed": true}'::jsonb where workspace_id = ${b} returning id`,
      text`update post set workspace_id = ${b} where id = ${made.a.postId} returning id`,
      text`delete from post where workspace_id = ${b} returning id`,
      text`insert into post (workspace_id, batch_id, brand_id, language, networks, date, kit_version)
           values (${b}, ${made.b.batchId}, ${t.b.brand.id}, 'en', '{facebook}', now(), 1) returning id`,
      // Post versions: append-only everywhere, so a change or a removal is refused outright.
      text`select id, content from post_version where workspace_id = ${b}`,
      text`update post_version set content = '{}'::jsonb where workspace_id = ${b} returning id`,
      text`delete from post_version where workspace_id = ${b} returning id`,
      text`insert into post_version (workspace_id, post_id, version, content, author_kind, author_task)
           values (${b}, ${made.b.postId}, 2, '{}'::jsonb, 'ai', 'writePost') returning id`,
      // Renders: append-only too.
      text`select id, storage_key from render where workspace_id = ${b}`,
      text`select id from render where content_hash = ${made.b.hash}`,
      text`update render set look_version = ${planted} where workspace_id = ${b} returning id`,
      text`delete from render where workspace_id = ${b} returning id`,
      text`insert into render (workspace_id, content_hash, size, format, storage_key, renderer_version, look_version)
           values (${b}, ${plantedHash}, '1080x1350', 'png', ${`ws/${b}/renders/${plantedHash}.png`}, '1.0.0', ${planted})
           returning id`,
      // Audit events: append-only, and none of B's can be read, forged or erased.
      text`select id, detail from audit_event where workspace_id = ${b}`,
      text`select id from audit_event where post_id = ${made.b.postId}`,
      text`update audit_event set actor_kind = 'system' where workspace_id = ${b} returning id`,
      text`delete from audit_event where workspace_id = ${b} returning id`,
      text`insert into audit_event (workspace_id, action, actor_kind, post_id, detail)
           values (${b}, 'post.status', 'system', ${made.b.postId}, '{"from": "approved", "to": "exported"}'::jsonb)
           returning id`,
    ];
    for (const statement of statements) {
      expect(REACHED_NOTHING, statement).toContainEqual(await tryInA(statement));
    }

    // Rows of A's own that point at B's: the policy lets them in (they are A's), and each key, which names A's
    // workspace with the parent, finds no such parent in A (23503).
    const pointingAtB = [
      text`insert into batch (workspace_id, brand_id, job) values (${a}, ${t.b.brand.id}, 'one-off') returning id`,
      text`insert into idea (workspace_id, batch_id, date, kind, layout, hook, networks, languages)
           values (${a}, ${made.b.batchId}, now(), 'festival', 'headline', ${planted}, '{facebook}', '{en}')
           returning id`,
      text`insert into post (workspace_id, batch_id, brand_id, language, networks, date, kit_version)
           values (${a}, ${made.b.batchId}, ${t.b.brand.id}, 'en', '{facebook}', now(), 1) returning id`,
      text`insert into post (workspace_id, batch_id, brand_id, idea_id, language, networks, date, kit_version)
           values (${a}, ${made.a.batchId}, ${t.a.brand.id}, ${made.b.ideaId}, 'en', '{facebook}', now(), 1)
           returning id`,
      text`insert into post (workspace_id, batch_id, brand_id, linked_post_id, language, networks, date, kit_version)
           values (${a}, ${made.a.batchId}, ${t.a.brand.id}, ${made.b.postId}, 'en', '{facebook}', now(), 1)
           returning id`,
      text`insert into post_version (workspace_id, post_id, version, content, author_kind, author_task)
           values (${a}, ${made.b.postId}, 2, '{}'::jsonb, 'ai', 'writePost') returning id`,
      text`insert into post_version (workspace_id, post_id, version, content, author_kind, author_id)
           values (${a}, ${made.a.postId}, 2, '{}'::jsonb, 'member', ${t.b.owner.id}) returning id`,
      text`insert into audit_event (workspace_id, action, actor_kind, post_id)
           values (${a}, 'post.status', 'system', ${made.b.postId}) returning id`,
      text`insert into audit_event (workspace_id, action, actor_kind, actor_user_id)
           values (${a}, 'post.status', 'member', ${t.b.owner.id}) returning id`,
      // A policy event of A's, about A's brand, naming B's post (#450, Argus F1).
      text`insert into policy_event (workspace_id, brand_id, post_id, kind, rule, note)
           values (${a}, ${t.a.brand.id}, ${made.b.postId}, 'flag', 'health-claim', ${planted}) returning id`,
    ];
    for (const statement of pointingAtB) {
      expect(await tryInA(statement), statement).toEqual({ refused: '23503' });
    }
    // And a render of A's whose file is in B's folder: refused by the check that holds a key to its own workspace.
    const hash = randomUUIDv7().replaceAll('-', '').padEnd(64, '0');
    expect(
      await tryInA(
        text`insert into render (workspace_id, content_hash, size, format, storage_key, renderer_version, look_version)
             values (${a}, ${hash}, '1080x1350', 'png', ${`ws/${b}/renders/${hash}.png`}, '1.0.0', 'warm-1')
             returning id`,
      ),
    ).toEqual({ refused: '23514' });

    // B's own unit of work can't reach A's post either: the status door finds no such post.
    await expect(
      movePostStatus(
        t.app,
        t.b.ctx,
        {
          postId: made.a.postId,
          to: 'generating',
          actor: { kind: 'member', userId: t.b.owner.id },
        },
        checkStatusMove,
      ),
    ).rejects.toThrow('post: not found in this workspace');

    // B's rows, read by the owner role, are as they were: nothing changed, removed or added.
    expect(await everything(b)).toEqual(before);
    expect(
      await t.asOwner(
        text`select id from idea where hook = ${planted}
             union all select id from render where look_version = ${planted}`,
      ),
    ).toEqual([]);
  });
});
