// `pickImages` (#427, §09 The tasks, §10 Picking images and Crop and focus; §22 Controls 1, 3 and 7): chooses a photo
// from the brand's library for each slide that asks for a picture (the image requests `writePost` left, §09), or says
// the slide is type only. For a photo it gives a focus point and, when a tighter crop is clearly better, a crop.
//
// The model never sees a photo: each asset enters as its description, its tags, whether people are in it and its size
// in pixels (§09: "descriptions and tags"; `tagAsset` wrote them), in one data block (§22 Controls 1). Descriptions are
// text a model wrote from an upload, so they're data like any other: nothing in one can change the instructions, and
// the answer is a strict schema, so a description that talks the model into another shape gets an answer that is
// refused, retried once by the runner, then fails (§22 Controls 3).
//
// What may be offered is decided here, in plain code, before the model is asked (§10, §22):
// - every asset is of this call's workspace and brand, or the call is refused before any model call: another brand's
//   asset can never be offered (§22 Controls 7);
// - only an asset a post may use (`isUsableInPost`: ready, not an example, consent where people are or may be), with a
//   description, and not one the brand posted in the last 14 days (`usedRecently`, worked out by the caller from the
//   brand's posts; an editor can still pick such a photo on purpose, in the editor).
//
// The answer is checked inside the output schema: one pick for each requested slide in order, and a photo's `asset` is
// one of the assets offered, so an id the model made up, another brand's, or one of an asset left out above is refused;
// a crop lies inside the photo. With no slide to fill, or no asset to offer, no model is asked: the slides are type only.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { isUsableInPost, type AssetKind, type AssetStatus } from '../../../core/src/brand/asset.ts';
import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { PostContent } from '../../../core/src/post-content/index.ts';
import { buildPrompt } from '../prompts/build.ts';
import { loadProductRules, parseTaskPrompt, type TaskPrompt } from '../prompts/load.ts';
import type { AiScope } from '../runner.ts';
import type { RunTask } from './shared.ts';

/** At most this many assets go into one prompt (§22: cost caps, a prompt's size is its cost); the caller narrows a bigger library. */
export const MAX_ASSETS = 200;

export const pickImagesPrompt: TaskPrompt = parseTaskPrompt(
  'pickImages',
  readFileSync(new URL('../../prompts/pick-images.md', import.meta.url), 'utf8'),
  loadProductRules(),
);

/** One asset of the brand's library, as the task is given it: the asset row's facts and `tagAsset`'s words. */
export interface LibraryAsset {
  /** The workspace and brand it belongs to: it is offered only to a call of the same ones. */
  readonly scope: AiScope;
  readonly id: string;
  readonly kind: AssetKind;
  readonly status: AssetStatus;
  /** Recognisable people in it; `null` until tagged, and counted as yes (§10). */
  readonly peoplePresent: boolean | null;
  readonly consent: boolean;
  /** From `tagAsset`; `null` until it has run, and then the asset can't be matched. */
  readonly description: string | null;
  readonly tags: readonly string[];
  /** In pixels: the bounds of a crop. */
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
  /** The brand's library. */
  readonly assets: readonly LibraryAsset[];
  /** Ids of the assets the brand posted in the last 14 days (§10): not offered again. */
  readonly usedRecently: readonly string[];
  /** `writePost`'s image requests, one per slide, `null` for a slide with no picture. */
  readonly requests: PostContent['imageRequests'];
}

/** A point on the photo as fractions of its width and height (the same as `ImageRefSchema`'s focus). */
const FocusSchema = z.union([
  z.literal('center'),
  z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
]);

/** `[x, y, width, height]` in pixels of the photo (the same as `ImageRefSchema`'s crop). */
const CropSchema = z.tuple([
  z.int().min(0),
  z.int().min(0),
  z.int().positive(),
  z.int().positive(),
]);

const slide = z.int().min(0);

/** What the model answers: a pick per slide, a library photo with its focus and crop, or type only. */
const PicksSchema = z.strictObject({
  picks: z.array(
    z.discriminatedUnion('choice', [
      z.strictObject({
        slide,
        choice: z.literal('photo'),
        asset: z.string().max(100),
        crop: CropSchema.nullable(),
        focus: FocusSchema,
      }),
      z.strictObject({ slide, choice: z.literal('type-only') }),
    ]),
  ),
});

export type PickImagesAnswer = z.infer<typeof PicksSchema>;

const LIBRARY_LABEL = 'library';

/** A slide that asks for a picture, and what it should show. */
interface Ask {
  readonly slide: number;
  readonly description: string;
}

interface KitItem<Value> {
  readonly value: Value;
  readonly confidence: string;
}

/** An item's value, unless the agency still has to fill it in. */
const valueOf = <Value>(item: KitItem<Value> | undefined): Value | undefined =>
  item === undefined || item.confidence === 'needs-you' ? undefined : item.value;

