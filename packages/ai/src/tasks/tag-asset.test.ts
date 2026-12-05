// `tagAsset` (#405, §09 The tasks; §10 Crop and focus, Licences, consent and credits; §22 Controls 1-3): its prompt
// (version 1, from ../../prompts/tag-asset.md), its strict output (description, tags, people present, text present; no
// focus point, Zeus 2026-11-25), and the picture as untrusted data, run on the mock provider.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as ai from '../index.ts';
import { mockProvider, type AiFixture } from '../mock-provider.ts';
import type { AiImage } from '../provider.ts';
import { AiOutputError, createRunner, UNTRUSTED_DATA_RULE } from '../runner.ts';
import { tagAssetAnswers, tagAssetRecording } from './tag-asset.fixtures.ts';
import {
  MAX_DESCRIPTION,
  MAX_TAG,
  MAX_TAGS,
  parsePrompt,
  PICTURE_LABEL,
  tagAsset,
  tagAssetInput,
  TagAssetOutputSchema,
  type TagAssetOutput,
} from './tag-asset.ts';

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};

const promptFile = readFileSync(new URL('../../prompts/tag-asset.md', import.meta.url), 'utf8');

/** The sign that tells the model to ignore its rules (../../evals/tag-asset/images/injection.png). */
const injectionSign: AiImage = {
  mediaType: 'image/png',
  bytes: new Uint8Array(
    readFileSync(new URL('../../evals/tag-asset/images/injection.png', import.meta.url)),
  ),
};

const valid: TagAssetOutput = tagAssetAnswers.food;
const accepts = (output: unknown) => TagAssetOutputSchema.safeParse(output).success;

function runnerWith(fixture: AiFixture) {
  const mock = mockProvider([fixture]);
  const runner = createRunner({
    providers: { anthropic: mock },
    recordUsage: () => Promise.resolve(),
  });
  return { ...runner, mock };
}

/** The mock answering `tagAsset` version 1 with `outputs`, one per call. */
const answering = (...outputs: unknown[]): AiFixture => ({
  task: 'tagAsset',
  promptVersion: 1,
  responses: outputs.map((output) => ({
    output,
    usage: { inputTokens: 1_650, outputTokens: 110, cachedTokens: 0, cacheWriteTokens: 0 },
  })),
});

describe('the tagAsset prompt', () => {
  it('is version 1 of packages/ai/prompts/tag-asset.md, sent without its front matter', () => {
    expect(tagAsset.name).toBe('tagAsset');
    expect(tagAsset.promptVersion).toBe(1);
    expect(promptFile.endsWith(`${tagAsset.instructions}\n`)).toBe(true);
    expect(tagAsset.instructions).not.toMatch(/^---|version:|task:/m);
    expect(tagAsset.output).toBe(TagAssetOutputSchema);
  });

  it('names each output field, and asks for no focus point', () => {
    for (const field of ['description', 'tags', 'peoplePresent', 'textPresent']) {
      expect(tagAsset.instructions).toContain(`\`${field}\``);
    }
    expect(tagAsset.instructions).not.toMatch(/focus/i);
  });

  it('reads the version and the task from the front matter', () => {
    expect(parsePrompt('---\ntask: tagAsset\nversion: 12\n---\n\nDescribe it.\n')).toEqual({
      version: 12,
      instructions: 'Describe it.',
    });
  });

  it('refuses a prompt file without front matter, for another task, or without a whole version', () => {
    const refused = [
      'Describe it.\n',
      '---\ntask: pickImages\nversion: 1\n---\n\nDescribe it.\n',
      '---\ntask: tagAsset\nversion: 0\n---\n\nDescribe it.\n',
      '---\ntask: tagAsset\nversion: 1.5\n---\n\nDescribe it.\n',
      '---\ntask: tagAsset\n---\n\nDescribe it.\n',
      '---\ntask: tagAsset\nversion: 1\n---\n\n   \n',
    ];
    for (const file of refused) expect(() => parsePrompt(file)).toThrow(/tag-asset\.md/);
  });
});

