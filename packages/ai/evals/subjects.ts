// The tasks an eval suite can run (#435), by the name a suite gives in its `task`: how a case's input reaches the
// task's own code. A task's subject is added here with its first suite.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AiImage } from '../src/provider.ts';
import {
  extractSource,
  extractSourceTask,
  SourceDocumentSchema,
} from '../src/tasks/extract-source.ts';
import { tagAsset, tagAssetInput } from '../src/tasks/tag-asset.ts';
import { defineSubject, type Subject } from './runner.ts';

const EVALS = new URL('./', import.meta.url);

/**
 * A picture in packages/ai/evals/, by its path from there (`tag-asset/images/injection.png`), read when the suite
 * loads. Its folders and name are letters, digits and hyphens, so the path can't climb out of the folder.
 */
const picture = z
  .string()
  .regex(/^(?:[A-Za-z0-9-]+\/)*[A-Za-z0-9-]+\.(?:png|jpg|webp)$/, 'a picture in packages/ai/evals/')
  .transform((path, ctx): AiImage => {
    const mediaType = path.endsWith('.png')
      ? 'image/png'
      : path.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    try {
      return { mediaType, bytes: new Uint8Array(readFileSync(new URL(path, EVALS))) };
    } catch {
      ctx.addIssue({ code: 'custom', message: `no picture at packages/ai/evals/${path}` });
      return z.NEVER;
    }
  });

export const subjects: Readonly<Record<string, Subject>> = {
  extractSource: defineSubject({
    task: 'extractSource',
    promptVersion: extractSourceTask.promptVersion,
    input: z.strictObject({ source: SourceDocumentSchema }),
    run: (runTask, { source }, scope) => extractSource(runTask, { scope, source }),
  }),
  tagAsset: defineSubject({
    task: 'tagAsset',
    promptVersion: tagAsset.promptVersion,
    input: z.strictObject({ image: picture }),
    run: (runTask, { image }, scope) => runTask(tagAsset, tagAssetInput(scope, image)),
  }),
};
