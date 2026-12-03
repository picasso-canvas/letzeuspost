// The AI usage log (#404, §09 Cost, §22 Controls 9), checked without a database: one row per AI call, with its task,
// model, prompt version, tokens and cost in micro-dollars, in its workspace and brand. ../ai-usage.int.test.ts checks
// the recorder, the grants and the policy against Postgres.
import { readdirSync, readFileSync } from 'node:fs';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { aiUsage } from './ai-usage.ts';

const folder = new URL('../../migrations/', import.meta.url);
const migrations = readdirSync(folder)
  .filter((file) => file.endsWith('.sql'))
  .map((file) => readFileSync(new URL(file, folder), 'utf8'));
/** Every GRANT statement any migration makes on `table`. */
const grantsOn = (table: string) =>
  migrations.flatMap((text) =>
    [...text.matchAll(/GRANT[^;]*;/g)]
      .map(([statement]) => statement)
      .filter((statement) => statement.includes(`"${table}"`)),
  );

describe('the ai_usage table', () => {
  const columns = getTableColumns(aiUsage);
  const config = getTableConfig(aiUsage);

  it('holds a call’s task, model, prompt version, tokens and micro-dollar cost, in a workspace and brand', () => {
    expect(getTableName(aiUsage)).toBe('ai_usage');
    expect(Object.keys(columns).sort()).toEqual([
      'brandId',
      'cacheWriteTokens',
      'cachedTokens',
      'costMicroUsd',
      'createdAt',
      'id',
      'inputTokens',
      'model',
      'outputTokens',
      'promptVersion',
      'task',
      'workspaceId',
    ]);
    expect(JSON.stringify(columns.id.default)).toContain('uuidv7()');
    expect(columns.createdAt.getSQLType()).toBe('timestamp with time zone');
    // Money is integer micro-dollars (§13), wide enough for any sum of calls.
    expect(columns.costMicroUsd.getSQLType()).toBe('bigint');
    for (const name of [
      'workspaceId',
      'task',
      'model',
      'promptVersion',
      'inputTokens',
      'outputTokens',
      'cachedTokens',
      'cacheWriteTokens',
      'costMicroUsd',
    ] as const) {
      expect(columns[name].notNull, name).toBe(true);
    }
  });

  it('keeps a deleted brand’s calls, with the brand emptied, so a workspace’s spend stays counted', () => {
    // A brand's key names its workspace too, so a row can't point at another workspace's brand.
    const brandKey = config.foreignKeys.find((key) => key.getName() === 'ai_usage_brand_fk');
    expect(brandKey?.reference().columns.map((column) => column.name)).toEqual([
      'brand_id',
      'workspace_id',
    ]);
    expect(brandKey?.onDelete).toBe('set null');
    expect(columns.brandId.notNull).toBe(false);
    const sql = migrations.join('\n');
    expect(sql).toMatch(/"ai_usage_brand_fk"[^\n]*ON DELETE SET NULL \("brand_id"\)/);
  });

  it('refuses a negative count or cost, cache writes included', () => {
    const counts = config.checks.find((check) => check.name === 'ai_usage_counts_check');
    const sql = migrations.join('\n');
    for (const column of [
      'input_tokens',
      'output_tokens',
      'cached_tokens',
      'cache_write_tokens',
      'cost_micro_usd',
    ]) {
      expect(JSON.stringify(counts?.value), column).toContain(`${column} >= 0`);
      expect(sql, column).toMatch(
        new RegExp(`"ai_usage_counts_check" CHECK \\([^)]*${column} >= 0`),
      );
    }
  });

  it('meets §13’s policy, as §13 writes it', () => {
    expect(config.policies.map((policy) => policy.name)).toEqual(['workspace_scope']);
  });

  it('lets lzp_app read and add calls, never change or remove one, and gives lzp_auth nothing', () => {
    expect(grantsOn('ai_usage')).toEqual(['GRANT SELECT, INSERT ON "ai_usage" TO lzp_app;']);
  });
});
