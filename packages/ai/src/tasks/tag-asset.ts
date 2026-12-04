// `tagAsset` (#405): not built yet; its tests come first.
import { z } from 'zod';
import type { AiImage, AiScope, TaskDefinition, TaskInput } from '../index.ts';

export const MAX_DESCRIPTION = 280;
export const MAX_TAGS = 12;
export const MAX_TAG = 40;

export const TagAssetOutputSchema = z.strictObject({
  description: z.string(),
  tags: z.array(z.string()),
  peoplePresent: z.boolean(),
  textPresent: z.boolean(),
});
export type TagAssetOutput = z.infer<typeof TagAssetOutputSchema>;

export function parsePrompt(file: string): { version: number; instructions: string } {
  return { version: 0, instructions: file };
}

export const tagAsset: TaskDefinition<TagAssetOutput> = {
  name: 'tagAsset',
  promptVersion: 0,
  instructions: '',
  output: TagAssetOutputSchema,
};

export const PICTURE_LABEL = '';

export function tagAssetInput(scope: AiScope, image: AiImage): TaskInput {
  return { scope, images: [{ label: PICTURE_LABEL, image }] };
}
