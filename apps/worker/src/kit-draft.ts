// What the kit draft job makes of what it read (#407, §06 Every way to start a kit, Missing pieces, The brand editor;
// Zeus's decisions 2 and 4): brandProfile's draft, the logo and the sampled colours become suggestions, merged onto
// the brand's current kit with `mergeSuggestions`, so an item the agency typed is never overwritten and a rerun
// replaces suggestions rather than adding to them. No I/O here: ./kit-draft-job.ts runs the steps.
//
// - brandProfile's palette fills `identity.colors` primary, accent, background and ink; its fonts `identity.fonts`;
//   its voice and facts the kit's. A fact keeps its source and reference; its evidence is the agency's to see in the
//   draft step, not a kit field. brandProfile's `languages` has no kit field (the kit's main language is chosen per
//   network), so it isn't suggested.
// - The sampled swatches fill `identity.colors.extras`: the logo's first, then each screenshot's, a colour once, at
//   most the kit's 8, each from its file (source `file`, ref the asset id, found).
// - A ready logo becomes `identity.logo.light`, by its asset id. With none, the draft carries the temporary-wordmark
//   marker (never the kit: the kit refuses it as an asset) and asks for a logo.
// - With a font role missing, the draft carries the look's default English and Bangla pair (§08 Fonts): the chosen
//   look's, or Clean's when none is chosen or the font library has no pair for it yet.
// - What the agency still has to fill is listed by kit path: every field brandProfile left as needs-you, or all of
//   them when it didn't run, that the merged kit still lacks.
import type { BrandProfile } from '../../../packages/ai/src/tasks/brand-profile.ts';
import {
  BrandKitSchema,
  mergeSuggestions,
  type BrandKit,
} from '../../../packages/core/src/brand/index.ts';
import { FONT_MANIFEST } from '../../../packages/render/src/fonts/library.ts';

/** A kit with every part there and nothing in it (§06: a kit begins empty). */
export const EMPTY_KIT: BrandKit = {
  identity: {},
  voice: {},
  facts: {},
  look: {},
  rules: {},
  publishing: {},
  holidays: {},
};

/** The kit's limit on extra colours. */
export const MAX_EXTRAS = 8;

/** Every kit field brandProfile drafts, as a path, in the kit's order. */
export const PROFILE_PATHS = [
  'identity.colors.primary',
  'identity.colors.accent',
  'identity.colors.background',
  'identity.colors.ink',
  'identity.fonts.en.heading',
  'identity.fonts.en.body',
  'identity.fonts.bn.heading',
  'identity.fonts.bn.body',
  'voice.toneWords',
  'voice.audience',
  'voice.pillars',
  'voice.wordsToUse',
  'voice.wordsToAvoid',
  'voice.callsToAction',
  'voice.hashtags',
  'facts.sells',
  'facts.prices',
  'facts.openingHours',
  'facts.locations',
  'facts.contacts',
  'facts.founded',
  'facts.different',
] as const;

/** The path a draft asks for when there is no logo. */
export const LOGO_PATH = 'identity.logo';

/** The colours sampled from one picture, most common first, and the asset they came from. */
export interface Sampled {
  readonly ref: string;
  readonly colours: readonly string[];
}

/** A look's default English and Bangla fonts, as the draft carries them when the kit has none. */
export interface LookFonts {
  readonly look: string;
  readonly en: { readonly heading: string; readonly body: string };
  readonly bn: { readonly heading: string; readonly body: string };
}

export interface DraftParts {
  /** The brand's current kit; none before its first Save. */
  readonly current: BrandKit | null;
  /** brandProfile's draft; none when it failed or had nothing to read. */
  readonly profile: BrandProfile | null;
  /** The brand's newest ready logo, by asset id. */
  readonly logoId: string | null;
  /** The logo's colours first, then the screenshots'. */
  readonly sampled: readonly Sampled[];
  /** When the suggestions were made, an ISO time in UTC. */
  readonly at: string;
}

export interface Drafted {
  readonly kit: BrandKit;
  readonly needsYou: readonly string[];
  readonly temporaryWordmark: boolean;
  readonly lookFonts: LookFonts | null;
}

type Found<V> = {
  readonly value: V;
  readonly confidence: 'found' | 'guessed';
  readonly source: 'file' | 'website' | 'answer';
  readonly ref: string;
};
type Asked = {
  readonly value: null;
  readonly confidence: 'needs-you';
  readonly source: null;
  readonly ref: null;
};

/** A suggestion as one kit item, or nothing when it needs the agency. */
const one = <V>(suggestion: Found<V> | Asked, at: string) =>
  suggestion.confidence === 'needs-you'
    ? undefined
    : {
        value: suggestion.value,
        source: suggestion.source,
        ref: suggestion.ref,
        at,
        confidence: suggestion.confidence,
      };

/** A suggested list as the kit's list of items, each with the list's source; nothing when it needs the agency. */
const each = <V>(suggestion: Found<readonly V[]> | Asked, at: string) =>
  suggestion.confidence === 'needs-you'
    ? undefined
    : suggestion.value.map((value) => ({
        value,
        source: suggestion.source,
        ref: suggestion.ref,
        at,
        confidence: suggestion.confidence,
      }));

/** A fact as a kit item (its evidence stays in the draft step); nothing for none. */
const fact = <V>(found: Found<V> | null, at: string) =>
  found === null
    ? undefined
    : { value: found.value, source: found.source, ref: found.ref, at, confidence: 'found' };

/** Facts as a kit list; nothing for none, so an empty list never replaces one the kit has. */
const facts = <V>(found: readonly Found<V>[], at: string) =>
  found.length === 0 ? undefined : found.map((f) => fact(f, at));

