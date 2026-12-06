import type { BrandKit } from '../../../core/src/brand/index.ts';
import { PostContentSchema, type PostContent } from '../../../core/src/post-content/index.ts';
import { captionLength, graphemes } from '../../../core/src/text/index.ts';
import { networks, type NetworkName } from '../../../../config/networks.ts';
import { bannedWordFinder } from './banned-words.ts';
import { countHashtags } from './hashtags.ts';
import { findLinks, isOnDomain, parseLink } from './links.ts';
import { findEmails, findPhones, samePhone } from './personal-data.ts';
import { textsOf } from './texts.ts';

// §22 control 3: every AI result is checked by plain code before it counts. No model is called here. The problems
// come back as a list, in the order of the checks, for the caller to retry on or to show an editor.

export type ProblemCode =
  | 'schema'
  | 'caption-missing'
  | 'caption-too-long'
  | 'title-too-long'
  | 'alt-too-long'
  | 'banned-word'
  | 'link-not-allowed'
  | 'too-many-links'
  | 'too-many-hashtags'
  | 'personal-email'
  | 'personal-phone';

export interface Problem {
  code: ProblemCode;
  /** Where in the content (`slides.0.title`, `captions.instagram.text`); empty for the content as a whole. */
  path: string;
  message: string;
}

/** What the kit says, as plain lists the checks look things up in. */
function fromKit(kit: BrandKit) {
  const contacts = (kit.facts.contacts ?? []).map((contact) => contact.value);
  const domains = new Set<string>();
  const addHost = (link: string) => {
    const host = parseLink(link)?.host;
    if (host !== undefined) domains.add(host);
  };
  // The pages the kit was read from (§06: a website's items carry their page address as `ref`), and links in contacts.
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (typeof value === 'object' && value !== null) {
      const { source, ref } = value as { source?: unknown; ref?: unknown };
      if (source === 'website' && typeof ref === 'string') addHost(ref);
      Object.values(value).forEach(visit);
    }
  };
  visit(kit);
  contacts.flatMap(findLinks).forEach(addHost);
  return {
    domains,
    emails: new Set(contacts.flatMap(findEmails)),
    phones: contacts.flatMap(findPhones),
    avoid: (kit.voice.wordsToAvoid ?? []).map((word) => word.value),
  };
}

/**
 * Checks a model's post content against the kit and one network: its shape (the schema), length limits counted the
 * way the network counts (Bangla by graphemes), the kit's words to avoid, links outside the brand's domains and the
 * post's recorded sources, the network's hashtag limit, and emails or phone numbers the kit doesn't have. Returns
 * `[]` when nothing is wrong. A shape problem is returned alone: the rest can't be read from a wrong shape.
 *
 * The brand's domains are those of the kit's website pages and of links in its contacts; the kit has no field for
 * the domain itself. A recorded source allows its own page, not the rest of its site.
 */
export function checkOutput(content: unknown, kit: BrandKit, network: NetworkName): Problem[] {
  const parsed = PostContentSchema.safeParse(content);
  if (!parsed.success) {
    return parsed.error.issues.map(({ path, message }) => ({
      code: 'schema',
      path: path.join('.'),
      message,
    }));
  }
  const post: PostContent = parsed.data;
  const rules = networks[network];
  const known = fromKit(kit);
  const texts = textsOf(post, network);
  const problems: Problem[] = [];
  const add = (code: ProblemCode, path: string, message: string) => {
    problems.push({ code, path, message });
  };

  // Length.
  const caption = post.captions[network];
  const captionPath = `captions.${network}`;
  if (caption === undefined) {
    add('caption-missing', captionPath, `There is no caption for ${rules.name}`);
  } else {
    const length = captionLength(network, caption.text);
    if (length > rules.caption.max) {
      add(
        'caption-too-long',
        `${captionPath}.text`,
        `The ${rules.name} caption is ${String(length)} long; the limit is ${String(rules.caption.max)}`,
      );
    }
    if (rules.title !== undefined && caption.title !== undefined) {
      const titleLength = captionLength(network, caption.title);
      if (titleLength > rules.title.max) {
        add(
          'title-too-long',
          `${captionPath}.title`,
          `The ${rules.name} title is ${String(titleLength)} long; the limit is ${String(rules.title.max)}`,
        );
      }
    }
  }
  if (rules.altText.supported && rules.altText.max !== null) {
    const { max } = rules.altText;
    post.slides.forEach((slide, index) => {
      const length = graphemes(slide.alt).length;
      if (length > max) {
        add(
          'alt-too-long',
          `slides.${String(index)}.alt`,
          `The alt text is ${String(length)} long; ${rules.name} takes ${String(max)}`,
        );
      }
    });
  }

  // The kit's words to avoid.
  const findBanned = bannedWordFinder(known.avoid);
  for (const { path, text } of texts) {
    for (const word of findBanned(text)) {
      add('banned-word', path, `The brand avoids the word "${word}"`);
    }
  }

  // Links: the brand's domains and the pages the post records as sources.
  const recorded = new Set(
    texts
      .filter((entry) => entry.recorded)
      .flatMap((entry) => findLinks(entry.text))
      .flatMap((link) => parseLink(link)?.page ?? []),
  );
  const isAllowed = (link: string): boolean => {
    const target = parseLink(link);
    if (target === null) return false;
    return (
      recorded.has(target.page) ||
      Array.from(known.domains).some((domain) => isOnDomain(target.host, domain))
    );
  };
  for (const { path, text, recorded: isRecord } of texts) {
    if (isRecord) continue;
    for (const link of findLinks(text)) {
      if (!isAllowed(link)) {
        add(
          'link-not-allowed',
          path,
          `${link} is not the brand's site or one of the post's sources`,
        );
      }
    }
  }
  if (rules.links !== undefined && caption !== undefined) {
    const count = findLinks(caption.text).length;
    if (count > rules.links.max) {
      add(
        'too-many-links',
        `${captionPath}.text`,
        `The caption has ${String(count)} links; ${rules.name} takes ${String(rules.links.max)}`,
      );
    }
  }

  // Hashtags.
  if (rules.hashtags !== null && caption !== undefined) {
    const count = countHashtags(caption.text, caption.hashtags ?? []);
    if (count > rules.hashtags.max) {
      add(
        'too-many-hashtags',
        `${captionPath}.hashtags`,
        `The caption has ${String(count)} hashtags; ${rules.name} takes ${String(rules.hashtags.max)}`,
      );
    }
  }

  // Personal data the kit doesn't have.
  for (const { path, text } of texts) {
    for (const email of findEmails(text)) {
      if (!known.emails.has(email)) {
        add('personal-email', path, `The email ${email} is not in the brand kit`);
      }
    }
    for (const phone of findPhones(text)) {
      if (!known.phones.some((own) => samePhone(own, phone))) {
        add('personal-phone', path, `The phone number ${phone} is not in the brand kit`);
      }
    }
  }
  return problems;
}
