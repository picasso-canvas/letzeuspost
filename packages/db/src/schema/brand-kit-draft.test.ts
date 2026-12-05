// The kit draft's storage as the schema and its hand-written migration declare them (#407, §06 Every way to start a
// kit, Zeus's decisions 1 and 2 on #407): a brand's saved answers, and one draft per brand, kept apart by §13's policy.
// The database itself is checked in ../jobs/kit-draft.int.test.ts and tests/tenancy/jobs.test.ts (CI's services job).
import { readFileSync } from 'node:fs';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { brand, brandKitDraft } from './brands.ts';

const migration = readFileSync(
  new URL('../../migrations/0012_kit_draft.sql', import.meta.url),
  'utf8',
);

/** The migration's statements, comments left out. */
const statements = migration
  .split('--> statement-breakpoint')
  .map((statement) => statement.replace(/^--.*$/gm, '').trim())
  .filter((statement) => statement !== '');

const grantsToApp = statements.filter(
  (statement) => /^GRANT\b/.test(statement) && statement.includes('TO lzp_app'),
);

describe("a brand's saved answers (decision 1)", () => {
  it('are a JSON column and the day they were given, both empty until the agency answers', () => {
    const { answers, answersOn } = getTableColumns(brand);
    expect(answers?.getSQLType()).toBe('jsonb');
    expect(answers?.notNull).toBe(false);
    expect(answersOn?.getSQLType()).toBe('date');
    expect(answersOn?.notNull).toBe(false);
  });

  it('are added, not changed: expand only, safe for the code already running', () => {
    expect(statements).toContain(
      'ALTER TABLE "brand" ADD COLUMN IF NOT EXISTS "answers" jsonb, ADD COLUMN IF NOT EXISTS "answers_on" date;',
    );
    expect(migration).not.toMatch(/\b(DROP|RENAME|ALTER COLUMN|SET NOT NULL)\b/);
  });

  it('may be written by the app role', () => {
    expect(grantsToApp).toContain('GRANT UPDATE ("answers", "answers_on") ON "brand" TO lzp_app;');
  });
});

describe('the kit draft (decision 2)', () => {
  it('keeps row-level security with §13 policy, for reads and writes', () => {
    const name = getTableName(brandKitDraft);
    expect(name).toBe('brand_kit_draft');
    expect(statements).toContain(`ALTER TABLE "${name}" ENABLE ROW LEVEL SECURITY;`);
    const policy = "workspace_id = current_setting('app.workspace_id')::uuid";
    expect(statements).toContain(
      `CREATE POLICY "workspace_scope" ON "${name}" AS PERMISSIVE FOR ALL TO public USING (${policy}) WITH CHECK (${policy});`,
    );
    const scope = getTableConfig(brandKitDraft).policies;
    expect(scope.map((p) => [p.name, p.for])).toEqual([['workspace_scope', 'all']]);
    expect(JSON.stringify(scope[0]?.using)).toContain(policy);
    expect(JSON.stringify(scope[0]?.withCheck)).toContain(policy);
    expect(getTableColumns(brandKitDraft).workspaceId?.notNull).toBe(true);
  });

  it('holds the kit, what needs the agency, what failed, the no-logo marker and when it was drafted', () => {
    const columns = getTableColumns(brandKitDraft);
    expect(Object.keys(columns).sort()).toEqual(
      [
        'id',
        'workspaceId',
        'brandId',
        'kit',
        'needsYou',
        'failed',
        'temporaryWordmark',
        'lookFonts',
        'draftedAt',
      ].sort(),
    );
    expect(columns.kit.notNull).toBe(true);
    expect(columns.needsYou.notNull).toBe(true);
    expect(columns.failed.notNull).toBe(true);
    expect(columns.temporaryWordmark.notNull).toBe(true);
    expect(columns.lookFonts.notNull).toBe(false);
  });

  it('is one row per brand, so a rerun replaces it and adds none', () => {
    const uniques = getTableConfig(brandKitDraft).uniqueConstraints.map((u) =>
      u.columns.map((column) => column.name),
    );
    expect(uniques).toContainEqual(['brand_id']);
    expect(migration).toContain('CONSTRAINT "brand_kit_draft_brand_id_unique" UNIQUE("brand_id")');
  });

  it("is keyed to its brand and that brand's workspace together, and goes with the brand", () => {
    const [key] = getTableConfig(brandKitDraft).foreignKeys;
    const reference = key?.reference();
    expect(reference?.columns.map((column) => column.name)).toEqual(['brand_id', 'workspace_id']);
    expect(reference?.foreignColumns.map((column) => column.name)).toEqual(['id', 'workspace_id']);
    expect(key?.onDelete).toBe('cascade');
    expect(migration).toContain(
      'FOREIGN KEY ("brand_id","workspace_id") REFERENCES "public"."brand"("id","workspace_id") ON DELETE cascade',
    );
  });

  it('lets the app role read, add and replace a draft, but never move it to another brand or workspace', () => {
    const onDraft = grantsToApp.filter((grant) => grant.includes('"brand_kit_draft"'));
    expect(onDraft).toEqual([
      'GRANT SELECT, INSERT ON "brand_kit_draft" TO lzp_app;',
      'GRANT UPDATE ("kit", "needs_you", "failed", "temporary_wordmark", "look_fonts", "drafted_at") ON "brand_kit_draft" TO lzp_app;',
    ]);
  });

  it('runs with the lock and statement timeouts', () => {
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(statements[1]).toBe("SET LOCAL statement_timeout = '60s';");
  });
});