/** brandProfile's draft as suggestions for the kit. */
function profileSuggestions(profile: BrandProfile, at: string) {
  const { voice, palette, fonts } = profile;
  return {
    identity: {
      colors: {
        primary: one(palette.primary, at),
        accent: one(palette.accent, at),
        background: one(palette.background, at),
        ink: one(palette.ink, at),
      },
      fonts: {
        en: { heading: one(fonts.en.heading, at), body: one(fonts.en.body, at) },
        bn: { heading: one(fonts.bn.heading, at), body: one(fonts.bn.body, at) },
      },
    },
    voice: {
      toneWords: each(voice.toneWords, at),
      audience: one(voice.audience, at),
      pillars: each(voice.pillars, at),
      wordsToUse: each(voice.wordsToUse, at),
      wordsToAvoid: each(voice.wordsToAvoid, at),
      callsToAction: each(voice.callsToAction, at),
      hashtags: each(voice.hashtags, at),
    },
    facts: {
      sells: facts(profile.facts.sells, at),
      prices: facts(profile.facts.prices, at),
      openingHours: fact(profile.facts.openingHours, at),
      locations: facts(profile.facts.locations, at),
      contacts: facts(profile.facts.contacts, at),
      founded: fact(profile.facts.founded, at),
      different: facts(profile.facts.different, at),
    },
  };
}

/** The sampled colours as the kit's extras: in order, a colour once, at most MAX_EXTRAS. */
export function extrasOf(sampled: readonly Sampled[], at: string) {
  const seen = new Set<string>();
  const extras: { value: string; source: 'file'; ref: string; at: string; confidence: 'found' }[] =
    [];
  for (const { ref, colours } of sampled) {
    for (const colour of colours) {
      const value = colour.toLowerCase();
      if (seen.has(value) || extras.length >= MAX_EXTRAS) continue;
      seen.add(value);
      extras.push({ value, source: 'file', ref, at, confidence: 'found' });
    }
  }
  return extras;
}

/** Drops the keys whose value is undefined, all the way down: a suggestion that says nothing leaves the kit as it is. */
function pruned(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const kept = Object.entries(value)
    .map(([key, inner]) => [key, pruned(inner)] as const)
    .filter(([, inner]) => inner !== undefined);
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

/** The suggestions are checked by the kit's own schema before they are merged: nothing malformed reaches the kit. */
const SuggestionsSchema = BrandKitSchema.partial();

/** Everything the run found, as suggestions for the kit. */
export function suggestionsOf(parts: Omit<DraftParts, 'current'>): Partial<BrandKit> {
  const { profile, logoId, sampled, at } = parts;
  const fromProfile = profile === null ? undefined : profileSuggestions(profile, at);
  const extras = extrasOf(sampled, at);
  const suggested = {
    ...fromProfile,
    identity: {
      ...fromProfile?.identity,
      logo:
        logoId === null
          ? undefined
          : { light: { value: logoId, source: 'file', ref: logoId, at, confidence: 'found' } },
      colors: {
        ...fromProfile?.identity.colors,
        extras: extras.length === 0 ? undefined : extras,
      },
    },
  };
  return SuggestionsSchema.parse(pruned(suggested) ?? {});
}

/** The value at a kit path, or undefined. */
function at(kit: BrandKit, path: string): unknown {
  let value: unknown = kit;
  for (const key of path.split('.')) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = (value as Readonly<Record<string, unknown>>)[key];
  }
  return value;
}

/** Whether the kit has something at the path: an item, or a list with at least one. */
const has = (kit: BrandKit, path: string) => {
  const value = at(kit, path);
  return Array.isArray(value) ? value.length > 0 : value !== undefined;
};

/** A brandProfile path as the kit's (`palette.ink` is `identity.colors.ink`); none for a field the kit doesn't have. */
function kitPathOf(path: string): string | null {
  if (path.startsWith('palette.')) return `identity.colors.${path.slice('palette.'.length)}`;
  if (path.startsWith('fonts.')) return `identity.${path}`;
  return (PROFILE_PATHS as readonly string[]).includes(path) ? path : null;
}

/** The look's default pair when the kit lacks a font role; none when it has all four. */
export function lookFontsOf(kit: BrandKit): LookFonts | null {
  const { fonts } = kit.identity;
  const complete =
    fonts?.en?.heading !== undefined &&
    fonts.en.body !== undefined &&
    fonts.bn?.heading !== undefined &&
    fonts.bn.body !== undefined;
  if (complete) return null;
  const chosen = kit.look.look?.value.name;
  const pair = chosen === undefined ? undefined : FONT_MANIFEST.looks[chosen];
  if (chosen !== undefined && pair !== undefined) return { look: chosen, ...pair };
  const clean = FONT_MANIFEST.looks.clean;
  if (clean === undefined) throw new Error('The render font manifest has no Clean pair');
  return { look: 'clean', ...clean };
}

/** The draft: the suggestions merged onto the current kit, what still needs the agency, and the missing pieces. */
export function draftKit(parts: DraftParts): Drafted {
  const kit = mergeSuggestions(parts.current ?? EMPTY_KIT, suggestionsOf(parts));
  const asked = new Set<string>(
    parts.profile === null
      ? PROFILE_PATHS
      : parts.profile.needsYou.map(kitPathOf).filter((path) => path !== null),
  );
  const temporaryWordmark =
    kit.identity.logo?.light === undefined && kit.identity.logo?.dark === undefined;
  return {
    kit,
    needsYou: [
      ...(temporaryWordmark ? [LOGO_PATH] : []),
      ...PROFILE_PATHS.filter((path) => asked.has(path) && !has(kit, path)),
    ],
    temporaryWordmark,
    lookFonts: lookFontsOf(kit),
  };
}
