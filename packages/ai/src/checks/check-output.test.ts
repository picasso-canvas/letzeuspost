import { describe, expect, it } from 'vitest';
import { BrandKitSchema, type BrandKit } from '../../../core/src/brand/index.ts';
import { slides } from '../../../core/src/post/test-fixtures.ts';
import { checkOutput, type Problem } from './check-output.ts';

const item = (value: unknown, source = 'typed', ref: string | null = null) => ({
  value,
  source,
  ref,
  at: '2026-11-01T00:00:00.000Z',
  confidence: 'found',
});
const items = (...values: string[]) => values.map((value) => item(value));

/** A kit with only the parts a test sets: its site, contacts, banned words. */
const kitWith = (parts: { site?: string; contacts?: string[]; avoid?: string[] }): BrandKit =>
  BrandKitSchema.parse({
    identity: parts.site === undefined ? {} : { name: item('Golpo', 'website', parts.site) },
    voice: { wordsToAvoid: items(...(parts.avoid ?? [])) },
    facts: { contacts: items(...(parts.contacts ?? [])) },
    look: {},
    rules: {},
    publishing: {},
    holidays: {},
  });

const kit = kitWith({ site: 'https://golpo.example/about' });

/** Text-only content (no slides), so a test sets only what it checks. */
const post = (fields: Record<string, unknown> = {}) => ({
  slides: [],
  captions: { instagram: { text: 'Pitha week is back' } },
  sources: [],
  imageRequests: [],
  ...fields,
});
const caption = (text: string, extra: Record<string, unknown> = {}) =>
  post({ captions: { instagram: { text, ...extra } } });

const codes = (problems: Problem[]) => problems.map((problem) => problem.code);
const run = (content: unknown, network: Parameters<typeof checkOutput>[2] = 'instagram', k = kit) =>
  checkOutput(content, k, network);

describe('a good post', () => {
  it('has no problems, in English and in Bangla', () => {
    expect(run(post())).toEqual([]);
    expect(run(caption('ফিরে এল পিঠা সপ্তাহ। #গল্পক্যাফে'))).toEqual([]);
  });

  it('has no problems with slides and image requests', () => {
    expect(
      run(post({ slides: [slides.cover], imageRequests: [{ description: 'Pitha on a plate' }] })),
    ).toEqual([]);
  });
});

describe('shape', () => {
  it('reports each schema failure with its path, and checks nothing else', () => {
    const problems = run({ ...post(), imageRequests: [null], sources: [' '] });
    expect(problems.map(({ code, path }) => [code, path])).toEqual([
      ['schema', 'sources.0'],
      ['schema', 'imageRequests'],
    ]);
  });

  it.each([null, 'text', 42, []])('refuses %j as content', (value) => {
    expect(codes(run(value))).toEqual(['schema']);
  });
});

describe('a caption for the network', () => {
  it('is required', () => {
    expect(run(post(), 'threads')).toEqual([
      expect.objectContaining({ code: 'caption-missing', path: 'captions.threads' }),
    ]);
  });
});

