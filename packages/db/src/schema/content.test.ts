// The content tables (#450, §13 Data model, Content and "Running and measuring"; §11 Post statuses), checked without a
// database: a batch, its ideas, its posts with their append-only versions, the renders, and the audit_event log every
// status change writes to. ../content.int.test.ts and ../post-status.int.test.ts check them against Postgres, and
// tests/tenancy/content.test.ts checks one workspace against another.
import { readdirSync, readFileSync } from 'node:fs';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODES,
  POST_STATUS_MOVES,
  POST_STATUSES,
} from '../../../core/src/post-status/index.ts';
import { auditEvent, auditActorKinds } from './audit-event.ts';
import { approvalModes } from './brands.ts';
import {
  batch,
  batchJobs,
  idea,
  ideaStatuses,
  post,
  postStatuses,
  postVersion,
  postVersionAuthorKinds,
  render,
  renderFormats,
} from './content.ts';

const folder = new URL('../../migrations/', import.meta.url);
const files = readdirSync(folder).filter((file) => file.endsWith('.sql'));
const migrations = files.map((file) => readFileSync(new URL(file, folder), 'utf8'));
const file = files.find((name) => name.endsWith('_content.sql'));
const text = file === undefined ? '' : readFileSync(new URL(file, folder), 'utf8');

/** Every GRANT statement any migration makes on `table`. */
const grantsOn = (table: string) =>
  migrations.flatMap((each) =>
    [...each.matchAll(/GRANT[^;]*;/g)]
      .map(([statement]) => statement)
      .filter((statement) => statement.includes(`"${table}"`)),
  );

const TABLES: readonly PgTable[] = [batch, idea, post, postVersion, render, auditEvent];
const NAMES = ['batch', 'idea', 'post', 'post_version', 'render', 'audit_event'];

const columnsOf = (table: PgTable) => Object.keys(getTableColumns(table)).sort();
const checkOf = (table: PgTable, name: string) =>
  JSON.stringify(getTableConfig(table).checks.find((each) => each.name === name)?.value);

