// How the worker runs the tagging (#405; §13 What runs; §22 Controls 8), checked without services. startWorker works
// the `ai` queue only when it is given the AI settings, whose type requires a cost-cap check (Cerberus F2 on #405):
// without them it registers no `ai` handler, and the `asset` job queues no tagging, so no picture can lead to a model
// call. With them, the job's runner records each call's usage through packages/db's `recordAiUsage`, in the job's
// workspace. The queue, the rows, the store and the templates are stand-ins; brand-ai.int.test.ts runs the real ones.
import { randomUUIDv7 } from 'node:crypto';
import { mockProvider, type AiScope } from '@lzp/ai';
import type { JobContext, JobHandler, Scoped } from '@lzp/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tagAssetRecording } from '../../../packages/ai/src/tasks/tag-asset.fixtures.ts';

const seen = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  assetJobGotJobs: [] as boolean[],
  usage: [] as { db: unknown; workspaceId: string; task: unknown }[],
  fills: [] as { assetId: string; fields: unknown }[],
  reads: [] as string[],
  db: { close: () => Promise.resolve() },
}));

vi.mock('@lzp/db', () => ({
  SENDING_STALE_AFTER_SECONDS: 300,
  emailOutbox: () => ({}),
  assetProcessing: () => ({}),
  // The tagging's rows: one untagged picture, whatever the ids.
  assetTagging: () => ({
    load: ({ brandId, assetId }: { brandId: string; assetId: string }) =>
      Promise.resolve({
        asset: { id: assetId, brandId, description: null, tags: [], peoplePresent: null },
      }),
    fill: (assetId: string, fields: unknown) => {
      seen.fills.push({ assetId, fields });
      return Promise.resolve(true);
    },
  }),
  recordAiUsage: (db: unknown, ctx: { workspaceId: string }, row: { task: unknown }) => {
    seen.usage.push({ db, workspaceId: ctx.workspaceId, task: row.task });
    return Promise.resolve({ id: randomUUIDv7() });
  },
  createDb: () => seen.db,
  createJobs: () => ({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    work: (queue: string, handler: unknown) => {
      seen.handlers.set(queue, handler);
      return Promise.resolve();
    },
    send: () => Promise.resolve(),
    failedWorkspaces: () => Promise.resolve([]),
  }),
}));

vi.mock('@lzp/auth', () => ({
  createAccountEmails: () => ({
    outbox: {},
    prune: { rateLimitHits: () => Promise.resolve(0), accountEmails: () => Promise.resolve(0) },
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@lzp/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@lzp/storage')>()),
  createStorage: () => ({
    get: (_ctx: unknown, key: string) => {
      seen.reads.push(key);
      return Promise.resolve(new Uint8Array([0x52, 0x49, 0x46, 0x46]));
    },
    put: () => Promise.reject(new Error('not here')),
    close: () => undefined,
  }),
}));

vi.mock('@lzp/email', () => ({ renderTemplate: () => Promise.reject(new Error('not here')) }));

// Records whether the asset job was given the queue to send the tagging on.
vi.mock('./asset-job.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./asset-job.ts')>();
  return {
    ...original,
    assetJob: (deps: Parameters<typeof original.assetJob>[0]) => {
      seen.assetJobGotJobs.push(deps.jobs !== undefined);
      return original.assetJob(deps);
    },
  };
});

const env = {
  LZP_ENV: 'development',
  DATABASE_URL: 'postgres://lzp_app@localhost:5432/letzeuspost',
  STORAGE_ENDPOINT: 'http://localhost:8333',
  STORAGE_REGION: 'us-east-1',
  STORAGE_BUCKET: 'letzeuspost-dev',
  STORAGE_ACCESS_KEY_ID: 'unused',
  STORAGE_SECRET_ACCESS_KEY: 'unused',
  SMTP_URL: 'smtp://localhost:1025',
  EMAIL_FROM: 'posts@letzeuspost.test',
  APP_URL: 'http://localhost:3000',
} as const;

beforeEach(() => {
  seen.handlers.clear();
  seen.assetJobGotJobs.length = 0;
  seen.usage.length = 0;
  seen.fills.length = 0;
  seen.reads.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true); // the worker's log lines
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startWorker and the tagging', () => {
  it('without the AI settings, works no ai queue and queues no tagging', async () => {
    const { startWorker } = await import('./worker.ts');
    const worker = await startWorker(env);
    expect(seen.handlers.has('ai')).toBe(false);
    expect(seen.handlers.has('kit-draft')).toBe(false);
    expect(seen.assetJobGotJobs).toEqual([false]);
    await worker.stop();
  });

  it('with them, works the ai and kit-draft queues and has the asset job queue the tagging of each processed picture', async () => {
    const { startWorker } = await import('./worker.ts');
    const worker = await startWorker(env, {
      ai: {
        providers: { anthropic: mockProvider([]) },
        underCostCap: () => Promise.resolve(true),
      },
    });
    expect([...seen.handlers.keys()]).toEqual([
      'email',
      'account-email',
      'asset',
      'ai',
      'kit-draft',
    ]);
    expect(seen.assetJobGotJobs).toEqual([true]);
    await worker.stop();
  });

  it('checks the cost cap, then records the call’s usage in the job’s workspace through recordAiUsage', async () => {
    const caps: AiScope[] = [];
    const { startWorker } = await import('./worker.ts');
    const worker = await startWorker(env, {
      ai: {
        providers: { anthropic: mockProvider([tagAssetRecording('face')]) },
        underCostCap: (scope) => {
          caps.push(scope);
          return Promise.resolve(true);
        },
      },
    });
    const handler = seen.handlers.get('ai') as JobHandler<'ai'> | undefined;
    const ids = { workspaceId: randomUUIDv7(), brandId: randomUUIDv7(), assetId: randomUUIDv7() };
    const unused: Scoped = { transaction: () => Promise.reject(new Error('stand-in rows')) };
    const job: JobContext<'ai'> = {
      jobId: randomUUIDv7(),
      payload: ids,
      db: unused,
      retryCount: 0,
      lastAttempt: false,
    };
    await handler?.(job);
    expect(caps).toEqual([{ workspaceId: ids.workspaceId, brandId: ids.brandId }]);
    expect(seen.reads).toHaveLength(1);
    expect(seen.usage).toEqual([{ db: seen.db, workspaceId: ids.workspaceId, task: 'tagAsset' }]);
    expect(seen.fills).toEqual([
      { assetId: ids.assetId, fields: expect.objectContaining({ peoplePresent: true }) as unknown },
    ]);
    await worker.stop();
  });

  it('gives the kit-draft handler the same cost-cap check, so it goes on to load the brand rather than stop', async () => {
    const { startWorker } = await import('./worker.ts');
    const worker = await startWorker(env, {
      ai: {
        providers: { anthropic: mockProvider([]) },
        underCostCap: () => Promise.resolve(true),
      },
    });
    const handler = seen.handlers.get('kit-draft') as JobHandler<'kit-draft'> | undefined;
    // Without a cap the handler returns before any read (it fails closed); with one it opens a transaction to load.
    let opened = 0;
    const rows: Scoped = {
      transaction: () => {
        opened += 1;
        return Promise.reject(new Error('stand-in rows'));
      },
    };
    const job: JobContext<'kit-draft'> = {
      jobId: randomUUIDv7(),
      payload: { workspaceId: randomUUIDv7(), brandId: randomUUIDv7() },
      db: rows,
      retryCount: 0,
      lastAttempt: false,
    };
    await expect(handler?.(job)).rejects.toThrow();
    expect(opened).toBe(1);
    await worker.stop();
  });
});