describe('caption length', () => {
  it('allows Instagram 2,200 characters and refuses 2,201', () => {
    expect(run(caption('a'.repeat(2200)))).toEqual([]);
    expect(run(caption('a'.repeat(2201)))).toEqual([
      expect.objectContaining({ code: 'caption-too-long', path: 'captions.instagram.text' }),
    ]);
  });

  it('counts Bangla conjuncts as one character on Instagram: ক্ষ is 3 code points, 1 grapheme', () => {
    expect(run(caption('ক্ষ'.repeat(2200)))).toEqual([]);
    expect(codes(run(caption('ক্ষ'.repeat(2201))))).toEqual(['caption-too-long']);
  });

  it('counts a Bangla vowel sign with its letter (বাংলাদেশ is 4)', () => {
    expect(run(caption('বাংলাদেশ'.repeat(550)))).toEqual([]);
    expect(codes(run(caption('বাংলাদেশ'.repeat(551))))).toEqual(['caption-too-long']);
  });

  it('counts Bangla digits like any character', () => {
    expect(run(caption('ক১'.repeat(1100)))).toEqual([]);
    expect(codes(run(caption('ক১'.repeat(1100) + '১')))).toEqual(['caption-too-long']);
  });

  it('counts a link as 23 on X, however long, and allows 280', () => {
    const link = 'https://golpo.example/a/very/long/path/that/goes/on';
    const onX = (text: string) => post({ captions: { x: { text } } });
    expect(run(onX('a'.repeat(256) + ` ${link}`), 'x')).toEqual([]); // 256 + space + 23 = 280
    expect(
      codes(run(post({ captions: { x: { text: `${'a'.repeat(257)} ${link}` } } }), 'x')),
    ).toEqual(['caption-too-long']);
  });

  it('counts emoji as 2 on X', () => {
    expect(run(post({ captions: { x: { text: '😀'.repeat(140) } } }), 'x')).toEqual([]);
    expect(codes(run(post({ captions: { x: { text: '😀'.repeat(141) } } }), 'x'))).toEqual([
      'caption-too-long',
    ]);
  });

  it('counts Threads emoji by their bytes: 😀 is 4', () => {
    expect(run(post({ captions: { threads: { text: '😀'.repeat(125) } } }), 'threads')).toEqual([]);
    expect(
      codes(run(post({ captions: { threads: { text: '😀'.repeat(126) } } }), 'threads')),
    ).toEqual(['caption-too-long']);
  });

  it('counts TikTok in UTF-16 units: 😀 is 2', () => {
    expect(run(post({ captions: { tiktok: { text: '😀'.repeat(2000) } } }), 'tiktok')).toEqual([]);
    expect(
      codes(run(post({ captions: { tiktok: { text: '😀'.repeat(2001) } } }), 'tiktok')),
    ).toEqual(['caption-too-long']);
  });

  it('checks a title where the network has a title field', () => {
    const tiktok = (title: string) => post({ captions: { tiktok: { text: 'ok', title } } });
    expect(run(tiktok('a'.repeat(90)), 'tiktok')).toEqual([]);
    expect(run(tiktok('a'.repeat(91)), 'tiktok')).toEqual([
      expect.objectContaining({ code: 'title-too-long', path: 'captions.tiktok.title' }),
    ]);
    const pinterest = (title: string) => post({ captions: { pinterest: { text: 'ok', title } } });
    expect(run(pinterest('ক্ষ'.repeat(100)), 'pinterest')).toEqual([]);
    expect(codes(run(pinterest('ক্ষ'.repeat(101)), 'pinterest'))).toEqual(['title-too-long']);
  });

  it('checks the network asked for, not the others', () => {
    const content = post({
      captions: { instagram: { text: 'ok' }, x: { text: 'a'.repeat(300) } },
    });
    expect(run(content, 'instagram')).toEqual([]);
    expect(codes(run(content, 'x'))).toEqual(['caption-too-long']);
  });
});

describe('alt text length', () => {
  const withAlt = (alt: string) =>
    post({ slides: [{ ...slides.cover, alt }], imageRequests: [null] });

  it('allows 1,000 on Instagram and refuses 1,001, counting Bangla by graphemes', () => {
    expect(run(withAlt('a'.repeat(1000)))).toEqual([]);
    expect(run(withAlt('a'.repeat(1001)))).toEqual([
      expect.objectContaining({ code: 'alt-too-long', path: 'slides.0.alt' }),
    ]);
    expect(run(withAlt('ক্ষ'.repeat(1000)))).toEqual([]);
    expect(codes(run(withAlt('ক্ষ'.repeat(1001))))).toEqual(['alt-too-long']);
  });

  it('has no limit on Facebook, and TikTok does not export alt text', () => {
    const long = withAlt('a'.repeat(5000));
    const both = { ...long, captions: { facebook: { text: 'ok' }, tiktok: { text: 'ok' } } };
    expect(run(both, 'facebook')).toEqual([]);
    expect(run(both, 'tiktok')).toEqual([]);
  });
});

