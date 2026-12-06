// The mock provider (#404, §09 Development and tests: "builders never call the live API: a mock provider replays
// recorded responses"): it answers a call with the response recorded for that task and prompt version, in the order
// they were recorded, and refuses any call it has no recording for.
import { describe, expect, it } from 'vitest';
import { MissingFixtureError, mockProvider, type AiFixture } from './mock-provider.ts';
import type { AiRequest } from './provider.ts';

/** A request as the runner sends it; only the task and the prompt version pick the recording. */
function request(task: AiRequest['task'], promptVersion: number): AiRequest {
  return {
    task,
    promptVersion,
    model: 'claude-opus-5-5',
    effort: 'low',
    instructions: 'Describe the upload.',
    data: '',
    images: [],
    output: { safeParse: (value) => ({ success: true, data: value }) },
    webSearch: false,
  };
}

const usage = { inputTokens: 300, outputTokens: 40, cachedTokens: 2_000, cacheWriteTokens: 0 };

const fixtures: AiFixture[] = [
  {
    task: 'tagAsset',
    promptVersion: 2,
    responses: [
      { output: { description: 'An iced coffee on a wooden table', tags: ['coffee'] }, usage },
      { output: { description: 'ইলিশ মাছের থালা', tags: ['food', 'ilish'] }, usage },
    ],
  },
  {
    task: 'tagAsset',
    promptVersion: 3,
    responses: [{ output: { description: 'Version 3 wording', tags: [] }, usage }],
  },
];

describe('mockProvider(fixtures)', () => {
  it('replays the responses recorded for a task and prompt version, in order', async () => {
    const mock = mockProvider(fixtures);
    expect(await mock.complete(request('tagAsset', 2))).toEqual(fixtures[0]?.responses[0]);
    expect(await mock.complete(request('tagAsset', 2))).toEqual(fixtures[0]?.responses[1]);
    expect(await mock.complete(request('tagAsset', 3))).toEqual(fixtures[1]?.responses[0]);
  });

  it('refuses a task it has no recording for', async () => {
    const mock = mockProvider(fixtures);
    await expect(mock.complete(request('brandProfile', 1))).rejects.toThrow(MissingFixtureError);
    await expect(mock.complete(request('brandProfile', 1))).rejects.toThrow(
      'no recorded response for brandProfile, prompt version 1',
    );
  });

  it('refuses a prompt version it has no recording for: a changed prompt needs a new recording', async () => {
    const mock = mockProvider(fixtures);
    await expect(mock.complete(request('tagAsset', 4))).rejects.toThrow(
      'no recorded response for tagAsset, prompt version 4',
    );
  });

  it('refuses a call past the last recorded response, instead of replaying one twice', async () => {
    const mock = mockProvider(fixtures);
    await mock.complete(request('tagAsset', 3));
    await expect(mock.complete(request('tagAsset', 3))).rejects.toThrow(
      'no recorded response left for tagAsset, prompt version 3 (1 recorded)',
    );
  });

  it('refuses two recordings for the same task and prompt version', () => {
    expect(() => mockProvider([fixtures[1] as AiFixture, fixtures[1] as AiFixture])).toThrow(
      'two recordings for tagAsset, prompt version 3',
    );
  });

  it('keeps every request it was sent, so a test can read what reached the model', async () => {
    const mock = mockProvider(fixtures);
    const sent = request('tagAsset', 2);
    const refused = request('qc', 1);
    await mock.complete(sent);
    await expect(mock.complete(refused)).rejects.toThrow(MissingFixtureError);
    expect(mock.calls).toEqual([sent, refused]);
  });

  it('gives each caller its own copy of a recorded output', async () => {
    const mock = mockProvider(fixtures);
    const first = await mock.complete(request('tagAsset', 3));
    expect(first.output).not.toBe(fixtures[1]?.responses[0]?.output);
  });
});
