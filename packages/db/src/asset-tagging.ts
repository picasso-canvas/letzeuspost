// The tagging job's rows (#405). Its shape only, so its tests fail on what it does; the next commit builds it.
import type { Scoped } from './db.ts';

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
  readonly peoplePresent?: true;
}

export interface AssetTagging {
  load: (target: {
    brandId: string;
    assetId: string;
  }) => Promise<{ asset: AssetToTag } | { skip: TagSkip }>;
  fill: (assetId: string, fields: TagFields) => Promise<boolean>;
}

export function emptyOnly(
  _row: Pick<AssetToTag, 'description' | 'tags' | 'peoplePresent'>,
  _fields: TagFields,
): TagFields {
  return {};
}

export function assetTagging(db: Scoped): AssetTagging {
  return {
    load: () => db.transaction(() => Promise.resolve({ skip: 'missing' as const })),
    fill: () => db.transaction(() => Promise.resolve(false)),
  };
}