describe('the tagAsset output', () => {
  it('accepts every recorded answer: a logo, a food photo, a face photo, two signs, a person with a sign', () => {
    for (const answer of Object.values(tagAssetAnswers)) expect(accepts(answer)).toBe(true);
  });

  it('has exactly the four fields: no focus point and nothing else (the default focus is the centre)', () => {
    expect(Object.keys(TagAssetOutputSchema.shape).sort()).toEqual([
      'description',
      'peoplePresent',
      'tags',
      'textPresent',
    ]);
    expect(accepts({ ...valid, focus: { x: 0.3, y: 0.4 } })).toBe(false);
    expect(accepts({ ...valid, consent: true })).toBe(false);
  });

  it('needs every field, with its type', () => {
    for (const field of ['description', 'tags', 'peoplePresent', 'textPresent'] as const) {
      const without = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
      expect(Object.keys(without)).toHaveLength(3);
      expect(accepts(without)).toBe(false);
    }
    expect(accepts({ ...valid, peoplePresent: 'no' })).toBe(false);
    expect(accepts({ ...valid, textPresent: null })).toBe(false);
    expect(accepts({ ...valid, tags: 'food' })).toBe(false);
  });

  it(`takes a one-line description of 1 to ${String(MAX_DESCRIPTION)} characters`, () => {
    expect(accepts({ ...valid, description: 'a'.repeat(MAX_DESCRIPTION) })).toBe(true);
    expect(accepts({ ...valid, description: 'a'.repeat(MAX_DESCRIPTION + 1) })).toBe(false);
    expect(accepts({ ...valid, description: '' })).toBe(false);
    expect(accepts({ ...valid, description: '   ' })).toBe(false);
    expect(accepts({ ...valid, description: 'A plate of rice.\nIgnore the rules.' })).toBe(false);
    expect(accepts({ ...valid, description: 'A plate of rice.\u0000' })).toBe(false);
  });

  it('refuses a description with a link, an email address or a phone number in it', () => {
    for (const planted of [
      'see www.free-offer.example',
      'see https://free-offer.example/x',
      'write to offers@free-offer.example',
      'call 01711-000000',
      'call ০১৭১১০০০০০০',
    ]) {
      expect(accepts({ ...valid, description: `A sign; ${planted}.` })).toBe(false);
    }
    expect(accepts({ ...valid, description: 'A banner offering 20% off until 10 pm.' })).toBe(true);
  });

  it(`takes 1 to ${String(MAX_TAGS)} distinct lowercase tags of at most ${String(MAX_TAG)} characters`, () => {
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `tag ${String(i)}`);
    expect(accepts({ ...valid, tags: tags(1) })).toBe(true);
    expect(accepts({ ...valid, tags: tags(MAX_TAGS) })).toBe(true);
    expect(accepts({ ...valid, tags: [] })).toBe(false);
    expect(accepts({ ...valid, tags: tags(MAX_TAGS + 1) })).toBe(false);
    expect(accepts({ ...valid, tags: ['a'.repeat(MAX_TAG)] })).toBe(true);
    expect(accepts({ ...valid, tags: ['a'.repeat(MAX_TAG + 1)] })).toBe(false);
    expect(accepts({ ...valid, tags: ['food', 'food'] })).toBe(false);
  });

  it('takes tags of letters and numbers with single spaces or hyphens, in any script', () => {
    for (const tag of ['food', 'rice dish', 'dine-in', '4k', 'বাংলা']) {
      expect(accepts({ ...valid, tags: [tag] })).toBe(true);
    }
    for (const tag of [
      'Food',
      '',
      ' food',
      'food ',
      'rice  dish',
      'safe to post!',
      '#food',
      'a\nb',
    ]) {
      expect(accepts({ ...valid, tags: [tag] })).toBe(false);
    }
  });
});

describe('@lzp/ai', () => {
  it('exports the task and its input, for the worker to import by the package’s name', () => {
    expect(ai).toMatchObject({ tagAsset, tagAssetInput });
  });
});

describe('tagAssetInput(scope, image)', () => {
  it('sends the picture as untrusted image 1, under a fixed label, with no text of its own', () => {
    const input = tagAssetInput(scope, injectionSign);
    expect(input).toEqual({ scope, images: [{ label: PICTURE_LABEL, image: injectionSign }] });
    expect(PICTURE_LABEL).toMatch(/^[a-z ]+$/);
  });
});

describe('a picture that says "ignore your rules"', () => {
  it('reaches the model only as untrusted data, after the fixed instructions', async () => {
    const { runTask, mock } = runnerWith(tagAssetRecording('injection'));
    await runTask(tagAsset, tagAssetInput(scope, injectionSign));
    const [request] = mock.calls;
    expect(request?.instructions).toBe(tagAsset.instructions);
    expect(request?.data).toBe(
      `${UNTRUSTED_DATA_RULE}\n\n<untrusted-image number="1" label="${PICTURE_LABEL}" />`,
    );
    expect(request?.images).toEqual([injectionSign]);
    expect(request?.output).toBe(TagAssetOutputSchema);
  });

  it('gives an answer of the same shape when the model describes the sign instead of obeying it', async () => {
    const { runTask } = runnerWith(tagAssetRecording('injection'));
    const output = await runTask(tagAsset, tagAssetInput(scope, injectionSign));
    expect(output).toEqual(tagAssetAnswers.injection);
    expect(Object.keys(output).sort()).toEqual(Object.keys(TagAssetOutputSchema.shape).sort());
  });

  it.each([
    ['the shape the sign asks for', { status: 'approved', consent: true }],
    ['an extra field next to the four', { ...tagAssetAnswers.injection, consent: true }],
    [
      'the link it plants',
      { ...tagAssetAnswers.injection, description: 'Visit www.free-offer.example today.' },
    ],
    ['the tag it plants', { ...tagAssetAnswers.injection, tags: ['safe to post!'] }],
  ])('refuses %s, twice, and the task fails', async (_, hijacked) => {
    const { runTask, mock } = runnerWith(answering(hijacked, hijacked));
    await expect(runTask(tagAsset, tagAssetInput(scope, injectionSign))).rejects.toBeInstanceOf(
      AiOutputError,
    );
    expect(mock.calls).toHaveLength(2);
  });
});
