// The kit draft job (#407, §06 Every way to start a kit, Missing pieces; §09 extractSource and brandProfile; §13 Jobs;
// §22 Controls 1, 2 and 8): what the agency gave (its files and its answers to the 8 questions) becomes a draft kit
// and a palette, which the editor shows as suggestions. It runs on the `kit-draft` queue with the brand's ids only.
// Steps:
//   1. with no cost-cap check supplied, stop: the job fails closed and calls no model (Zeus's decision 3);
//   2. load the brand in the job's workspace (packages/db's `kitDrafts`): its current kit, its answers, its newest
//      ready logo, up to 10 ready post screenshots and up to 10 ready documents with text. A brand this workspace
//      doesn't have is left alone, with nothing read, checked or called;
//   3. read each picture's 1600 px copy (a WebP, its EXIF gone, §10) and sample its colours, deterministically
//      (@lzp/storage's `processImage`: the same file gives the same colours). A copy missing or too large to send is
//      left out, and the rest goes on;
//   4. read each document with `extractSource`, one call each, as untrusted data named by its asset id;
//   5. draft with `brandProfile` from those reads, the pictures (logo first) and the answers;
//   6. merge it all onto the current kit with `mergeSuggestions` (./kit-draft.ts), and save it as the brand's one
//      draft: a rerun replaces it, so it never holds an item twice, and what the agency typed is never overwritten.
// The cost cap is checked before every model call (§22 Controls 8). A step that can't run (the cap reached, an answer
// refused twice, usage the runner can't price, a document too long for one call) is named in the draft's `failed`,
// and its fields in `needs_you`: the rest of the kit still saves (Zeus's decision 2). Any other failure (the bucket,
// the database, the provider) fails the run and pg-boss retries it; on the last try the failing step is recorded as
// failed instead and the rest is saved.
//
// The log, and every error this job throws, name the brand by id and outcomes by code: never an answer, a fact, a
// colour or a store's message (§13 Security summary).
import {
  AiOutputError,
  AiUsageError,
  AnswersSchema,
  brandProfile,
  extractSource,
  MAX_DATA_CHARS,
  MAX_FACTS,
  MAX_SOURCE_CHARS,
  type AiScope,
  type Answers,
  type BrandProfile,
  type createRunner,
  type ExtractedSource,
  type UntrustedImage,
} from '@lzp/ai';
import type { JobHandler, Scoped } from '@lzp/db';
import {
  assetKey,
  ImageRefusedError,
  processImage,
  UploadLimitError,
  type Storage,
} from '@lzp/storage';
import { BrandKitSchema, type BrandKit } from '../../../packages/core/src/brand/index.ts';
import {
  kitDrafts,
  type DraftPicture,
  type KitDrafts,
} from '../../../packages/db/src/jobs/kit-draft.ts';
import { codeOf } from './asset-job.ts';
import type { CostCap } from './asset-tag-job.ts';
import { draftKit, type Sampled } from './kit-draft.ts';
import type { Log } from './log.ts';

/** The most read of a picture's copy for the model: a 1600 px WebP is far smaller; 5 MB is the API's limit per image. */
export const MAX_DRAFT_IMAGE_BYTES = 5 * 1024 * 1024;

/** The answers sent when the agency has given none: every question left out. */
const NO_ANSWERS: Answers = {
  sells: null,
  customers: null,
  location: null,
  languages: null,
  toneWords: null,
  neverWords: null,
  goals: null,
  colours: null,
};

/** The step a draft names in `failed` when brandProfile couldn't run. */
export const PROFILE_STEP = 'brandProfile';
/** The step a draft names in `failed` when a document couldn't be read. */
export const readStep = (assetId: string) => `extractSource:${assetId}`;

export interface KitDraftJobDeps {
  /** The runner's `runTask` (@lzp/ai), on the providers config/models.ts names for the two tasks. */
  readonly runTask: ReturnType<typeof createRunner>['runTask'];
  /** The bucket the pictures' copies are read from. */
  readonly storage: Pick<Storage, 'get'>;
  /** The cost-cap check, run before every model call. With none, the job calls no model and writes nothing. */
  readonly underCostCap?: CostCap;
  /** The brand's rows in the job's workspace; packages/db's `kitDrafts` by default. */
  readonly store?: (db: Scoped) => KitDrafts<BrandKit, Answers>;
  /** A picture's colours, most common first; @lzp/storage's `processImage` by default. */
  readonly sampleColours?: (bytes: Uint8Array) => Promise<readonly string[]>;
  readonly now?: () => Date;
  readonly log: Log;
}

/** A run that failed. Carries only a code: a bucket's or a provider's message may hold a key or text. */
export class KitDraftError extends Error {
  override name = 'KitDraftError';
  readonly code: string;
  constructor(code: string) {
    super(`kit draft failed (${code})`);
    this.code = code;
  }
}

const defaultStore = (db: Scoped) => kitDrafts(db, { kit: BrandKitSchema, answers: AnswersSchema });

const defaultSample = async (bytes: Uint8Array) => (await processImage(bytes)).dominantColors;

/** A picture the model reads, with the colours sampled from it. */
interface Read {
  readonly id: string;
  readonly image: UntrustedImage;
  readonly colours: readonly string[];
}

const day = (time: Date) => time.toISOString().slice(0, 10);