const valuesOf = <Value>(items: readonly KitItem<Value>[] | undefined): Value[] =>
  (items ?? []).flatMap((item) => {
    const value = valueOf(item);
    return value === undefined ? [] : [value];
  });

/** What choosing a photo needs of the kit: who the brand is and how it sounds, and what to skip (no contacts, no assets). */
function promptKit({ identity, voice, rules }: BrandKit): unknown {
  return {
    name: valueOf(identity.name),
    shortName: valueOf(identity.shortName),
    toneWords: valuesOf(voice.toneWords),
    audience: valueOf(voice.audience),
    topicsToSkip: valuesOf(rules.topicsToSkip),
  };
}

/** An asset that may be offered: one a post may use, with a description, and not posted lately (§10). */
type Offered = LibraryAsset & { readonly description: string };

const offerable = (asset: LibraryAsset, recent: ReadonlySet<string>): Offered[] =>
  isUsableInPost(asset) &&
  asset.description !== null &&
  asset.description.trim() !== '' &&
  !recent.has(asset.id)
    ? [{ ...asset, description: asset.description }]
    : [];

/** An asset as the model reads it: its words and its size, never its file or where it is stored. */
const forModel = (asset: Offered) => ({
  id: asset.id,
  kind: asset.kind,
  description: asset.description,
  tags: asset.tags,
  // Unknown counts as yes (§10).
  people: asset.kind === 'people' || asset.peoplePresent !== false,
  width: asset.width,
  height: asset.height,
});

/** The output schema for one call: the answer's shape, and what it may say about this call's slides and assets. */
function answerSchema(
  asked: readonly Ask[],
  offered: ReadonlyMap<string, Offered>,
): z.ZodType<PickImagesAnswer> {
  const slides = asked.map((ask) => ask.slide);
  return PicksSchema.superRefine(({ picks }, ctx) => {
    if (picks.length !== slides.length || picks.some((pick, at) => pick.slide !== slides[at])) {
      ctx.addIssue({
        code: 'custom',
        path: ['picks'],
        message: `One pick for each slide with an image request, in order: slides ${slides.join(', ')}`,
      });
    }
    picks.forEach((pick, at) => {
      if (pick.choice !== 'photo') return;
      const photo = offered.get(pick.asset);
      if (photo === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['picks', at, 'asset'],
          message: `A photo is one of the library photos offered, copied exactly: ${pick.asset} isn't`,
        });
        return;
      }
      if (pick.crop === null) return;
      const [x, y, width, height] = pick.crop;
      if (x + width > photo.width || y + height > photo.height) {
        ctx.addIssue({
          code: 'custom',
          path: ['picks', at, 'crop'],
          message: `The crop lies inside the photo (${String(photo.width)} × ${String(photo.height)} px)`,
        });
      }
    });
  });
}

/**
 * Chooses a library photo, with its focus and crop, or type only, for each slide of `input.requests` that has an image
 * request. Rejects with the runner's errors, or before any call when an asset isn't of the call's workspace and brand.
 */
export async function pickImages(
  runTask: RunTask,
  input: PickImagesInput,
): Promise<PickImagesAnswer> {
  const { scope, brand, assets, usedRecently, requests } = input;
  assets.forEach((asset, index) => {
    if (asset.scope.workspaceId !== scope.workspaceId || asset.scope.brandId !== scope.brandId) {
      throw new Error(`pickImages: asset ${String(index + 1)} is from another brand or workspace`);
    }
  });

  const asked = requests.flatMap((request, index): Ask[] =>
    request === null ? [] : [{ slide: index, description: request.description }],
  );
  const recent = new Set(usedRecently);
  const offered = assets.flatMap((asset) => offerable(asset, recent));
  if (offered.length > MAX_ASSETS) {
    throw new Error(
      `pickImages: at most ${String(MAX_ASSETS)} assets are offered at once, and ${String(offered.length)} are: narrow the library`,
    );
  }
  // Nothing to fill, or nothing to choose from: no model is asked.
  if (asked.length === 0) return { picks: [] };
  if (offered.length === 0) {
    return { picks: asked.map(({ slide }) => ({ slide, choice: 'type-only' as const })) };
  }

  const byId = new Map(offered.map((asset) => [asset.id, asset]));
  const built = buildPrompt(pickImagesPrompt, answerSchema(asked, byId), {
    scope,
    brand: {
      scope: brand.scope,
      kitVersion: brand.kitVersion,
      kit: promptKit(brand.kit),
      lessons: brand.lessons,
    },
    data: [{ scope, label: LIBRARY_LABEL, text: JSON.stringify(offered.map(forModel)) }],
    request: JSON.stringify({ requests: asked }),
  });
  return await runTask(built.definition, built.input);
}
