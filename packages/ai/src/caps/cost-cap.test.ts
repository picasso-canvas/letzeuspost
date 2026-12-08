// The caps pause generation in a test with tiny limits (§22 Done when, #431). The real runner runs on the mock
// provider and writes each call's cost into an in-memory usage log; the cost cap reads the month's and the day's spend
// from it before every call, so a call past a tiny cap never reaches the model, and the cap hit is recorded.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mockProvider } from '../mock-provider.ts';
import { createRunner, type AiScope, type TaskDefinition } from '../runner.ts';
import { capLimits, type CapName, type WorkspaceSpend } from './check.ts';
import { AiCapError, createCostCap, withCostCap, type CapHit } from './cost-cap.ts';

const workspaceA = '019ab8c2-7f00-7000-8000-00000000000a';
const workspaceB = '019ab8c2-7f00-7000-8000-00000000000b';
const scopeA: AiScope = {
  workspaceId: workspaceA,
  brandId: '019ab8c2-7f00-7000-8000-0000000000a1',
};
const scopeB: AiScope = {
  workspaceId: workspaceB,
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

/** 1,000 input and 500 output tokens on Opus 5.5: $0.004 + $0.010 = 14,000 micro-dollars a call. */
const usage = { inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0 };
const CALL_COST = 14_000;

const task: TaskDefinition<{ readonly description: string }> = {
  name: 'tagAsset',
  promptVersion: 1,
  instructions: 'Describe the picture.',
  output: z.strictObject({ description: z.string() }),
};

interface Spent {
  readonly workspaceId: string;
  readonly costMicroUsd: number;
  readonly at: Date;
}

/**
 * A runner on the mock provider, guarded by a cost cap with `limits` and each workspace's raised ceiling, over an
 * in-memory usage log that starts with `earlier`. The clock reads `clock.now`.
 */
function setUp(options: {
  ceilings?: Readonly<Record<string, number>>;
  globalDailyMicroUsd?: number;
  earlier?: readonly Spent[];
  now?: Date;
}) {
  const clock = { now: options.now ?? new Date('2026-12-08T03:00:00Z') };
  const log: Spent[] = [...(options.earlier ?? [])];
  const hits: { workspaceId: string; hit: CapHit }[] = [];
  const warnings: { scope: AiScope; warnings: readonly CapName[] }[] = [];
  const reads: { workspace: Date[]; global: string[] } = { workspace: [], global: [] };
  const mock = mockProvider([
    {
      task: 'tagAsset',
      promptVersion: 1,
      responses: Array.from({ length: 10 }, () => ({
        output: { description: 'A cup of tea' },
        usage,
      })),
    },
  ]);
  const { runTask } = createRunner({
    providers: { anthropic: mock },
    recordUsage: ({ workspaceId }, row) => {
      log.push({ workspaceId, costMicroUsd: row.costMicroUsd, at: clock.now });
      return Promise.resolve();
    },
  });
  const sum = (rows: readonly Spent[]) => rows.reduce((total, row) => total + row.costMicroUsd, 0);
  const costCap = createCostCap({
    workspaceSpend: ({ workspaceId }, since): Promise<WorkspaceSpend> => {
      reads.workspace.push(since);
      return Promise.resolve({
        plan: 'starter',
        currency: 'usd',
        aiCeilingMicroUsd: options.ceilings?.[workspaceId] ?? null,
        spentMicroUsd: sum(log.filter((row) => row.workspaceId === workspaceId && row.at >= since)),
      });
    },
    // Like the database's ai_spend_today(): today's total, the UTC day by its own clock, across every workspace.
    globalSpend: ({ workspaceId }) => {
      reads.global.push(workspaceId);
      const today = clock.now.toISOString().slice(0, 10);
      return Promise.resolve(
        sum(log.filter((row) => row.at.toISOString().slice(0, 10) === today)),
      );
    },
    recordCapHit: ({ workspaceId }, hit) => {
      hits.push({ workspaceId, hit });
      return Promise.resolve();
    },
    warn: (scope, list) => warnings.push({ scope, warnings: list }),
    now: () => clock.now,
    limits: { ...capLimits, globalDailyMicroUsd: options.globalDailyMicroUsd ?? 1_000_000 },
  });
  const generate = withCostCap(runTask, costCap);
  return { generate, mock, hits, warnings, reads, clock };
}

describe('the cost caps, with tiny limits', () => {
  it("pause a workspace's generation once its month's spend reaches its ceiling: the next call never reaches the model", async () => {
    const { generate, mock, hits } = setUp({ ceilings: { [workspaceA]: 2 * CALL_COST } });

    await expect(generate(task, { scope: scopeA })).resolves.toEqual({
      description: 'A cup of tea',
    });
    await expect(generate(task, { scope: scopeA })).resolves.toEqual({
      description: 'A cup of tea',
    });
    const paused = generate(task, { scope: scopeA });
    await expect(paused).rejects.toBeInstanceOf(AiCapError);
    await expect(paused).rejects.toMatchObject({ cap: 'workspace-monthly' });
    await expect(paused).rejects.toThrow(/contact us/i);

    expect(mock.calls).toHaveLength(2);
    expect(hits).toEqual([
      {
        workspaceId: workspaceA,
        hit: {
          rule: 'monthly-cap',
          since: new Date('2026-12-01T00:00:00Z'),
          note: 'The workspace’s AI spend since 2026-12-01 (UTC) reached its monthly ceiling: $0.03 of $0.03. Generation is paused until the month ends or the ceiling is raised.',
        },
      },
    ]);
  });

  it('leave another workspace generating when one reaches its own ceiling', async () => {
    const { generate, mock } = setUp({ ceilings: { [workspaceA]: CALL_COST } });
    await generate(task, { scope: scopeA });
    await expect(generate(task, { scope: scopeA })).rejects.toBeInstanceOf(AiCapError);
    await expect(generate(task, { scope: scopeB })).resolves.toEqual({
      description: 'A cup of tea',
    });
    expect(mock.calls).toHaveLength(2);
  });

  it("pause every workspace's generation at the global daily cap, and record the hit in the workspace it stopped", async () => {
    const { generate, mock, hits } = setUp({ globalDailyMicroUsd: CALL_COST });
    await generate(task, { scope: scopeB });

    const paused = generate(task, { scope: scopeA });
    await expect(paused).rejects.toMatchObject({ name: 'AiCapError', cap: 'global-daily' });
    await expect(paused).rejects.toThrow(/contact us/i);
    expect(mock.calls).toHaveLength(1);
    expect(hits).toEqual([
      {
        workspaceId: workspaceA,
        hit: {
          rule: 'global-daily-cap',
          since: new Date('2026-12-08T00:00:00Z'),
          note: 'AI spend across every workspace on 2026-12-08 (UTC) reached the global daily cap: $0.01 of $0.01. Generation is paused for every workspace until the day ends.',
        },
      },
    ]);
  });

  it("count only this month's spend for the ceiling and only today's for the global cap, in UTC", async () => {
    const { generate, reads, clock } = setUp({
      ceilings: { [workspaceA]: CALL_COST },
      globalDailyMicroUsd: CALL_COST,
      earlier: [
        {
          workspaceId: workspaceA,
          costMicroUsd: 5 * CALL_COST,
          at: new Date('2026-11-30T23:59:59Z'),
        },
      ],
      now: new Date('2026-12-01T00:00:00Z'),
    });
    await expect(generate(task, { scope: scopeA })).resolves.toBeDefined();
    clock.now = new Date('2026-12-31T23:59:59.999Z');
    await expect(generate(task, { scope: scopeA })).rejects.toBeInstanceOf(AiCapError);
    expect(reads.workspace).toEqual([
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-01T00:00:00Z'),
    ]);
    // The day's total comes from the database's own clock, read in the scope of the workspace being checked.
    expect(reads.global).toEqual([workspaceA, workspaceA]);
  });

  it('warn from 80% of a cap and still let the call run', async () => {
    const { generate, mock, warnings } = setUp({
      ceilings: { [workspaceA]: Math.ceil(CALL_COST / 0.8) },
    });
    await generate(task, { scope: scopeA });
    expect(warnings).toEqual([]);
    await expect(generate(task, { scope: scopeA })).resolves.toBeDefined();
    expect(warnings).toEqual([{ scope: scopeA, warnings: ['workspace-monthly'] }]);
    expect(mock.calls).toHaveLength(2);
  });

  it('start no call when the spend cannot be read: a cap that cannot be checked is not passed', async () => {
    const mock = mockProvider([]);
    const { runTask } = createRunner({
      providers: { anthropic: mock },
      recordUsage: () => Promise.resolve(),
    });
    const costCap = createCostCap({
      workspaceSpend: () => Promise.reject(new Error('connection reset')),
      globalSpend: () => Promise.resolve(0),
      recordCapHit: () => Promise.resolve(),
      warn: () => undefined,
    });
    await expect(withCostCap(runTask, costCap)(task, { scope: scopeA })).rejects.toThrow(
      'connection reset',
    );
    expect(mock.calls).toHaveLength(0);
  });
});
