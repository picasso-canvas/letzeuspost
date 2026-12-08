// @lzp/db: the scoped helper, the migrations and the workspace tables. The raw client never leaves this package;
// packages/auth has its own handle in `@lzp/db/auth` (Q5). Better Auth's tables (user, session, account, verification)
// are exported only from there (#176): workspace code has no use for them, and its role can't reach them anyway.
export { createDb, type Db, type Scoped, type Tx, type WorkspaceCtx } from './db.ts';
export { migrate } from './migrate.ts';
export { invitation, member, roles, workspace } from './schema.ts';
export { emailMessage, emailStatuses, type EmailStatus } from './schema/email-message.ts';
// Brands and their kit versions (#399): a kit is saved only through `brandKits(db, BrandKitSchema).saveKit`.
export { approvalModes, brand, brandKitVersion, type ApprovalMode } from './schema/brands.ts';
export {
  brandKits,
  type BrandKits,
  type KitSchema,
  type KitVersion,
  type NewBrand,
} from './brand-kits.ts';
// A brand's library (#400): a row per file, `waiting` until the `asset` job has processed it.
export {
  asset,
  assetKinds,
  assetSources,
  assetStatuses,
  type AssetKind,
  type AssetSource,
  type AssetStatus,
} from './schema/assets.ts';
// An upload round (#403): its `waiting` rows and their jobs, under the plan's storage limit.
export {
  startUploads,
  type NewUpload,
  type QuotaAnswer,
  type SendAssetJob,
  type StartedUploads,
  type StorageUse,
  type UploadRound,
} from './uploads.ts';
// The app role's rate limiter (#403, §13): a workspace's buckets, in `workspace_rate_limit_hit`.
export { hitWorkspaceRateLimit, WORKSPACE_RATE_LIMIT_LOCK } from './rate-limits.ts';
export { workspaceRateLimitHit } from './schema/rate-limits.ts';
// The AI usage log (#404, §09 Cost): one row per AI call, written by @lzp/ai's runner.
export { recordAiUsage, type NewAiUsage } from './ai-usage.ts';
export { aiUsage } from './schema/ai-usage.ts';
// What the cost caps read before each AI call (#431, §22 Controls 8): a workspace's plan, raised ceiling and spend,
// and every workspace's spend today.
export { globalAiSpendToday, workspaceAiSpend, type WorkspaceAiSpend } from './ai-spend.ts';
// The policy event log (#429, §22 Controls 9): one row per policy rule that fired, written by @lzp/ai's qc, and one
// per cost cap and period that paused generation (#431).
export {
  CAP_HIT_LOCK,
  recordCapHit,
  recordPolicyEvent,
  type NewCapHit,
  type NewPolicyEvent,
} from './policy-event.ts';
export { policyEvent, policyEventKinds, type PolicyEventKind } from './schema/policy-event.ts';
// The content tables (#450, §13): a batch, its ideas and posts, every version of a post (append-only), the renders,
// and the audit log. A post's status changes only through `movePostStatus`, with @lzp/core's `checkStatusMove`.
export {
  batch,
  batchJobs,
  idea,
  ideaStatuses,
  post,
  postLanguages,
  postStatuses,
  postVersion,
  postVersionAuthorKinds,
  render,
  type BatchJob,
  type IdeaStatus,
  type PostLanguage,
  type PostStatusValue,
  type PostVersionAuthorKind,
  type RenderFormat,
} from './schema/content.ts';
export { auditActorKinds, auditEvent, type AuditActorKind } from './schema/audit-event.ts';
export {
  movePostStatus,
  PostStatusError,
  type CheckStatusMove,
  type PostStatusChange,
  type StatusActor,
} from './post-status.ts';
// Jobs (§13, Q7): the queues and how a job sets its workspace live here; the handlers live in apps/worker.
export {
  createJobs,
  installJobs,
  JOBS_SCHEMA,
  type JobContext,
  type JobHandler,
  type Jobs,
  type JobsOptions,
} from './jobs/boss.ts';
export {
  emailOutbox,
  INTERRUPTED,
  queueEmail,
  SENDING_STALE_AFTER_SECONDS,
  type EmailOutbox,
  type NewEmail,
  type OutboxEmail,
  type OutboxSkip,
} from './jobs/email-outbox.ts';
// The `asset` job's steps (#402): an upload processed or rejected, and marked when it looks like an earlier one.
export {
  ASSET_FINISH_LOCK,
  assetProcessing,
  DUPLICATE_MAX_BITS,
  type AssetProcessing,
  type AssetSkip,
  type AssetToProcess,
  type ProcessedFile,
} from './jobs/asset-processing.ts';
// The `ai` job's tagging of a picture (#405): only empty fields filled, a people answer only ever a yes.
export {
  assetTagging,
  emptyOnly,
  type AssetTagging,
  type AssetToTag,
  type TagFields,
  type TagSkip,
} from './asset-tagging.ts';
export {
  checkPayload,
  JobPayloadError,
  queueNames,
  shortestRetryWindowSeconds,
  type Payload,
  type QueueName,
} from './jobs/queues.ts';
