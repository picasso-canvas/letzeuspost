import type { PostContent } from '../../../core/src/post-content/index.ts';
import type { Network } from '../../../core/src/text/index.ts';

/** A piece of text in the content, and where it is (`slides.0.title`, `captions.instagram.hashtags.1`). */
export interface TextEntry {
  path: string;
  text: string;
  /** The post's own record of its sources: links there are recorded, not checked against it. */
  recorded: boolean;
}

/** Keys that hold a fixed value or an asset key, not words someone reads. */
const NOT_WORDS = new Set(['layout', 'mark', 'asset', 'focus']);

function walk(value: unknown, path: string, out: TextEntry[]): void {
  if (typeof value === 'string') {
    out.push({ path, text: value, recorded: false });
  } else if (Array.isArray(value)) {
    value.forEach((entry: unknown, index) => {
      walk(entry, `${path}.${String(index)}`, out);
    });
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      if (!NOT_WORDS.has(key)) walk(entry, `${path}.${key}`, out);
    }
  }
}

/**
 * Every text a reader sees or a network gets: the slides, the caption for `network` (its text, title and hashtags)
 * and the sources. Captions for the other networks are checked when they are the network asked for.
 */
export function textsOf(content: PostContent, network: Network): TextEntry[] {
  const out: TextEntry[] = [];
  content.slides.forEach((slide, index) => {
    walk(slide, `slides.${String(index)}`, out);
  });
  const caption = content.captions[network];
  if (caption !== undefined) {
    const path = `captions.${network}`;
    out.push({ path: `${path}.text`, text: caption.text, recorded: false });
    if (caption.title !== undefined) {
      out.push({ path: `${path}.title`, text: caption.title, recorded: false });
    }
    caption.hashtags?.forEach((tag, index) => {
      out.push({ path: `${path}.hashtags.${String(index)}`, text: tag, recorded: false });
    });
  }
  content.sources.forEach((source, index) => {
    out.push({ path: `sources.${String(index)}`, text: source, recorded: true });
  });
  return out;
}
