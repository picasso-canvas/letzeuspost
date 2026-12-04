// The asset's tagging job (#405): not built yet; its tests come first.
import type { Scoped } from '@lzp/db';
import type { Storage } from '@lzp/storage';
import type { createRunner } from '../../../packages/ai/src/runner.ts';
import type { TagAssetOutput } from '../../../packages/ai/src/tasks/tag-asset.ts';
import type { Log } from './log.ts';

export const MAX_TAG_IMAGE_BYTES = 5 * 1024 * 1024;

export interface AssetToTag {
  readonly id: string;
  readonly brandId: string;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly peoplePresent: boolean | null;
}

export type TagSkip = 'missing' | 'no-picture';

export interface TagFields {
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly peoplePresent?: boolean;
}

export interface AssetTagStore {
  load: (target: {
    brandId: string;
    assetId: string;
  }) => Promise<{ asset: AssetToTag } | { skip: TagSkip }>;
  fill: (assetId: string, fields: TagFields) => Promise<boolean>;
}

export interface AssetTagPayload {
  readonly workspaceId: string;
  readonly brandId: string;
  readonly assetId: string;
}

export interface AssetTagRun {
  readonly jobId: string;
  readonly payload: AssetTagPayload;
  readonly db: Scoped;
  readonly lastAttempt: boolean;
}

export interface AssetTagJobDeps {
  readonly runTask: ReturnType<typeof createRunner>['runTask'];
  readonly storage: Pick<Storage, 'get'>;
  readonly store: (db: Scoped) => AssetTagStore;
  readonly log: Log;
}

export class AssetTagError extends Error {
  override name = 'AssetTagError';
  readonly code: string;
  constructor(code: string) {
    super(`asset tagging failed (${code})`);
    this.code = code;
  }
}

export function fieldsToFill(_asset: AssetToTag, _output: TagAssetOutput): TagFields {
  return {};
}

export function assetTagJob(_deps: AssetTagJobDeps): (run: AssetTagRun) => Promise<void> {
  return () => Promise.resolve();
}
