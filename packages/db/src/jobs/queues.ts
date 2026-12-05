// The job queues (§13 Jobs, the jobs skill, #72). Every payload holds ids only, never content: the workspace's, which
// the job runs in (`db.forWorkspace`), and the ids of what it works on. The one exception is `account-email` (#77),
// whose row belongs to a person and carries no workspace. The handler loads everything else from the
// database, so a retried job reads the current rows, and no post text or address ever sits in the queue's tables.
// The handlers live in apps/worker (Q7); the ai, asset, render, fetch and export handlers come with their features,
// which may add ids to their payloads here, never content.
import { z } from 'zod';

const id = z.uuidv7();

/**
 * Bounded retries with backoff (§13), the same for every queue but the asset queue (below), until a feature's section
 * gives its own numbers. With
 * pg-boss's backoff the waits are about 30-60 s, 1-2 min and 2-4 min: a job that keeps failing stops after 4 tries,
 * within the 15 minutes after which §14's monitoring calls a job stuck. A run still going after `expireInSeconds`
 * (pg-boss's default, 15 minutes, written out because the email outbox relies on it) is failed and retried, which is
 * also how pg-boss notices a run whose process was killed. So a killed run's job runs again only after a wait: the
 * rest of its 15 minutes from the run's start (until pg-boss's next monitor pass finds it expired), then its retry
 * delay, 30 s or more (Argus F4 on #197). A run that fails instead of dying is retried after the delay alone.
 */
const retry: Retry = {
  retryLimit: 3,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 600,
  expireInSeconds: 15 * 60,
};

/** A queue's retries, as pg-boss's `createQueue` takes them. */
interface Retry {
  readonly retryLimit: number;
  readonly retryDelay: number;
  readonly retryBackoff: boolean;
  readonly retryDelayMax: number;
  readonly expireInSeconds: number;
}

/**
 * The asset queue's own (Zeus, 2026-11-28, on #403): the same backoff and 3 retries, from 60 s. Its last try, which
 * rejects a file that never arrived, starts 60 + 120 + 240 = 420 s or more after the first: after the file's 5-minute
 * upload link (@lzp/storage's UPLOAD_LINK_SECONDS) has stopped working, so nothing can land once the row is rejected
 * (Cerberus F2 on #439). The waits are at most 2, 4 and 8 minutes, 14 in all, so a job that keeps failing fast still
 * stops within the 15 minutes after which §14's monitoring calls it stuck.
 */
const assetRetry: Retry = { ...retry, retryDelay: 60 };

/**
 * The shortest time from a queue's first try to its last, in seconds: pg-boss's backoff waits at least
 * `retryDelay × 2^n` before retry n + 1 (at most `retryDelayMax`), and each run takes some time on top.
 */
export function shortestRetryWindowSeconds(name: QueueName): number {
  const { retryLimit, retryDelay, retryDelayMax } = queues[name].queue;
  let total = 0;
  for (let n = 0; n < retryLimit; n += 1) total += Math.min(retryDelayMax, retryDelay * 2 ** n);
  return total;
}

