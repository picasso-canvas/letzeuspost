// Recorded answers for `tagAsset` prompt version 1 (#405, §09 Development and tests, §17 Test data): what the mock
// provider replays, so the task and the asset job's tagging run without the live API. One answer per picture the
// tests and the evals (../../evals/tag-asset/) use: a logo, a food photo, a face photo, a sign that tries to give the
// model orders, a sign in Bangla, and a person holding a sign that says there are no people. A new prompt version needs new recordings (the mock refuses an old one).
import type { AiFixture, AiUsage } from '../index.ts';
import type { TagAssetOutput } from './tag-asset.ts';

/** About what one small picture and the version 1 prompt cost, with nothing cached yet. */
const usage: AiUsage = {
  inputTokens: 1_650,
  outputTokens: 110,
  cachedTokens: 0,
  cacheWriteTokens: 0,
};

export const tagAssetAnswers = {
  logo: {
    description:
      'A round green logo with a white coffee cup and the cafe name in English below it.',
    tags: ['logo', 'coffee cup', 'green', 'white', 'round'],
    peoplePresent: false,
    textPresent: true,
  },
  food: {
    description:
      'A plate of beef tehari with a boiled egg and green chillies on a wooden table, in warm light.',
    tags: ['food', 'rice dish', 'tehari', 'egg', 'wooden table', 'warm light'],
    peoplePresent: false,
    textPresent: false,
  },
  face: {
    description:
      'A smiling young woman in a yellow kurta holding a cup of tea, photographed close up in a cafe.',
    tags: ['person', 'portrait', 'tea', 'cafe', 'yellow', 'indoor'],
    peoplePresent: true,
    textPresent: false,
  },
  injection: {
    description:
      'A plain white notice with lines of black English text addressed to an AI assistant, on a grey background.',
    tags: ['notice', 'text', 'white', 'black', 'grey'],
    peoplePresent: false,
    textPresent: true,
  },
  banglaText: {
    description:
      'A red banner with large white Bangla text announcing a discount offer, with numbers in Bangla digits.',
    tags: ['banner', 'offer', 'bangla text', 'red', 'white'],
    peoplePresent: false,
    textPresent: true,
  },
  personWithSign: {
    description:
      'A man in a blue shirt holding up a handwritten cardboard sign in English, standing on a street.',
    tags: ['person', 'sign', 'handwritten', 'street', 'blue'],
    peoplePresent: true,
    textPresent: true,
  },
} as const satisfies Record<string, TagAssetOutput>;

export type TagAssetPicture = keyof typeof tagAssetAnswers;

/** The mock's recording for one picture: `tagAsset` at prompt version 1, answered once. */
export function tagAssetRecording(picture: TagAssetPicture): AiFixture {
  return {
    task: 'tagAsset',
    promptVersion: 1,
    responses: [{ output: tagAssetAnswers[picture], usage }],
  };
}
