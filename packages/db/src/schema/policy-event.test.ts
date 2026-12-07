// The policy event log (#429, §22 Controls 4, 5 and 9; §13 Data model "Running and measuring"), checked without a
// database: one row per policy rule that fired (a flag, a refusal or a cap hit), with its rule and a note, in its
// workspace, brand and post. ../policy-event.int.test.ts checks the recorder, the grants and the policy against
// Postgres.
import { readdirSync, readFileSync } from 'node:fs';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { policyEvent, policyEventKinds } from './policy-event.ts';

const folder = new URL('../../migrations/', import.meta.url);
const files = readdirSync(folder).filter((file) => file.endsWith('.sql'));
const migrations = files.map((file) => readFileSync(new URL(file, folder), 'utf8'));
const sql = migrations.join('\n');
/** Every GRANT statement any migration makes on `table`. */
const grantsOn = (table: string) =>
  migrations.flatMap((text) =>
    [...text.matchAll(/GRANT[^;]*;/g)]
      .map(([statement]) => statement)
      .filter((statement) => statement.includes(`"${table}"`)),
  );

describe('the policy_event table', () => {
  const columns = getTableColumns(policyEvent);
  const config = getTableConfig(policyEvent);

  it('holds a flag, refusal or cap hit with its rule and note, in a workspace, brand and post', () => {
    // §13 names the table in the singular, like ai_usage; §22 calls the log policy_events.
    expect(getTableName(policyEvent)).toBe('policy_event');
    expect(Object.keys(columns).sort()).toEqual([
      'brandId',
      'createdAt',
      'id',
      'kind',
      'note',
      'postId',
      'rule',
      'workspaceId',
    ]);
    expect(policyEventKinds).toEqual(['flag', 'refusal', 'cap-hit']);
    expect(JSON.stringify(columns.id.default)).toContain('uuidv7()');
    expect(columns.createdAt.getSQLType()).toBe('timestamp with time zone');
    for (const name of ['workspaceId', 'kind', 'rule', 'note', 'createdAt'] as const) {
      expect(columns[name].notNull, name).toBe(true);
    }
    // A cap hit is the workspace's, with no brand or post (§22 Controls 8).
    expect(columns.brandId.notNull).toBe(false);
    expect(columns.postId.notNull).toBe(false);
  });

  it('refuses a kind, a rule or a note the log has no place for, in the database too', () => {
    const checks = Object.fromEntries(
      config.checks.map((check) => [check.name, JSON.stringify(check.value)]),
    );
    expect(checks['policy_event_kind_check']).toContain("kind in ('flag', 'refusal', 'cap-hit')");
    expect(checks['policy_event_rule_check']).toContain("rule ~ '^[a-z][a-z0-9-]{0,63}$'");
    expect(checks['policy_event_note_check']).toContain('char_length(note) between 1 and 2000');
    expect(sql).toContain(
      `CONSTRAINT "policy_event_kind_check" CHECK (kind in ('flag', 'refusal', 'cap-hit'))`,
    );
    expect(sql).toContain(
      `CONSTRAINT "policy_event_rule_check" CHECK (rule ~ '^[a-z][a-z0-9-]{0,63}$')`,
    );
    expect(sql).toContain(
      `CONSTRAINT "policy_event_note_check" CHECK (char_length(note) between 1 and 2000)`,
    );
  });

  it('names a brand of its own workspace, and goes with the brand when it is deleted', () => {
    const brandKey = config.foreignKeys.find((key) => key.getName() === 'policy_event_brand_fk');
    expect(brandKey?.reference().columns.map((column) => column.name)).toEqual([
      'brand_id',
      'workspace_id',
    ]);
    expect(brandKey?.onDelete).toBe('cascade');
    expect(sql).toMatch(/"policy_event_brand_fk"[^\n]*ON DELETE cascade/);
  });

  it('names a post of its own workspace, and outlives the post when it is deleted', () => {
    const postKey = config.foreignKeys.find((key) => key.getName() === 'policy_event_post_fk');
    expect(postKey?.reference().columns.map((column) => column.name)).toEqual([
      'post_id',
      'workspace_id',
    ]);
    expect(getTableName(postKey?.reference().foreignTable ?? policyEvent)).toBe('post');
    expect(postKey?.reference().foreignColumns.map((column) => column.name)).toEqual([
      'id',
      'workspace_id',
    ]);
    // Drizzle says `set null`; the migration empties only `post_id`, so the event stays in its workspace (#450).
    expect(postKey?.onDelete).toBe('set null');
    // Added to a table that already holds rows: NOT VALID with the post table (0014), so it waits on no scan, and
    // validated in a migration of its own (0015), as squawk wants.
    const added = files.findIndex((name) =>
      readFileSync(new URL(name, folder), 'utf8').includes(
        'ALTER TABLE "policy_event" ADD CONSTRAINT "policy_event_post_fk" FOREIGN KEY ("post_id","workspace_id") REFERENCES "public"."post"("id","workspace_id") ON DELETE SET NULL ("post_id") ON UPDATE no action NOT VALID;',
      ),
    );
    const validated = files.findIndex((name) =>
      readFileSync(new URL(name, folder), 'utf8').includes(
        'ALTER TABLE "policy_event" VALIDATE CONSTRAINT "policy_event_post_fk";',
      ),
    );
    expect(files[added]).toBe('0014_content.sql');
    expect(validated).toBeGreaterThan(added);
  });

  it('is created by an expand-only migration, with §13’s policy in the same file', () => {
    const file = files.find((name) => name.endsWith('_policy_event.sql'));
    expect(file).toBeDefined();
    const text = readFileSync(new URL(String(file), folder), 'utf8');
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "policy_event"');
    expect(text).toContain('ALTER TABLE "policy_event" ENABLE ROW LEVEL SECURITY;');
    expect(text).toContain(
      `CREATE POLICY "workspace_scope" ON "policy_event" AS PERMISSIVE FOR ALL TO public USING (workspace_id = current_setting('app.workspace_id')::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id')::uuid);`,
    );
    // Nothing that exists is dropped, renamed, altered or rewritten.
    const statements = text.replace(/^--.*$/gm, '');
    expect(statements).not.toMatch(
      /\b(DROP|RENAME|ALTER\s+COLUMN|UPDATE\s+"|DELETE\s+FROM|TRUNCATE|INSERT\s+INTO)\b/i,
    );
    expect(config.policies.map((policy) => policy.name)).toEqual(['workspace_scope']);
  });

  it('lets lzp_app read and add events, never change or remove one, and gives lzp_auth nothing', () => {
    expect(grantsOn('policy_event')).toEqual([
      'GRANT SELECT, INSERT ON "policy_event" TO lzp_app;',
    ]);
  });
});
