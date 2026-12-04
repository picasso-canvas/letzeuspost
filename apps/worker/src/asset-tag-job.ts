// The asset's tagging job (#405, §09 `tagAsset`; §10 Picking images, Licences, consent and credits; §22 Controls 1 and
// 4): a processed picture gets a description, tags and its "people present" answer, which the agency can change. It
// runs on the `ai` queue with the asset's ids, which the `asset` job sends once it has processed a picture
// (./asset-job.ts), so a model call never holds one of the asset queue's two places. Steps:
//   1. load the asset: only a processed picture of this workspace and brand goes on (a PDF, a rejected file or one
//      still being processed has nothing to tag);
//   2. when the agency, or an earlier run, has filled every field already, stop: a rerun calls no model;
//   3. read its 1600 px copy (a WebP, re-encoded with its EXIF gone, §10) and run `tagAsset` on it, as untrusted image 1;
//   4. write the answer's fields that are still empty, in one conditional update: a description, tags or people answer
//      the agency gave, even while the model was answering, is never overwritten. Consent is never written: people
//      present leaves the consent tick to the agency, so the asset needs it before a post may use it (@lzp/core's
//      `isUsableInPost`).
// An answer refused twice (the runner retries once, §09) or usage the runner can't price leaves the asset untagged,
// and it isn't retried: another try would cost the same for the same result. A missing copy, a failing bucket or
// provider fails the run and pg-boss retries it; on the last try the asset is left untagged. An untagged asset counts as
// showing people (§10), so it waits for the consent tick: never usable by mistake.
//
// The log, and every error this job throws, name the asset by id and the outcome by code: never the description, the
// tags or anything the picture says (§13 Security summary).
import type { Scoped, WorkspaceCtx } from '@lzp/db';
import { assetKey, UploadLimitError, type Storage } from '@lzp/storage';
import { AiOutputError, AiUsageError, type createRunner } from '../../../packages/ai/src/runner.ts';
import {
  tagAsset,
  tagAssetInput,
  type TagAssetOutput,
} from '../../../packages/ai/src/tasks/tag-asset.ts';
import { codeOf, NotArrivedError } from './asset-job.ts';
import type { Log } from './log.ts';

/** The most read of a picture's copy for the model: a 1600 px WebP is far smaller; 5 MB is the API's limit per image. */
export const MAX_TAG_IMAGE_BYTES = 5 * 1024 * 1024;

/** What the tagging reads of an asset: its ids, and the fields it may fill. */
export interface AssetToTag {
  readonly id: string;
  readonly brandId: string;
  readonly description: string | null;
  /** Empty until the tagging or the agency gives some. */
  readonly tags: readonly string[];
  /** Null until the tagging or the agency says. */
  readonly peoplePresent: boolean | null;
}

/** Why the job leaves an asset alone: none in this workspace and brand, or no processed picture to tag. */
export type TagSkip = 'missing' | 'no-picture';

/** The fields the tagging writes, each only where the row's is still empty. */
export interface TagFields {
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly peoplePresent?: boolean;
}

/** The asset rows of the job's workspace, as the tagging reads and writes them. */
export interface AssetTagStore {
  /**
   * The asset, found by its id and its brand's together, if it is a processed picture (a sha256 and a perceptual hash,
   * and not rejected: a client's photo waiting for approval is one); otherwise why not.
   */
  load: (target: {
    brandId: string;
    assetId: string;
  }) => Promise<{ asset: AssetToTag } | { skip: TagSkip }>;
  /**
   * Writes each given field only where the row's is still empty (no description, no tags, no people answer), in one
   * conditional update, and nothing else: never consent, status or the file. False when it wrote none.
   */
  fill: (assetId: string, fields: TagFields) => Promise<boolean>;
}

/** The `ai` queue's payload for an asset (packages/db's queues: `tagAsset`, one asset of a brand's library). */
export interface AssetTagPayload {
  readonly workspaceId: string;
  readonly brandId: string;
  readonly assetId: string;
}

/** What one run is given: the job's id, its payload, its workspace's rows, and whether a failure now is final. */
export interface AssetTagRun {
  readonly jobId: string;
  readonly payload: AssetTagPayload;
  readonly db: Scoped;
  readonly lastAttempt: boolean;
}

export interface AssetTagJobDeps {
  /** The runner's `runTask` (@lzp/ai), on the provider config/models.ts names for `tagAsset`. */
  readonly runTask: ReturnType<typeof createRunner>['runTask'];
  /** The bucket the picture's copy is read from. */
  readonly storage: Pick<Storage, 'get'>;
  /** The asset rows of the job's workspace. */
  readonly store: (db: Scoped) => AssetTagStore;
  readonly log: Log;
}

/** A run that failed and is retried. Carries only a code: a bucket's or a provider's message may hold a key or text. */
export class AssetTagError extends Error {
  override name = 'AssetTagError';
  readonly code: string;
  constructor(code: string) {
    super(`asset tagging failed (${code})`);
    this.code = code;
  }
}

type Field = keyof TagFields;

/** The fields nobody has filled yet: an empty description ('') or a "no" counts as filled. */
function emptyFields(asset: AssetToTag): Field[] {
  const empty: Field[] = [];
  if (asset.description === null) empty.push('description');
  if (asset.tags.length === 0) empty.push('tags');
  if (asset.peoplePresent === null) empty.push('peoplePresent');
  return empty;
}

/** The answer's fields the asset still has empty: what the tagging may write. */
export function fieldsToFill(asset: AssetToTag, output: TagAssetOutput): TagFields {
  const empty = emptyFields(asset);
  return {
    ...(empty.includes('description') ? { description: output.description } : {}),
    ...(empty.includes('tags') ? { tags: output.tags } : {}),
    ...(empty.includes('peoplePresent') ? { peoplePresent: output.peoplePresent } : {}),
  };
}

export function assetTagJob(deps: AssetTagJobDeps): (run: AssetTagRun) => Promise<void> {
  return async ({ jobId, payload, db, lastAttempt }) => {
    const store = deps.store(db);
    const ctx: WorkspaceCtx = { workspaceId: payload.workspaceId };
    const said = (event: string, fields: Record<string, string | boolean> = {}) => {
      deps.log(event, { jobId, assetId: payload.assetId, ...fields });
    };

    try {
      const found = await store.load({ brandId: payload.brandId, assetId: payload.assetId });
      if ('skip' in found) {
        said('asset.tag-skipped', { reason: found.skip });
        return;
      }
      const { asset } = found;
      if (emptyFields(asset).length === 0) {
        said('asset.tag-skipped', { reason: 'tagged' });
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
        tagAssetInput(
          { workspaceId: payload.workspaceId, brandId: asset.brandId },
          { mediaType: 'image/webp', bytes },
        ),
      );
      if (await store.fill(asset.id, fieldsToFill(asset, output))) {
        said('asset.tagged', { peoplePresent: output.peoplePresent });
      } else {
        said('asset.tag-skipped', { reason: 'tagged' });
      }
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
