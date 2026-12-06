// Links in a caption or slide (§22 control 3): only the brand's own domain and the post's recorded sources may be
// linked. A link is `http(s)://` and everything to the next space, or a bare domain: dot-separated labels (any
// script) ending in an all-lowercase or all-uppercase ASCII top-level domain of 2+ letters, so `v1.2`, `3.5`, `U.S.A`
// and a sentence that runs into the next without a space (`Done.Next`) are not links. A domain written wholly in
// non-ASCII letters (বাংলা.বাংলা) is not found. It errs toward finding too much: a false find costs a retry, a missed
// link reaches the client.
//
// Linear in the text: a link starts only where no word, `@`, `.`, `/` or `-` comes before it, and a label cannot
// contain a dot, so nothing is tried twice.

const WORD_CHAR = String.raw`\p{L}\p{M}\p{N}`;
const LABEL = `[${WORD_CHAR}-]{1,63}`;
const TLD = '(?:[a-z]{2,24}|[A-Z]{2,24})';
const LINK = new RegExp(
  `(?<![${WORD_CHAR}@./-])(?:[Hh][Tt][Tt][Pp][Ss]?://\\S+|(?:${LABEL}\\.)+${TLD}(?![${WORD_CHAR}@-])(?:[/?#]\\S*)?)`,
  'gu',
);

/** What ends a sentence or a bracket, not a link: the Bangla danda (।) included. */
const TRAILING = /[.,;:!?'")\]}>।]+$/u;

/** The links in `text`, each without the punctuation that follows it. */
export function findLinks(text: string): string[] {
  return Array.from(text.matchAll(LINK), ([link]) => link.replace(TRAILING, ''));
}

/** Where a link goes: the host (lowercase, without `www.` or a final dot) and its page. `null` if it isn't a URL. */
export function parseLink(link: string): { host: string; page: string } | null {
  try {
    const url = new URL(/^https?:\/\//iu.test(link) ? link : `https://${link}`);
    const host = url.hostname.replace(/^www\./u, '').replace(/\.$/u, '');
    if (host === '') return null;
    const path = url.pathname.replace(/\/+$/u, '');
    return { host, page: `${host}${path}${url.search}` };
  } catch {
    return null;
  }
}

/** True when `host` is `domain` or one of its subdomains. */
export const isOnDomain = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);