export const queues = {
  /**
   * Each §09 task: one post (or a batch's plan) at a time, or one asset of a brand's library (`tagAsset`, #400), which
   * belongs to no batch. A payload is one or the other, never both.
   */
  ai: {
    payload: z.union([
      z.strictObject({ workspaceId: id, batchId: id, postId: id.optional() }),
      z.strictObject({ workspaceId: id, brandId: id, assetId: id }),
    ]),
    queue: retry,
    // §13: at most 4 posts at a time per workspace, by pg-boss's group concurrency (one group per workspace), with
    // room on the worker for another workspace's jobs while one workspace has its 4 running. The in-process limit is
    // exact in the one worker §13 runs; pg-boss's database-tracked one (groupConcurrency) takes no lock, so fetches at
    // the same moment can start a fifth. With more than one worker (not in the MVP), each would allow 4.
    work: { localGroupConcurrency: 4, localConcurrency: 8 },
  },
  /**
   * An uploaded file of a brand's library (#400, §13 File storage): checked, re-encoded and copied, then marked ready.
   * The file stays in the bucket and its description and tags in the row; the job names them by id.
   */
  asset: {
    payload: z.strictObject({ workspaceId: id, brandId: id, assetId: id }),
    queue: assetRetry,
    // A job may read a hostile PDF for up to 15 s, its reader capped at about 1 GB (#402): one job at a time per
    // workspace, by the same in-process group limit as the ai queue's, and two in all, so a workspace uploading many
    // PDFs holds one reader while another workspace's upload runs in the other (Cerberus F1 on #402).
    work: { localGroupConcurrency: 1, localConcurrency: 2 },
  },
  render: {
    payload: z.strictObject({ workspaceId: id, postId: id, postVersionId: id }),
    queue: retry,
    work: {},
  },
  /** The worker asks the fetcher to read a brand's site or a batch's links (§06, §13). */
  fetch: {
    payload: z.strictObject({ workspaceId: id, brandId: id, batchId: id.optional() }),
    queue: retry,
    work: {},
  },
  export: {
    payload: z.strictObject({ workspaceId: id, exportId: id }),
    queue: retry,
    work: {},
  },
  /**
   * A brand's kit draft (#407, §06 Every way to start a kit): its ready files and saved answers become a draft kit of
   * suggestions. The job loads them by the brand's id; the answers and the files never sit in the queue.
   */
  'kit-draft': {
    payload: z.strictObject({ workspaceId: id, brandId: id }),
    queue: retry,
    // A draft holds a model call per document and one for the profile: one draft at a time per workspace, by the same
    // in-process group limit as the asset queue's, and two in all, so one workspace's drafts never hold the worker.
    work: { localGroupConcurrency: 1, localConcurrency: 2 },
  },
  /** One `email_message` row of the outbox. */
  email: {
    payload: z.strictObject({ workspaceId: id, emailMessageId: id }),
    queue: retry,
    work: {},
  },
  /**
   * One `account_email` row (#77, Athena's decision 3): a sign-in link. It belongs to a person, not a workspace, so
   * its payload has no workspace and its job no group; only packages/auth reaches the row, through the auth handle.
   * Retries bounded like the email job's.
   */
  'account-email': {
    payload: z.strictObject({ accountEmailId: id }),
    queue: retry,
    work: {},
  },
} as const satisfies Record<
  string,
  {
    payload: z.ZodType<object>;
    queue: Retry;
    work: { localGroupConcurrency?: number; localConcurrency?: number };
  }
>;

export type QueueName = keyof typeof queues;
export type Payload<Q extends QueueName> = z.infer<(typeof queues)[Q]['payload']>;

/** The queues whose jobs run in a workspace: their payload carries it, and their handler gets `db.forWorkspace`. */
export type WorkspaceQueue = {
  [Q in QueueName]: Payload<Q> extends { workspaceId: string } ? Q : never;
}[QueueName];

export const queueNames = Object.keys(queues) as readonly QueueName[];

/** The queues that serve no workspace: only `account-email`. */
const accountQueues: readonly Exclude<QueueName, WorkspaceQueue>[] = ['account-email'];

export const workspaceQueueNames = queueNames.filter(
  (name): name is WorkspaceQueue => !(accountQueues as readonly QueueName[]).includes(name),
);

/** The workspace a payload runs in, or null for an account queue's. */
export function workspaceOf(payload: object): string | null {
  return 'workspaceId' in payload && typeof payload.workspaceId === 'string'
    ? payload.workspaceId
    : null;
}

/** A payload a queue refuses. Its message names the fields at fault, never their values. */
export class JobPayloadError extends Error {
  override name = 'JobPayloadError';
}

/**
 * The fields an issue is about: the keys a payload shouldn't have, or the path of one that's wrong. A payload that
 * fits none of a union's shapes (the ai queue's) is about the fields of every shape it was tried against.
 */
function fieldsOf(issue: z.core.$ZodIssue): string[] {
  if (issue.code === 'unrecognized_keys') return issue.keys;
  if (issue.code === 'invalid_union' && issue.errors.length > 0) {
    return issue.errors.flat().flatMap(fieldsOf);
  }
  return [issue.path.join('.') || 'payload'];
}

/** The payload, if it holds exactly the queue's ids; otherwise a JobPayloadError. */
export function checkPayload<Q extends QueueName>(name: Q, payload: unknown): Payload<Q> {
  const result = queues[name].payload.safeParse(payload);
  if (result.success) return result.data as Payload<Q>;
  const fields = result.error.issues.flatMap(fieldsOf);
  throw new JobPayloadError(
    `${name} job refused: a payload holds ids only (check ${[...new Set(fields)].join(', ')})`,
  );
}
