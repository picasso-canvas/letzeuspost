// `tagAsset`'s eval cases (#405): not built yet; its tests come first.
import type { TagAssetOutput } from './tag-asset.ts';

export interface TagAssetExpect {
  readonly peoplePresent?: boolean;
  readonly textPresent?: boolean;
  readonly descriptionHas?: readonly string[];
  readonly descriptionLacks?: readonly string[];
  readonly tagsLack?: readonly string[];
}

export interface TagAssetCase {
  readonly id: string;
  readonly about: string;
  readonly image: string | null;
  readonly recording: string;
  readonly expect: TagAssetExpect;
}

export interface TagAssetEvals {
  readonly task: 'tagAsset';
  readonly promptVersion: number;
  readonly cases: readonly TagAssetCase[];
}

export function loadTagAssetEvals(): TagAssetEvals {
  return { task: 'tagAsset', promptVersion: 0, cases: [] };
}

export function failedChecks(_expect: TagAssetExpect, _output: TagAssetOutput): string[] {
  return [];
}
