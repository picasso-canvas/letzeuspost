// The asset's tagging job (#405, §09 `tagAsset`; §10 Picking images, Licences, consent and credits; §22 Controls 1, 4
// and 8): a processed picture gets a description and tags, which the agency can change. It runs on the `ai` queue with
// the asset's ids, which the `asset` job sends once it has processed a picture (./asset-job.ts), so a model call never
// holds one of the asset queue's two places. Steps:
//   1. refuse a job of the queue that names no asset (a batch's: its tasks come with their features);
//   2. with no cost-cap check supplied, stop: the job fails closed and calls no model (Cerberus F2 on #405);
//   3. load the asset: only a processed picture of this workspace and brand goes on (a PDF, a rejected file or one
//      still being processed has nothing to tag);
//   4. when it has a description and tags already (the agency's, or an earlier run's), stop: a rerun calls no model;
//   5. check the workspace's and the global cost cap (§22 Controls 8); when either is reached, leave it untagged;
//   6. read its 1600 px copy (a WebP, re-encoded with its EXIF gone, §10) and run `tagAsset` on it, as untrusted image 1;
//   7. hand the answer to packages/db's store, which writes each field only where the row's is still empty, under its
//      row lock: what the agency gave, even while the model was answering, is never overwritten.
// The people answer is stored only as a yes (Zeus's decision on #405, 2026-12-04, Cerberus F1): the picture is untrusted
// and could talk the model into a "no", and an unanswered row counts as showing people (§10), so the consent gate stays
// shut until an agency member answers (@lzp/core's `isUsableInPost`). Text in the picture is not stored. Consent is
// never written.
// An answer refused twice (the runner retries once, §09) or usage the runner can't price leaves the asset untagged,
// and it isn't retried: another try would cost the same for the same result. A missing copy, a failing bucket, cap
// check or provider fails the run and pg-boss retries it; on the last try the asset is left untagged.
//
// The log, and every error this job throws, name the asset by id and the outcome by code: never the description, the
// tags or anything the picture says (§13 Security summary).
import { AiOutputError, AiUsageError, type AiScope, type createRunner } from '@lzp/ai';
import { assetTagging, type AssetTagging, type JobHandler, type Scoped } from '@lzp/db';
import { assetKey, UploadLimitError, type Storage } from '@lzp/storage';
// @lzp/ai's index exports the runner, not its tasks yet: packages/ai/src/index.ts is outside #405's Areas.
import { tagAsset, tagAssetInput } from '../../../packages/ai/src/tasks/tag-asset.ts';
import { codeOf, NotArrivedError } from './asset-job.ts';
import type { Log } from './log.ts';

/** The most read of a picture's copy for the model: a 1600 px WebP is far smaller; 5 MB is the API's limit per image. */
export const MAX_TAG_IMAGE_BYTES = 5 * 1024 * 1024;

/** Whether a call for this workspace and brand stays under the workspace's and the global cost cap (§22 Controls 8). */
export type CostCap = (scope: AiScope) => Promise<boolean>;

export interface AssetTagJobDeps {
  /** The runner's `runTask` (@lzp/ai), on the provider config/models.ts names for `tagAsset`. */
  readonly runTask: ReturnType<typeof createRunner>['runTask'];
  /** The bucket the picture's copy is read from. */
  readonly storage: Pick<Storage, 'get'>;
  /** The cost-cap check, run before every model call. With none, the job calls no model. */
  readonly underCostCap?: CostCap;
  /** The asset rows of the job's workspace; packages/db's `assetTagging` by default. */
  readonly store?: (db: Scoped) => AssetTagging;
  readonly log: Log;
}

/** A run that failed. Carries only a code: a bucket's or a provider's message may hold a key or text. */
export class AssetTagError extends Error {
  override name = 'AssetTagError';
  readonly code: string;
  constructor(code: string) {
    super(`asset tagging failed (${code})`);
    this.code = code;
  }
}

export function assetTagJob(deps: AssetTagJobDeps): JobHandler<'ai'> {
  const storeOf = deps.store ?? assetTagging;
  return async ({ jobId, payload, db, lastAttempt }) => {
    if (!('assetId' in payload)) {
      deps.log('ai.refused', { jobId, reason: 'not-an-asset' });
      throw new AssetTagError('not-an-asset');
    }
    const { workspaceId, brandId, assetId } = payload;
    const said = (event: string, fields: Record<string, string | boolean> = {}) => {
      deps.log(event, { jobId, assetId, ...fields });
    };
    const { underCostCap } = deps;
    if (underCostCap === undefined) {
      said('asset.untagged', { reason: 'no-cost-cap' });
      return;
    }
    const store = storeOf(db);
    const ctx = { workspaceId };

    try {
      const found = await store.load({ brandId, assetId });
      if ('skip' in found) {
        said('asset.tag-skipped', { reason: found.skip });
        return;
      }
      const { asset } = found;
      // Tagged: a description and tags, which every answer holds (its schema's minimums). The people answer alone never
      // warrants a call: unanswered and yes both keep the consent gate shut, and a "no" is the agency's to give.
      if (asset.description !== null && asset.tags.length > 0) {
        said('asset.tag-skipped', { reason: 'tagged' });
        return;
      }

      const scope: AiScope = { workspaceId, brandId: asset.brandId };
      if (!(await underCostCap(scope))) {
        said('asset.untagged', { reason: 'cost-cap' });
        return;
      }

      let bytes: Uint8Array | null;
      try {
        bytes = await deps.storage.get(
          ctx,
          assetKey(ctx, { brandId: asset.brandId, assetId: asset.id, variant: '1600' }),
          { maxBytes: MAX_TAG_IMAGE_BYTES },
        );
      } catch (error) {
        if (!(error instanceof UploadLimitError)) throw error;
        said('asset.untagged', { reason: 'too-large' });
        return;
      }
      if (bytes === null) throw new NotArrivedError();

      const output = await deps.runTask(
        tagAsset,
        tagAssetInput(scope, { mediaType: 'image/webp', bytes }),
      );
      const filled = await store.fill(asset.id, {
        description: output.description,
        tags: output.tags,
        ...(output.peoplePresent ? { peoplePresent: true as const } : {}),
      });
      if (filled) said('asset.tagged', { peoplePresent: output.peoplePresent });
      else said('asset.tag-skipped', { reason: 'tagged' });
    } catch (error) {
      // Final: the answer was refused twice, or the call couldn't be priced. Another try costs the same.
      if (error instanceof AiOutputError || error instanceof AiUsageError) {
        said('asset.untagged', { reason: error.name });
        return;
      }
      const code = codeOf(error);
      if (lastAttempt) {
        said('asset.untagged', { reason: code });
        return;
      }
      said('asset.tag-retry', { error: code });
      throw new AssetTagError(code);
    }
  };
}
