// What the kit tasks share: how they call the model, and the small schemas their answers are built from.
import { z } from 'zod';
import type { createRunner } from '../runner.ts';

/** How a task module calls the model: the runner's `runTask` (#404). */
export type RunTask = ReturnType<typeof createRunner>['runTask'];

/** Text a model or a person wrote: not blank, and bounded. */
export const nonBlank = (max: number) => z.string().max(max).regex(/\S/, 'not blank');
export const line = nonBlank(500);
export const word = nonBlank(60);
/** A file name or a page address. */
export const ref = nonBlank(2000);
/** A hashtag as written, in any script (`#গল্প_ক্যাফে`): `#` and no spaces. */
export const hashtag = z.string().regex(/^#[^\s#]{1,100}$/u, 'a hashtag like #golpo');
export const language = z.enum(['en', 'bn']);

/** Where a fact was read: an uploaded file or a website page (a J3 link is a page too). */
export const sourceKind = z.enum(['file', 'website']);
/** How a data block names a source's kind, before its file name or address. */
export const SOURCE_LABELS = { file: 'file', website: 'website page' } as const;
/** The runner's limit on a data block's label. */
export const MAX_LABEL = 200;