export function kitDraftJob(deps: KitDraftJobDeps): JobHandler<'kit-draft'> {
  const storeOf = deps.store ?? defaultStore;
  const sample = deps.sampleColours ?? defaultSample;
  const now = deps.now ?? (() => new Date());
  return async ({ jobId, payload, db, lastAttempt }) => {
    const { workspaceId, brandId } = payload;
    const said = (event: string, fields: Record<string, string | number | boolean> = {}) => {
      deps.log(event, { jobId, brandId, ...fields });
    };
    const { underCostCap } = deps;
    if (underCostCap === undefined) {
      said('kit-draft.skipped', { reason: 'no-cost-cap' });
      return;
    }
    const store = storeOf(db);
    const ctx = { workspaceId };

    try {
      const found = await store.load(brandId);
      if (found === null) {
        said('kit-draft.skipped', { reason: 'missing' });
        return;
      }
      const scope: AiScope = { workspaceId, brandId: found.brand.id };
      const started = now();

      /** A picture's copy, read and sampled; none when it is missing, too large to send, or not a picture. */
      const read = async (picture: DraftPicture): Promise<Read | null> => {
        let bytes: Uint8Array | null;
        try {
          bytes = await deps.storage.get(
            ctx,
            assetKey(ctx, { brandId: scope.brandId, assetId: picture.id, variant: '1600' }),
            { maxBytes: MAX_DRAFT_IMAGE_BYTES },
          );
        } catch (error) {
          if (!(error instanceof UploadLimitError)) throw error;
          said('kit-draft.picture-left-out', { assetId: picture.id, reason: 'too-large' });
          return null;
        }
        if (bytes === null) {
          said('kit-draft.picture-left-out', { assetId: picture.id, reason: 'missing' });
          return null;
        }
        let colours: readonly string[];
        try {
          colours = await sample(bytes);
        } catch (error) {
          if (!(error instanceof ImageRefusedError)) throw error;
          said('kit-draft.picture-left-out', { assetId: picture.id, reason: error.reason });
          return null;
        }
        return {
          id: picture.id,
          image: { label: picture.id, image: { mediaType: 'image/webp', bytes } },
          colours,
        };
      };
      const logo = found.logo === null ? null : await read(found.logo);
      const screenshots: Read[] = [];
      for (const shot of found.screenshots) {
        const picture = await read(shot);
        if (picture !== null) screenshots.push(picture);
      }

      const failed: string[] = [];
      let capReached = false;
      /** Runs one model step after the cap check; null, and the step named in `failed`, when it can't run. */
      const step = async <T>(name: string, work: () => Promise<T>): Promise<T | null> => {
        if (capReached || !(await underCostCap(scope))) {
          capReached = true;
          failed.push(name);
          said('kit-draft.step-failed', { step: name, reason: 'cost-cap' });
          return null;
        }
        try {
          return await work();
        } catch (error) {
          // Final: the answer was refused twice, or the call couldn't be priced. Another try costs the same.
          const final = error instanceof AiOutputError || error instanceof AiUsageError;
          if (!final && !lastAttempt) throw error;
          failed.push(name);
          said('kit-draft.step-failed', { step: name, reason: codeOf(error) });
          return null;
        }
      };

      // Each document read on its own, while what brandProfile reads stays within its limits.
      const reads: ExtractedSource[] = [];
      let facts = 0;
      let chars = 0;
      for (const document of found.documents) {
        if (document.text.length > MAX_SOURCE_CHARS) {
          failed.push(readStep(document.id));
          said('kit-draft.step-failed', { step: readStep(document.id), reason: 'too-long' });
          continue;
        }
        const extracted = await step(readStep(document.id), () =>
          extractSource(deps.runTask, {
            scope,
            source: {
              kind: 'file',
              ref: document.id,
              readOn: day(document.createdAt),
              text: document.text,
            },
          }),
        );
        if (extracted === null) continue;
        // An upper bound on the data block brandProfile builds from it.
        const size = JSON.stringify(extracted).length;
        if (facts + extracted.facts.length > MAX_FACTS || chars + size > MAX_DATA_CHARS / 2) {
          failed.push(readStep(document.id));
          said('kit-draft.step-failed', { step: readStep(document.id), reason: 'over-limit' });
          continue;
        }
        facts += extracted.facts.length;
        chars += size;
        reads.push(extracted);
      }

      const answers = found.answers ?? NO_ANSWERS;
      const anyAnswer = Object.values(answers).some(
        (given) => given !== null && given.trim() !== '',
      );
      const anythingToRead =
        anyAnswer || reads.length > 0 || logo !== null || screenshots.length > 0;
      let profile: BrandProfile | null = null;
      if (anythingToRead) {
        profile = await step(PROFILE_STEP, () =>
          brandProfile(deps.runTask, {
            scope,
            extracted: reads,
            screenshots: screenshots.map(({ image }) => image),
            logo: logo?.image ?? null,
            answers,
            answeredOn: found.answersOn ?? day(started),
          }),
        );
      }

      const sampled: Sampled[] = [logo, ...screenshots]
        .filter((picture) => picture !== null)
        .map(({ id, colours }) => ({ ref: id, colours }));
      const drafted = draftKit({
        current: found.kit,
        profile,
        logoId: found.logo?.id ?? null,
        sampled,
        at: started.toISOString(),
      });
      await store.save(scope.brandId, { ...drafted, failed });
      said('kit-draft.saved', {
        failed: failed.length,
        needsYou: drafted.needsYou.length,
        temporaryWordmark: drafted.temporaryWordmark,
      });
    } catch (error) {
      const code = codeOf(error);
      said(lastAttempt ? 'kit-draft.failed' : 'kit-draft.retry', { error: code });
      throw new KitDraftError(code);
    }
  };
}
