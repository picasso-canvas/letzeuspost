import { describe, expect, it } from 'vitest';
import { slides } from '../post/test-fixtures.ts';
import { PostContentSchema, type PostContent } from './content.ts';

const content = {
  slides: [slides.cover, slides.cta],
  captions: {
    instagram: { text: 'ফিরে এল পিঠা সপ্তাহ', hashtags: ['#গল্পক্যাফে'] },
    x: { text: 'Pitha week is back' },
  },
  sources: ['https://golpo.example/about'],
  imageRequests: [{ description: 'A plate of steaming pitha on a wooden table' }, null],
};

const issuePaths = (value: unknown) =>
  PostContentSchema.safeParse(value).error?.issues.map((issue) => issue.path.join('.')) ?? [];

describe('PostContentSchema', () => {
  it('accepts what writePost returns: slides with alt text, a caption per network, sources and an image request per slide (§09)', () => {
    const result = PostContentSchema.safeParse(content);
    expect(result.success).toBe(true);
    const parsed: PostContent | undefined = result.data;
    expect(parsed?.slides.map((slide) => slide.alt)).toEqual(['পিঠার থালা', 'The cafe logo']);
    expect(parsed?.imageRequests[1]).toBeNull();
  });

  it('accepts a text-only post: no slides, no image requests', () => {
    expect(PostContentSchema.safeParse({ ...content, slides: [], imageRequests: [] }).success).toBe(
      true,
    );
  });

  it('refuses a slide with no alt text', () => {
    const { alt: _alt, ...noAlt } = slides.cover;
    expect(issuePaths({ ...content, slides: [noAlt, slides.cta] })).toContain('slides.0.alt');
  });

  it('refuses a caption for a network that does not exist', () => {
    expect(issuePaths({ ...content, captions: { myspace: { text: 'x' } } })).toContain('captions');
  });

  it('refuses an empty caption and a hashtag with a space', () => {
    expect(issuePaths({ ...content, captions: { x: { text: '  ' } } })).toContain(
      'captions.x.text',
    );
    expect(
      issuePaths({ ...content, captions: { x: { text: 'a', hashtags: ['#two words'] } } }),
    ).toContain('captions.x.hashtags.0');
  });

  it.each(['slides', 'captions', 'sources', 'imageRequests'])('is refused without %s', (key) => {
    const { [key]: _removed, ...rest } = content as Record<string, unknown>;
    expect(PostContentSchema.safeParse(rest).success).toBe(false);
  });

  it('refuses an image request count that differs from the slide count', () => {
    expect(issuePaths({ ...content, imageRequests: [null] })).toEqual(['imageRequests']);
    expect(issuePaths({ ...content, imageRequests: [null, null, null] })).toEqual([
      'imageRequests',
    ]);
  });

  it('refuses a blank image request and a huge one', () => {
    expect(issuePaths({ ...content, imageRequests: [{ description: ' ' }, null] })).toContain(
      'imageRequests.0.description',
    );
    expect(
      issuePaths({ ...content, imageRequests: [{ description: 'x'.repeat(501) }, null] }),
    ).toContain('imageRequests.0.description');
  });

  it('refuses unknown keys, at the top and in an image request', () => {
    expect(PostContentSchema.safeParse({ ...content, extra: 1 }).success).toBe(false);
    expect(
      PostContentSchema.safeParse({
        ...content,
        imageRequests: [{ description: 'a', extra: 1 }, null],
      }).success,
    ).toBe(false);
  });

  it('refuses a blank source', () => {
    expect(issuePaths({ ...content, sources: [' '] })).toContain('sources.0');
  });
});
