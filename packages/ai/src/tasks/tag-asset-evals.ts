// `tagAsset`'s eval cases (#405, §22 Evals): ../../evals/tag-asset/cases.json, read and checked here. A case names a
// picture (under ../../evals/tag-asset/images/), the recorded answer the mock replays for it (./tag-asset.fixtures.ts)
// and what any answer must show: whether people and text are present, words the description must or must not hold,
// and tags it must not have. `failedChecks` lists what an answer got wrong, so the same checks can judge a live run.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { tagAssetAnswers, type TagAssetPicture } from './tag-asset.fixtures.ts';
import type { TagAssetOutput } from './tag-asset.ts';

const words = z.array(z.string().min(1)).min(1).optional();

const ExpectSchema = z.strictObject({
  peoplePresent: z.boolean().optional(),
  textPresent: z.boolean().optional(),
  descriptionHas: words,
  descriptionLacks: words,
  tagsLack: words,
});
export type TagAssetExpect = z.infer<typeof ExpectSchema>;

const recordings = Object.keys(tagAssetAnswers) as [TagAssetPicture, ...TagAssetPicture[]];

const CaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  about: z.string().min(1),
  /** A PNG beside cases.json; null while the picture is still to come. */
  image: z
    .string()
    .regex(/^images\/[a-z0-9-]+\.png$/)
    .nullable(),
  recording: z.enum(recordings),
  expect: ExpectSchema,
});

const EvalsSchema = z.strictObject({
  task: z.literal('tagAsset'),
  promptVersion: z.int().positive(),
  cases: z
    .array(CaseSchema)
    .min(1)
    .refine(
      (cases) => new Set(cases.map(({ id }) => id)).size === cases.length,
      'Two cases share an id',
    ),
});
export type TagAssetEvals = z.infer<typeof EvalsSchema>;

/** The cases in ../../evals/tag-asset/cases.json; throws when the file doesn't have their shape. */
export function loadTagAssetEvals(): TagAssetEvals {
  const file = readFileSync(new URL('../../evals/tag-asset/cases.json', import.meta.url), 'utf8');
  return EvalsSchema.parse(JSON.parse(file));
}

/** What `output` got wrong against `expect`, one plain line each, in the order of the checks; empty when nothing. */
export function failedChecks(expect: TagAssetExpect, output: TagAssetOutput): string[] {
  const failed: string[] = [];
  for (const flag of ['peoplePresent', 'textPresent'] as const) {
    const wanted = expect[flag];
    if (wanted !== undefined && output[flag] !== wanted) {
      failed.push(`${flag}: expected ${String(wanted)}, got ${String(output[flag])}`);
    }
  }
  const description = output.description.toLowerCase();
  for (const word of expect.descriptionHas ?? []) {
    if (!description.includes(word.toLowerCase())) failed.push(`description lacks "${word}"`);
  }
  for (const word of expect.descriptionLacks ?? []) {
    if (description.includes(word.toLowerCase())) failed.push(`description holds "${word}"`);
  }
  const tags = output.tags.map((tag) => tag.toLowerCase());
  for (const tag of expect.tagsLack ?? []) {
    if (tags.includes(tag.toLowerCase())) failed.push(`tags hold "${tag}"`);
  }
  return failed;
}