describe('the content tables', () => {
  it('are §13’s batch, idea, post, post_version and render, and the audit_event log', () => {
    expect(TABLES.map((table) => getTableName(table))).toEqual(NAMES);
    expect(columnsOf(batch)).toEqual(
      [
        'id',
        'workspaceId',
        'brandId',
        'job',
        'periodStart',
        'periodEnd',
        'ownerId',
        'sourceUrl',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
    expect(columnsOf(idea)).toEqual(
      [
        'id',
        'workspaceId',
        'batchId',
        'date',
        'kind',
        'layout',
        'pillar',
        'hook',
        'networks',
        'languages',
        'status',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
    expect(columnsOf(post)).toEqual(
      [
        'id',
        'workspaceId',
        'batchId',
        'brandId',
        'ideaId',
        'language',
        'linkedPostId',
        'networks',
        'date',
        'status',
        'statusReason',
        'currentVersion',
        'kitVersion',
        'flags',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
    expect(columnsOf(postVersion)).toEqual(
      [
        'id',
        'workspaceId',
        'postId',
        'version',
        'content',
        'authorKind',
        'authorId',
        'authorTask',
        'reason',
        'changedFields',
        'banglaNaturalness',
        'banglaSpellingGrammar',
        'banglaRegister',
        'banglaCulturalFit',
        'banglaClarity',
        'banglaNotes',
        'banglaJudgeVersion',
        'createdAt',
      ].sort(),
    );
    expect(columnsOf(render)).toEqual(
      [
        'id',
        'workspaceId',
        'contentHash',
        'size',
        'format',
        'storageKey',
        'fitReport',
        'rendererVersion',
        'lookVersion',
        'createdAt',
      ].sort(),
    );
    expect(columnsOf(auditEvent)).toEqual(
      [
        'id',
        'workspaceId',
        'action',
        'actorKind',
        'actorUserId',
        'reviewLinkId',
        'postId',
        'detail',
        'createdAt',
      ].sort(),
    );
  });

  it('give every row a workspace, a uuidv7() id and timestamptz times', () => {
    for (const table of TABLES) {
      const columns = getTableColumns(table);
      const name = getTableName(table);
      expect(columns['workspaceId']?.notNull, name).toBe(true);
      expect(JSON.stringify(columns['id']?.default), name).toContain('uuidv7()');
      expect(columns['createdAt']?.getSQLType(), name).toBe('timestamp with time zone');
    }
    expect(getTableColumns(idea).date.getSQLType()).toBe('timestamp with time zone');
    expect(getTableColumns(post).date.getSQLType()).toBe('timestamp with time zone');
    expect(getTableColumns(post).flags.getSQLType()).toBe('jsonb');
    expect(getTableColumns(postVersion).content.getSQLType()).toBe('jsonb');
    expect(getTableColumns(postVersion).content.notNull).toBe(true);
  });

  it('keeps each row’s parent in its own workspace: every key to a parent names the workspace too', () => {
    const keys = Object.fromEntries(
      TABLES.flatMap((table) =>
        getTableConfig(table).foreignKeys.map((key) => [
          key.getName(),
          {
            columns: key.reference().columns.map((column) => column.name),
            to: getTableName(key.reference().foreignTable),
            onDelete: key.onDelete,
          },
        ]),
      ),
    );
    expect(keys).toEqual({
      batch_brand_fk: {
        columns: ['brand_id', 'workspace_id'],
        to: 'brand',
        onDelete: 'cascade',
      },
      batch_owner_fk: {
        columns: ['workspace_id', 'owner_id'],
        to: 'member',
        onDelete: 'set null',
      },
      idea_batch_fk: { columns: ['batch_id', 'workspace_id'], to: 'batch', onDelete: 'cascade' },
      post_batch_fk: {
        columns: ['batch_id', 'brand_id', 'workspace_id'],
        to: 'batch',
        onDelete: 'cascade',
      },
      post_idea_fk: {
        columns: ['idea_id', 'batch_id', 'workspace_id'],
        to: 'idea',
        onDelete: 'set null',
      },
      post_linked_post_fk: {
        columns: ['linked_post_id', 'workspace_id'],
        to: 'post',
        onDelete: 'set null',
      },
      post_kit_version_fk: {
        columns: ['brand_id', 'kit_version'],
        to: 'brand_kit_version',
        onDelete: 'no action',
      },
      post_version_post_fk: {
        columns: ['post_id', 'workspace_id'],
        to: 'post',
        onDelete: 'cascade',
      },
      post_version_author_fk: {
        columns: ['workspace_id', 'author_id'],
        to: 'member',
        onDelete: 'set null',
      },
      render_workspace_fk: { columns: ['workspace_id'], to: 'workspace', onDelete: 'cascade' },
      audit_event_workspace_fk: {
        columns: ['workspace_id'],
        to: 'workspace',
        onDelete: 'cascade',
      },
      audit_event_actor_fk: {
        columns: ['workspace_id', 'actor_user_id'],
        to: 'member',
        onDelete: 'set null',
      },
      audit_event_post_fk: {
        columns: ['post_id', 'workspace_id'],
        to: 'post',
        onDelete: 'set null',
      },
    });
    // A post's kit version is checked when its transaction commits: deleting a brand or a workspace removes its kit
    // versions and its posts by two cascades, in an order Postgres doesn't promise, and the check must come after
    // both. Deleting a kit version a post uses is still refused, at commit. Drizzle can't declare it.
    expect(text).toMatch(
      /"post_kit_version_fk"[^\n]*ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED,\n/,
    );
    // A column list on SET NULL keeps the row in its workspace (Postgres 15+); Drizzle can't declare it.
    for (const [name, column] of [
      ['batch_owner_fk', 'owner_id'],
      ['post_idea_fk', 'idea_id'],
      ['post_linked_post_fk', 'linked_post_id'],
      ['post_version_author_fk', 'author_id'],
      ['audit_event_actor_fk', 'actor_user_id'],
      ['audit_event_post_fk', 'post_id'],
    ]) {
      expect(text).toMatch(
        new RegExp(`"${String(name)}"[^\\n]*ON DELETE SET NULL \\("${String(column)}"\\)`),
      );
    }
  });

  it('has an index behind every key, so a cascade or a SET NULL never scans a table', () => {
    for (const table of TABLES) {
      const config = getTableConfig(table);
      const leading = [
        ...config.indexes.map((each) =>
          each.config.columns.map((column) => ('name' in column ? column.name : '')),
        ),
        ...config.uniqueConstraints.map((each) => each.columns.map((column) => column.name)),
        ['id'],
      ];
      for (const key of config.foreignKeys) {
        const columns = key.reference().columns.map((column) => column.name);
        const served = leading.some(
          (index) =>
            index.length >= columns.length &&
            [...index.slice(0, columns.length)].sort().join() === [...columns].sort().join(),
        );
        expect(served, `${getTableName(table)}: ${key.getName()}`).toBe(true);
      }
    }
  });

  it('holds only the values the plan names, in the database too', () => {
    expect([...postStatuses]).toEqual([...POST_STATUSES]);
    expect([...approvalModes]).toEqual([...APPROVAL_MODES]);
    expect([...batchJobs]).toEqual(['calendar', 'one-off', 'link', 'holidays', 'sample']);
    expect([...ideaStatuses]).toEqual(['planned', 'dropped', 'generated']);
    expect([...renderFormats]).toEqual(['png', 'jpg', 'pdf', 'webp']);
    expect([...postVersionAuthorKinds]).toEqual(['member', 'ai']);
    expect([...auditActorKinds]).toEqual(['member', 'reviewer', 'system']);
    expect(checkOf(post, 'post_status_check')).toContain(
      "status in ('generating', 'needs-fix', 'in-review', 'with-client', 'changes-requested', 'approved', 'exported', 'failed')",
    );
    expect(getTableColumns(post).status.default).toBe('generating');
    expect(checkOf(post, 'post_language_check')).toContain("language in ('en', 'bn')");
    expect(checkOf(render, 'render_storage_key_check')).toContain(
      "storage_key = 'ws/' || workspace_id::text || '/renders/' || content_hash || '.' || format",
    );
    // Each check is in a migration: 0014 made most; a later one adds its own (`ADD CONSTRAINT "…" CHECK (`).
    for (const table of TABLES) {
      for (const check of getTableConfig(table).checks) {
        expect(
          migrations.some((each) => each.includes(`CONSTRAINT "${check.name}" CHECK (`)),
          check.name,
        ).toBe(true);
      }
    }
  });

  it('is created by one expand-only migration, with §13’s policy on every table in the same file', () => {
    expect(file).toBeDefined();
    for (const name of NAMES) {
      expect(text).toContain(`CREATE TABLE IF NOT EXISTS "${name}"`);
      expect(text).toContain(`ALTER TABLE "${name}" ENABLE ROW LEVEL SECURITY;`);
      expect(text).toContain(
        `CREATE POLICY "workspace_scope" ON "${name}" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);`,
      );
    }
    for (const table of TABLES) {
      expect(getTableConfig(table).policies.map((policy) => policy.name)).toEqual([
        'workspace_scope',
      ]);
    }
    // Nothing that exists is dropped, renamed, altered or rewritten (the functions' bodies insert into the new log).
    const statements = text.replace(/^--.*$/gm, '').replace(/\$\$[\s\S]*?\$\$/g, '');
    expect(statements).not.toMatch(
      /\b(DROP|RENAME|ALTER\s+COLUMN|UPDATE\s+"|DELETE\s+FROM|TRUNCATE|INSERT\s+INTO)\b/i,
    );
    for (const index of [...text.matchAll(/CREATE (?:UNIQUE )?INDEX[^;]*;/g)]) {
      expect(index[0]).toContain('IF NOT EXISTS');
    }
  });

  it('keeps every version, render and audit event as written: lzp_app reads and adds them, never changes or removes one', () => {
    expect(grantsOn('post_version')).toEqual([
      'GRANT SELECT, INSERT ON "post_version" TO lzp_app;',
    ]);
    expect(grantsOn('render')).toEqual(['GRANT SELECT, INSERT ON "render" TO lzp_app;']);
    expect(grantsOn('audit_event')).toEqual(['GRANT SELECT, INSERT ON "audit_event" TO lzp_app;']);
    // The rest: read, add and delete; change only what the app changes (never a row's workspace, brand or batch).
    expect(grantsOn('batch')).toEqual([
      'GRANT SELECT, INSERT, DELETE ON "batch" TO lzp_app;',
      'GRANT UPDATE ("period_start", "period_end", "owner_id", "updated_at") ON "batch" TO lzp_app;',
    ]);
    expect(grantsOn('idea')).toEqual([
      'GRANT SELECT, INSERT, DELETE ON "idea" TO lzp_app;',
      'GRANT UPDATE ("date", "kind", "layout", "pillar", "hook", "networks", "languages", "status", "updated_at") ON "idea" TO lzp_app;',
    ]);
    expect(grantsOn('post')).toEqual([
      'GRANT SELECT, INSERT, DELETE ON "post" TO lzp_app;',
      'GRANT UPDATE ("linked_post_id", "networks", "date", "status", "status_reason", "current_version", "flags", "updated_at") ON "post" TO lzp_app;',
    ]);
    expect(text).not.toMatch(/lzp_auth/);
  });
});

const BANGLA_SCORES = [
  'bangla_naturalness',
  'bangla_spelling_grammar',
  'bangla_register',
  'bangla_cultural_fit',
  'bangla_clarity',
] as const;
const banglaFile = files.find((name) => name.endsWith('_post_version_bangla.sql'));
const banglaText =
  banglaFile === undefined ? '' : readFileSync(new URL(banglaFile, folder), 'utf8');
const validateFile = files.find((name) => name.endsWith('_post_version_bangla_validate.sql'));
const validateText =
  validateFile === undefined ? '' : readFileSync(new URL(validateFile, folder), 'utf8');
/** A migration's statements, without its comments. */
const statementsOf = (sqlText: string) => sqlText.replace(/^--.*$/gm, '');

describe('the banglaJudge scores of a version (#430, §09 Native Bangla)', () => {
  it('keeps the five scores, the notes and the prompt version with the version, empty on one not judged', () => {
    const columns = Object.values(getTableColumns(postVersion));
    const named = (name: string) => columns.find((column) => column.name === name);
    for (const name of [...BANGLA_SCORES, 'bangla_judge_version']) {
      expect(named(name)?.getSQLType(), name).toBe('bigint');
      expect(named(name)?.notNull, name).toBe(false);
      expect(named(name)?.hasDefault, name).toBe(false);
    }
    expect(named('bangla_notes')?.getSQLType()).toBe('text[]');
    expect(named('bangla_notes')?.notNull).toBe(false);
  });

  it('holds all of a judgement or none, each score 1 to 5, and a note for each score below 4', () => {
    const rule = checkOf(postVersion, 'post_version_bangla_check');
    for (const name of [...BANGLA_SCORES, 'bangla_notes', 'bangla_judge_version']) {
      // Each column is empty in one branch and named not null in the other: a NULL can't make the check pass.
      expect(rule, name).toContain(`${name} is null`);
      expect(rule, name).toContain(`${name} is not null`);
    }
    for (const name of BANGLA_SCORES) expect(rule, name).toContain(`${name} between 1 and 5`);
    expect(rule).toContain('bangla_judge_version >= 1');
    expect(rule).toContain('cardinality(bangla_notes) <= 10');
    expect(rule).toContain('array_position(bangla_notes, null) is null');
    expect(rule).toContain("length(array_to_string(bangla_notes, '')) <= 6000");
    expect(rule).toContain(
      'least(bangla_naturalness, bangla_spelling_grammar, bangla_register, bangla_cultural_fit, bangla_clarity) >= 4 or cardinality(bangla_notes) >= 1',
    );
  });

  it('is added by an expand-only migration, its check NOT VALID and validated in the next one', () => {
    expect(banglaFile).toBeDefined();
    expect(validateFile).toBeDefined();
    const at = (name: string | undefined) => files.indexOf(name ?? '');
    expect(at(validateFile)).toBe(at(banglaFile) + 1);
    for (const name of [...BANGLA_SCORES, 'bangla_judge_version']) {
      expect(banglaText).toContain(
        `ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "${name}" bigint;`,
      );
    }
    expect(banglaText).toContain(
      'ALTER TABLE "post_version" ADD COLUMN IF NOT EXISTS "bangla_notes" text[];',
    );
    expect(banglaText).toMatch(
      /ALTER TABLE "post_version" ADD CONSTRAINT "post_version_bangla_check" CHECK \([^;]*\) NOT VALID;/,
    );
    expect(validateText).toContain(
      'ALTER TABLE "post_version" VALIDATE CONSTRAINT "post_version_bangla_check";',
    );
    for (const each of [banglaText, validateText]) {
      expect(each).toContain("SET LOCAL lock_timeout = '5s';");
      expect(each).toContain("SET LOCAL statement_timeout = '60s';");
      expect(statementsOf(each)).not.toMatch(
        /\b(DROP|RENAME|ALTER\s+COLUMN|UPDATE\s+"|DELETE\s+FROM|TRUNCATE|INSERT\s+INTO|GRANT|REVOKE|DEFAULT)\b/i,
      );
    }
    // The app role adds versions with their scores and can't change one: 0014's grant covers the new columns.
    expect(grantsOn('post_version')).toEqual([
      'GRANT SELECT, INSERT ON "post_version" TO lzp_app;',
    ]);
  });
});

/** The rows of the trigger function's list of moves: `('from', 'to', 'mode')`, `*` for every mode. */
function triggerMoves(): string[] {
  const body = /FUNCTION "post_status_guard"\(\)[\s\S]*?\$\$([\s\S]*?)\$\$/.exec(text)?.[1] ?? '';
  return [...body.matchAll(/\('([a-z-]+)', '([a-z-]+)', '([a-z*-]+)'\)/g)].map(
    ([, from, to, mode]) => `${String(from)}>${String(to)} ${String(mode)}`,
  );
}

describe('the post status guard in Postgres (the second wall)', () => {
  it('lists exactly @lzp/core’s moves, mode by mode', () => {
    const expected = POST_STATUS_MOVES.flatMap((move) =>
      move.modes === 'any'
        ? [`${move.from}>${move.to} *`]
        : move.modes.map((mode) => `${move.from}>${move.to} ${mode}`),
    );
    expect(triggerMoves().sort()).toEqual(expected.sort());
    expect(expected.length).toBeGreaterThan(14);
  });

  it('runs before every insert and every change of status, and writes the audit event itself', () => {
    expect(text).toContain(
      'CREATE OR REPLACE TRIGGER "post_status_guard" BEFORE INSERT OR UPDATE OF "status" ON "post"',
    );
    expect(text).toContain('INSERT INTO public.audit_event');
    expect(text).toMatch(/new post starts as generating/);
  });
});