describe("the kit's banned words", () => {
  const avoid = kitWith({ avoid: ['cheap', 'পিঠা', 'best price', '50% off', 'C++'] });
  const banned = (content: unknown) =>
    run(content, 'instagram', avoid).filter((problem) => problem.code === 'banned-word');

  it('finds a word in any case, with its path', () => {
    expect(banned(caption('Our CHEAP pitha'))).toEqual([
      expect.objectContaining({ path: 'captions.instagram.text' }),
    ]);
  });

  it('matches whole words only: cheaper and cheapest are different words', () => {
    expect(banned(caption('A cheaper way, the cheapest, scheap'))).toEqual([]);
  });

  it('finds a Bangla word, and not inside a longer Bangla word (পিঠা in পিঠাপুলি)', () => {
    expect(banned(caption('শীতের পিঠা এল।'))).toHaveLength(1);
    expect(banned(caption('পিঠাপুলি উৎসব'))).toEqual([]);
    expect(banned(caption('ভাপা-পিঠা'))).toHaveLength(1);
  });

  it('matches a phrase across any spacing', () => {
    expect(banned(caption('The  best\nprice in town'))).toHaveLength(1);
  });

  it('takes the word literally, not as a pattern', () => {
    expect(banned(caption('We love C++ and 50% off!'))).toHaveLength(2);
    expect(banned(caption('We love CCC and 50 off'))).toEqual([]);
  });

  it('treats composed and decomposed Bangla (ড় as one code point or two) as the same word', () => {
    const asTwo = String.fromCodePoint(0x09a1, 0x09bc);
    const asOne = String.fromCodePoint(0x09dc);
    for (const [word, used] of [
      [asTwo, asOne],
      [asOne, asTwo],
    ] as const) {
      const found = run(caption(`বাড়ি ব${used}ি`), 'instagram', kitWith({ avoid: [`ব${word}ি`] }));
      expect(found.filter((problem) => problem.code === 'banned-word')).toHaveLength(1);
    }
  });

  it('looks in slides, alt text, hashtags, titles and sources', () => {
    const problems = banned(
      post({
        slides: [{ ...slides.list, items: ['cheap one', 'fine', 'fine'], alt: 'পিঠা' }],
        imageRequests: [null],
        captions: { instagram: { text: 'ok', title: 'Cheap', hashtags: ['#cheap'] } },
        sources: ['cheap source'],
      }),
    );
    expect(problems.map((problem) => problem.path).sort()).toEqual([
      'captions.instagram.hashtags.0',
      'captions.instagram.title',
      'slides.0.alt',
      'slides.0.items.0',
      'sources.0',
    ]);
  });

  it('does nothing when the kit avoids no words', () => {
    expect(run(caption('cheap cheap cheap'))).toEqual([]);
  });
});

describe('links', () => {
  const links = (
    content: unknown,
    network: Parameters<typeof checkOutput>[2] = 'instagram',
    k = kit,
  ) => run(content, network, k).filter((problem) => problem.code === 'link-not-allowed');

  it("allows the brand's domain, its www and its subdomains, with or without https://", () => {
    expect(links(caption('See https://golpo.example/menu'))).toEqual([]);
    expect(links(caption('See golpo.example'))).toEqual([]);
    expect(links(caption('See www.golpo.example/menu?x=1#top'))).toEqual([]);
    expect(links(caption('Order at shop.golpo.example today'))).toEqual([]);
  });

  it('refuses another domain, and a look-alike', () => {
    expect(links(caption('See https://evil.example/menu'))).toEqual([
      expect.objectContaining({ path: 'captions.instagram.text' }),
    ]);
    expect(links(caption('See evil.com'))).toHaveLength(1);
    expect(links(caption('See golpo.example.evil.com'))).toHaveLength(1);
    expect(links(caption('See notgolpo.example'))).toHaveLength(1);
    expect(links(caption('See https://golpo.example@evil.com/'))).toHaveLength(1);
  });

  it('refuses every link when the kit has no site', () => {
    expect(links(caption('See golpo.example'), 'instagram', kitWith({}))).toHaveLength(1);
  });

  it('takes the brand domain from a link in the contacts too', () => {
    const withContact = kitWith({ contacts: ['Order: https://orders.golpo.example'] });
    expect(links(caption('Go to orders.golpo.example'), 'instagram', withContact)).toEqual([]);
  });

  it('allows a link recorded in the post sources, and only that page', () => {
    const sourced = (text: string) =>
      post({ ...caption(text), sources: ['https://news.example/a/1'] });
    expect(links(sourced('Read https://news.example/a/1'))).toEqual([]);
    expect(links(sourced('Read http://News.example/a/1/'))).toEqual([]);
    expect(links(sourced('Read https://news.example/a/2'))).toHaveLength(1);
    expect(links(sourced('Read https://news.example'))).toHaveLength(1);
  });

  it('finds a link in a Bangla sentence and leaves the danda out of it', () => {
    expect(links(caption('দেখুন golpo.example।'))).toEqual([]);
    const [problem] = links(caption('দেখুন evil.com।'));
    expect(problem?.message).toContain('evil.com');
    expect(problem?.message).not.toContain('।');
  });

  it('does not treat the links in the sources list itself as a problem', () => {
    expect(links(post({ sources: ['https://news.example/a/1'] }))).toEqual([]);
  });

  it('looks in slides and the caption title', () => {
    const problems = links(
      post({
        slides: [{ ...slides.cta, body: 'Visit evil.com' }],
        imageRequests: [null],
        captions: { instagram: { text: 'ok', title: 'evil.org' } },
      }),
    );
    expect(problems.map((problem) => problem.path).sort()).toEqual([
      'captions.instagram.title',
      'slides.0.body',
    ]);
  });

  it('does not take numbers, abbreviations, emails or sentence ends for links', () => {
    expect(
      links(
        caption(
          'Version 1.2, 3.5 stars, U.S.A, e.g. Dr. Rahim. Done.Next one. mail: a.b@golpo.example',
        ),
      ),
    ).toEqual([]);
  });

  it('allows Threads 5 links and refuses a sixth, since more than 5 fails there', () => {
    const many = (n: number) =>
      post({
        captions: {
          threads: {
            text: Array.from({ length: n }, (_, i) => `golpo.example/${String(i)}`).join(' '),
          },
        },
      });
    expect(run(many(5), 'threads')).toEqual([]);
    expect(codes(run(many(6), 'threads'))).toEqual(['too-many-links']);
  });
});

