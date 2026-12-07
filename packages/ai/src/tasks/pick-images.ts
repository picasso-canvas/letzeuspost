// `pickImages` (#427, §09 The tasks, §10 Picking images): not built yet.
import { readFileSync } from 'node:fs';
import type { AssetKind, AssetStatus } from '../../../core/src/brand/asset.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import type { RunTask } from './shared.ts';

export const MAX_ASSETS = 200;

export const pickImagesPrompt: TaskPrompt = parseTaskPrompt(
  'pickImages',
  readFileSync(new URL('../../prompts/pick-images.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

export interface LibraryAsset {
  readonly scope: AiScope;
  readonly id: string;
  readonly kind: AssetKind;
  readonly status: AssetStatus;
  readonly peoplePresent: boolean | null;
  readonly consent: boolean;
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly width: number;
  readonly height: number;
}

export interface PickImagesInput {
  readonly scope: AiScope;
  readonly brand: {
    readonly scope: AiScope;
    readonly kitVersion: number;
    readonly kit: BrandKit;
    readonly lessons: readonly string[];
  };
  readonly assets: readonly LibraryAsset[];
  readonly usedRecently: readonly string[];
  readonly requests: PostContent['imageRequests'];
}

export function pickImages(_runTask: RunTask, _input: PickImagesInput): Promise<unknown> {
  return Promise.reject(new Error('pickImages is not built'));
}
