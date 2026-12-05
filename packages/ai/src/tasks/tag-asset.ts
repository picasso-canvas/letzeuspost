// `tagAsset` (#405, §09 The tasks): describes one picture of a brand's library, so `pickImages` can match it to a
// slide (§10 Picking images) and an editor sees whether it shows people. It returns a description, tags, whether
// people are present (§10, §22: recognisable people need the consent tick before use) and whether text is present.
// No focus point: the default focus is the picture's centre (Zeus, 2026-11-25), so the output has none.
//
// The prompt is ../../prompts/tag-asset.md, its version in its front matter (§09 How prompts are built). The picture is
// untrusted data (§22 Controls 1): it reaches the model only as image 1 of the data blocks, under a fixed label (never
// the file's name), and whatever it says can't change the answer's shape: the output is a strict schema, so an answer
// that obeys writing in the picture (another shape, an extra field, a planted link or tag) is refused, retried once by
// the runner, then fails (§09, §22 Controls 3).
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AiImage } from '../provider.ts';
import type { AiScope, TaskDefinition, TaskInput } from '../runner.ts';

export const MAX_DESCRIPTION = 280;
export const MAX_TAGS = 12;
export const MAX_TAG = 40;

/** No control characters, so no line breaks: a description is one line. */
const ONE_LINE = /^\P{Cc}*$/u;
/** A link, an email address, or a phone number (7 digits or more, in any script, with spaces, dots or hyphens). */
const CONTACT = [/:\/\/|\bwww\./i, /[^\s@]+@[^\s@]+\.[^\s@]+/, /\p{Nd}(?:[\s.-]?\p{Nd}){6,}/u];
/** Lowercase or caseless letters (Bangla's among them), their marks and numbers; single spaces or hyphens between. */
const TAG = /^[\p{Ll}\p{Lo}\p{Lm}\p{M}\p{N}]+(?:[ -][\p{Ll}\p{Lo}\p{Lm}\p{M}\p{N}]+)*$/u;

export const TagAssetOutputSchema = z.strictObject({
  description: z
    .string()
    .trim()
    .min(1, 'The description is empty')
    .max(MAX_DESCRIPTION)
    .regex(ONE_LINE, 'The description must be one line')
    .refine(
      (text) => !CONTACT.some((pattern) => pattern.test(text)),
      'The description may not hold a link, an email address or a phone number',
    ),
  tags: z
    .array(
      z
        .string()
        .max(MAX_TAG)
        .regex(TAG, 'A tag is lowercase letters and numbers, with single spaces or hyphens'),
    )
    .min(1)
    .max(MAX_TAGS)
    .refine((tags) => new Set(tags).size === tags.length, 'A tag appears twice'),
  peoplePresent: z.boolean(),
  textPresent: z.boolean(),
});
export type TagAssetOutput = z.infer<typeof TagAssetOutputSchema>;

const FRONT_MATTER = /^---\ntask: tagAsset\nversion: ([1-9]\d*)\n---\n([\s\S]*)$/;

/** The prompt file's version and its instructions (the text after the front matter); throws on any other layout. */
export function parsePrompt(file: string): { version: number; instructions: string } {
  const match = FRONT_MATTER.exec(file);
  const instructions = match?.[2]?.trim() ?? '';
  if (match?.[1] === undefined || instructions === '') {
    throw new Error(
      'prompts/tag-asset.md needs front matter with "task: tagAsset" and a whole "version", then the instructions',
    );
  }
  return { version: Number(match[1]), instructions };
}

const prompt = parsePrompt(
  readFileSync(new URL('../../prompts/tag-asset.md', import.meta.url), 'utf8'),
);

export const tagAsset: TaskDefinition<TagAssetOutput> = {
  name: 'tagAsset',
  promptVersion: prompt.version,
  instructions: prompt.instructions,
  output: TagAssetOutputSchema,
};

/** The label the picture goes under: fixed, so nothing of the file (its name, its text) reaches it. */
export const PICTURE_LABEL = 'the picture to describe';

/** The task's input: the picture alone, as untrusted image 1, in its workspace and brand (§22 Controls 7). */
export function tagAssetInput(scope: AiScope, image: AiImage): TaskInput {
  return { scope, images: [{ label: PICTURE_LABEL, image }] };
}