describe('hashtags', () => {
  const tags = (...hashtags: string[]) => caption('ok', { hashtags });
  const overLimit = (content: unknown, network: Parameters<typeof checkOutput>[2] = 'instagram') =>
    run(content, network).filter((problem) => problem.code === 'too-many-hashtags');

  it('allows 5 on Instagram and refuses 6', () => {
    expect(overLimit(tags('#a', '#b', '#c', '#d', '#e'))).toEqual([]);
    expect(overLimit(tags('#a', '#b', '#c', '#d', '#e', '#f'))).toEqual([
      expect.objectContaining({ path: 'captions.instagram.hashtags' }),
    ]);
  });

  it('counts the hashtags written in the text, in English and Bangla', () => {
    expect(overLimit(caption('#a #b #c #d #e #f'))).toHaveLength(1);
    expect(overLimit(caption('#গল্প #পিঠা #শীত #ভাপা #কেক #চা'))).toHaveLength(1);
    expect(overLimit(caption('#গল্প_ক্যাফে #পিঠা #শীত #ভাপা #কেক'))).toEqual([]);
  });

  it('counts a hashtag once when it is in the text and in the list, in any case', () => {
    expect(overLimit(caption('Try #Pitha #b #c #d #e', { hashtags: ['#pitha', '#B'] }))).toEqual(
      [],
    );
  });

  it('does not count C#, a URL fragment, or a lone #', () => {
    expect(
      overLimit(caption('C# and F# and golpo.example/menu#top and # alone and #1 #2 #3 #4 #5 #6')),
    ).toEqual([]);
  });

  it('allows one on Threads and refuses two', () => {
    const threads = (text: string) => post({ captions: { threads: { text } } });
    expect(overLimit(threads('#pitha'), 'threads')).toEqual([]);
    expect(overLimit(threads('#pitha #cafe'), 'threads')).toHaveLength(1);
  });

  it('has no limit on a network that documents none', () => {
    const facebook = post({ captions: { facebook: { text: '#a #b #c #d #e #f #g #h' } } });
    expect(run(facebook, 'facebook')).toEqual([]);
  });
});

