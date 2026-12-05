// The worker (§13 What runs): pg-boss on the same Postgres, as the app role, running every job's handler. For now
// the `email` job and the `account-email` job (#77), whose outbox packages/auth gives it, the `asset` job (#402) on
// the file store, the `ai` queue's tagging of a picture (#405) and the `kit-draft` job (#407) when it is given the AI
// settings, and on timers the email outbox's sweep (#210) and the auth tables' prune (#323); the render, fetch and
// export handlers and the scheduled jobs come with their features.
import { createRunner, type RunnerOptions } from '@lzp/ai';
import { createAccountEmails } from '@lzp/auth';
import type { Env } from '@lzp/config';
import { createDb, createJobs, recordAiUsage } from '@lzp/db';
import { renderTemplate } from '@lzp/email';
import { createStorage } from '@lzp/storage';
import { accountEmailJob } from './account-email-job.ts';
import { assetJob } from './asset-job.ts';
import { assetTagJob, type CostCap } from './asset-tag-job.ts';
import { authPrune, scheduleAuthPrune } from './auth-prune.ts';
import { emailJob } from './email-job.ts';
import { emailSweep, scheduleEmailSweep } from './email-sweep.ts';
import { kitDraftJob } from './kit-draft-job.ts';
import { log } from './log.ts';
import { smtpTransport } from './smtp.ts';

export interface Worker {
  /** Lets running jobs finish, then closes the queue, the mail connection and the database. */
  stop: () => Promise<void>;
}

/**
 * What the `ai` queue needs (#405): a provider for each name config/models.ts uses, and the cost-cap check every call
 * waits on (§22 Controls 8). Without them the worker works no `ai` or `kit-draft` queue and the `asset` job queues no
 * tagging, so no model is ever called: there is no live provider or cap yet (#405 is on the mock).
 */
export interface WorkerAi {
  readonly providers: RunnerOptions['providers'];
  readonly underCostCap: CostCap;
}

export interface WorkerOptions {
  readonly pollingIntervalSeconds?: number;
  readonly ai?: WorkerAi;
}

export async function startWorker(
  env: Env<'worker'>,
  options: WorkerOptions = {},
): Promise<Worker> {
  const { ai, ...queueOptions } = options;
  const db = createDb(env.DATABASE_URL);
  const jobs = createJobs({
    url: env.DATABASE_URL,
    db,
    // pg-boss's own failures, by kind: its messages may quote a statement, so they stay out of the log.
    onError: (error) => {
      log('jobs.error', { error: error.name, code: (error as { code?: string }).code });
    },
    ...queueOptions,
  });
  const transport = smtpTransport(env.SMTP_URL);
  const accountEmails = createAccountEmails(env.DATABASE_URL);
  const storage = createStorage(env);
  const delivery = {
    transport,
    render: renderTemplate,
    from: env.EMAIL_FROM,
    appUrl: env.APP_URL,
    log,
  };
  await jobs.start();
  await jobs.work('email', emailJob(delivery));
  await jobs.work('account-email', accountEmailJob({ ...delivery, outbox: accountEmails.outbox }));
  await jobs.work('asset', assetJob({ storage, log, ...(ai === undefined ? {} : { jobs }) }));
  if (ai !== undefined) {
    const runner = createRunner({
      providers: ai.providers,
      recordUsage: (ctx, row) => recordAiUsage(db, ctx, row),
    });
    await jobs.work(
      'ai',
      assetTagJob({ runTask: runner.runTask, storage, underCostCap: ai.underCostCap, log }),
    );
    await jobs.work(
      'kit-draft',
      kitDraftJob({ runTask: runner.runTask, storage, underCostCap: ai.underCostCap, log }),
    );
  }
  const sweep = scheduleEmailSweep(emailSweep({ db, jobs, log }), log);
  const prune = scheduleAuthPrune(authPrune({ prune: accountEmails.prune, log }), log);
  log('worker.started');
  return {
    stop: async () => {
      // The timers first: a run in flight ends before the queue and the databases close under it.
      await Promise.all([sweep.stop(), prune.stop()]);
      await jobs.stop();
      transport.close();
      await accountEmails.close();
      storage.close();
      await db.close();
      log('worker.stopped');
    },
  };
}