describe('personal data that is not in the kit', () => {
  const withContacts = kitWith({
    site: 'https://golpo.example/about',
    contacts: ['Call +880 1712-345678', 'hello@golpo.example', 'Phone ০১৯১১-২২২৩৩৩'],
  });
  const personal = (text: string, k = kit) =>
    run(caption(text), 'instagram', k).filter((problem) => problem.code.startsWith('personal-'));

  it('refuses an email, in any case, unless the kit has it', () => {
    expect(personal('Write to someone@gmail.com today')).toEqual([
      expect.objectContaining({ code: 'personal-email', path: 'captions.instagram.text' }),
    ]);
    expect(personal('Write to hello@golpo.example', withContacts)).toEqual([]);
    expect(personal('Write to HELLO@Golpo.example', withContacts)).toEqual([]);
    expect(personal('Write to other@golpo.example', withContacts)).toHaveLength(1);
  });

  it('refuses a phone number written in any usual way', () => {
    for (const number of [
      '01712345678',
      '01712-345678',
      '+880 1712 345678',
      '+8801712345678',
      '(02) 5555 1234',
      '555-1234',
    ]) {
      expect(personal(`Call ${number} now`), number).toEqual([
        expect.objectContaining({ code: 'personal-phone' }),
      ]);
    }
  });

  it('refuses a number in Bangla digits, and one that mixes the two', () => {
    expect(codes(personal('ফোন: ০১৭১২৩৪৫৬৭৮'))).toEqual(['personal-phone']);
    expect(codes(personal('ফোন: ০১৭১২-৩৪৫৬৭৮'))).toEqual(['personal-phone']);
    expect(codes(personal('ফোন: 017১২৩৪৫৬৭৮'))).toEqual(['personal-phone']);
    expect(codes(personal('Call ০1712345678'))).toEqual(['personal-phone']);
  });

  it("allows the kit's number whatever digits or format it is written in", () => {
    expect(personal('Call 01712345678', withContacts)).toEqual([]);
    expect(personal('Call +880 1712-345678', withContacts)).toEqual([]);
    expect(personal('ফোন: ০১৭১২৩৪৫৬৭৮', withContacts)).toEqual([]);
    expect(personal('Call 01911 222333', withContacts)).toEqual([]);
    expect(personal('Call 01911222333', withContacts)).toEqual([]);
    expect(personal('Call +8801911222333', withContacts)).toEqual([]);
    expect(personal('Call 01712345679', withContacts)).toHaveLength(1);
  });

  it('does not take dates, years, prices or short numbers for phone numbers', () => {
    for (const text of [
      'Open from 2026-12-14',
      'From 2024-2026 and 2019 2020 2021',
      'ডিসেম্বর ১৪, ২০২৬ থেকে ২০২৭',
      'Only ৳1,250 or $3,000.50',
      '20% off, 3 for 100, code 123456',
      'Open 10:00-22:00, Sat-Thu',
      'Rated 4.8 by 12,500 people',
      'ঘরোয়া ১২৩৪৫ টাকা',
      'Sizes 38 40 42 44 46',
      'সাইজ ৩৮ ৪০ ৪২ ৪৪ ৪৬',
    ]) {
      expect(personal(text), text).toEqual([]);
    }
  });

  it('looks in slides, alt text, hashtags and sources too', () => {
    const problems = run(
      post({
        slides: [{ ...slides.cta, body: 'Call 01712345678', alt: 'Mail a@b.example' }],
        imageRequests: [null],
        captions: { instagram: { text: 'ok', hashtags: ['#call01712345678'] } },
        sources: ['Phone: 01712345678'],
      }),
    ).filter((problem) => problem.code.startsWith('personal-'));
    expect(problems.map((problem) => problem.path).sort()).toEqual([
      'captions.instagram.hashtags.0',
      'slides.0.alt',
      'slides.0.body',
      'sources.0',
    ]);
  });
});

describe('several problems at once', () => {
  it('are all listed, one entry each, in the order of the checks', () => {
    const problems = run(
      post({
        captions: {
          instagram: { text: `${'a'.repeat(2200)} evil.com 01712345678`, hashtags: [] },
        },
      }),
    );
    expect(codes(problems)).toEqual(['caption-too-long', 'link-not-allowed', 'personal-phone']);
  });
});

describe('long and hostile text', () => {
  // A check that took longer than a pass over the text would time the test out, so each finishes in the default 5 s.
  it.each([
    ['digits and spaces', '1 '.repeat(30000)],
    ['one long word', 'a'.repeat(60000)],
    ['dots', 'a.'.repeat(30000)],
    ['at signs', 'a@'.repeat(30000)],
    ['hashes', '#a'.repeat(30000)],
    ['slashes', 'http://a/'.repeat(7000)],
    ['hyphens', '-'.repeat(60000)],
    ['Bangla conjuncts', 'ক্ষ'.repeat(20000)],
  ])('is checked in one pass: %s', (_name, text) => {
    expect(run(caption(text)).length).toBeGreaterThan(0);
  });
});
