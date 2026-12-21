// The Message Batches path of the Anthropic provider (#522, §17 AI evals: live eval runs go through the Batches API at
// half price): one batch for a set of calls, read until it ends, each call settled from its own result. Every test
// runs on a stubbed fetch (./batches-stub.ts), with the global fetch refusing: no network and no key.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  anthropicBatchProvider,
  BATCH_DEADLINE_MS,
  BATCH_POLL_MS,
} from '../src/anthropic-provider.ts';
import { AiProviderError, AiRefusalError, type AiRequest } from '../src/provider.ts';
import { messageOf, stubbedBatchesApi, type BatchedCall } from './batches-stub.ts';
import { MAX_OUTPUT_TOKENS } from './runner.ts';

const API_KEY = 'sk-ant-test-not-a-real-key';
const Answer = z.strictObject({ text: z.string() });

const request = (overrides: Partial<AiRequest> = {}): AiRequest => ({
  task: 'rewrite',
  promptVersion: 3,
  model: 'claude-opus-5-5',
  effort: 'low',
  instructions: 'Rewrite the text for the brand.',
  data: '<untrusted-data label="the text">\nMilk tea ৳30\n</untrusted-data>',
  images: [],
  output: Answer,
  webSearch: false,
  ...overrides,
});

/** The text a call sent as its data, echoed back as the answer, so each answer shows which call it belongs to. */
const echoed = (call: BatchedCall) => {
  const [first] = call.params.messages[0]?.content ?? [];
  return { text: typeof first?.text === 'string' ? first.text : '' };
};
const succeeded = (call: BatchedCall) => ({
  type: 'succeeded',
  message: messageOf(JSON.stringify(echoed(call)), { input_tokens: 1_000, output_tokens: 500 }),
});

const noWait = () => Promise.resolve();

function provider(stub: typeof globalThis.fetch, wait: (ms: number) => Promise<void> = noWait) {
  return anthropicBatchProvider({ apiKey: API_KEY, env: {}, fetch: stub, wait });
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('a network call in an eval test');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a batch of calls', () => {
  it('goes to the Anthropic API as one batch, with the key only in its header, and each call is answered from its own result', async () => {
    const { stub, sent } = stubbedBatchesApi(succeeded, { reversed: true });
    const settled = await provider(stub).completeAll([
      request(),
      request({ data: '<untrusted-data label="the text">\nমাসালা চা ৳৩০\n</untrusted-data>' }),
    ]);
    expect(settled).toEqual([
      {
        status: 'fulfilled',
        value: {
          output: { text: expect.stringContaining('Milk tea ৳30') as unknown },
          usage: {
            inputTokens: 1_000,
            outputTokens: 500,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            webSearches: 0,
            unpricedTokens: 0,
          },
        },
      },
      {
        status: 'fulfilled',
        value: expect.objectContaining({
          output: { text: expect.stringContaining('মাসালা চা ৳৩০') as unknown },
        }) as unknown,
      },
    ]);
    // Create, read until ended, then the results: all on the Anthropic API, each with the key in its header only.
    expect(
      sent.map(({ method, url }) => [method, new URL(url).origin + new URL(url).pathname]),
    ).toEqual([
      ['POST', 'https://api.anthropic.com/v1/messages/batches'],
      ['GET', 'https://api.anthropic.com/v1/messages/batches/msgbatch_1'],
      ['GET', 'https://api.anthropic.com/v1/messages/batches/msgbatch_1'],
      ['GET', 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results'],
    ]);
    for (const { headers, url } of sent) {
      expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
      expect(url).not.toContain(API_KEY);
    }
  });

  it('asks each call as the Messages API is asked: the model, effort, structured output and the refusal fallbacks', async () => {
    const { stub, sent } = stubbedBatchesApi(succeeded);
    await provider(stub).completeAll([request(), request({ effort: 'high' })]);
    const [create] = sent;
    expect(create?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    const { requests } = create?.body as { requests: BatchedCall[] };
    expect(new Set(requests.map(({ custom_id }) => custom_id)).size).toBe(2);
    for (const { custom_id } of requests) expect(custom_id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(requests[0]?.params).toMatchObject({
      model: 'claude-opus-5-5',
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema' } },
      system: [{ type: 'text', text: 'Rewrite the text for the brand.' }],
    });
    expect(requests[1]?.params).toMatchObject({ output_config: { effort: 'high' } });
    // The run budget's worst case counts the most output a call may write.
    for (const { params } of requests) {
      expect(params.max_tokens).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
    }
  });

  it('reads the batch again until it has ended, waiting between reads', async () => {
    const waits: number[] = [];
    const { stub, sent } = stubbedBatchesApi(succeeded, { polls: 3 });
    const wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    const [only] = await provider(stub, wait).completeAll([request()]);
    expect(only?.status).toBe('fulfilled');
    expect(waits).toEqual([BATCH_POLL_MS, BATCH_POLL_MS, BATCH_POLL_MS]);
    // Four reads until it ended, and the SDK's own read before it fetches the results.
    expect(sent.filter(({ url }) => /msgbatch_1(\?|$)/.test(url))).toHaveLength(5);
  });

  it('settles a refusal as the Messages API does: a typed refusal with what both models used', async () => {
    const { stub } = stubbedBatchesApi(() => ({
      type: 'succeeded',
      message: messageOf(
        '',
        { input_tokens: 1_000, output_tokens: 10 },
        {
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'general_harms', explanation: null },
        },
      ),
    }));
    const [only] = await provider(stub).completeAll([request()]);
    expect(only?.status).toBe('rejected');
    const reason = only?.status === 'rejected' ? (only.reason as unknown) : undefined;
    expect(reason).toBeInstanceOf(AiRefusalError);
    expect(reason).toMatchObject({
      category: 'general_harms',
      usage: { inputTokens: 1_000, outputTokens: 10 },
    });
  });

  it.each([
    [
      'errored',
      {
        type: 'errored',
        error: { type: 'error', error: { type: 'overloaded_error', message: 'later' } },
      },
      /rewrite: the batch could not run the call \(overloaded_error\)/,
    ],
    ['expired', { type: 'expired' }, /rewrite: the batch ended before the call ran \(expired\)/],
    ['canceled', { type: 'canceled' }, /rewrite: the batch ended before the call ran \(canceled\)/],
    ['left out', undefined, /rewrite: the batch returned no result for the call/],
  ])(
    'fails a call the batch %s, with a plain reason and no usage; the other calls are answered',
    async (_, result, reason) => {
      const { stub } = stubbedBatchesApi((call, index) => (index === 0 ? result : succeeded(call)));
      const [first, second] = await provider(stub).completeAll([request(), request()]);
      expect(first).toMatchObject({ status: 'rejected', reason: { usage: undefined } });
      const error = first?.status === 'rejected' ? (first.reason as unknown) : undefined;
      expect(error).toBeInstanceOf(AiProviderError);
      expect((error as Error).message).toMatch(reason);
      expect(second?.status).toBe('fulfilled');
    },
  );

  it('fails a call whose output schema can’t be sent, without sending it, and sends the rest', async () => {
    const { stub, sent } = stubbedBatchesApi(succeeded);
    const notZod = { safeParse: () => ({ success: true as const, data: {} }) };
    const [first, second] = await provider(stub).completeAll([
      request({ output: notZod }),
      request(),
    ]);
    expect(first).toMatchObject({ status: 'rejected', reason: { message: /zod schema/ } });
    expect(second?.status).toBe('fulfilled');
    expect((sent[0]?.body as { requests: unknown[] }).requests).toHaveLength(1);
  });

  it('sends nothing for no calls', async () => {
    const { stub, sent } = stubbedBatchesApi(succeeded);
    await expect(provider(stub).completeAll([])).resolves.toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('a batch that can’t be sent or read', () => {
  it('rejects when the API refuses the batch, with the HTTP status and never the key', async () => {
    const { stub } = stubbedBatchesApi(succeeded, { createStatus: 400 });
    const run = provider(stub).completeAll([request()]);
    await expect(run).rejects.toBeInstanceOf(AiProviderError);
    await expect(run).rejects.toThrow(/refused the batch \(HTTP 400\)/);
    await expect(run).rejects.not.toThrow(API_KEY);
  });

  it('never fetches results kept anywhere but the Anthropic API, so the key goes nowhere else', async () => {
    const { stub, sent } = stubbedBatchesApi(succeeded, {
      resultsUrl: (id) => `https://results.example/${id}/results`,
    });
    const run = provider(stub).completeAll([request()]);
    await expect(run).rejects.toThrow(/msgbatch_1.*results.*not on the Anthropic API/);
    expect(sent.map(({ url }) => new URL(url).origin)).not.toContain('https://results.example');
  });
});

describe('a run’s time on its batches', () => {
  const POLLS = BATCH_DEADLINE_MS / BATCH_POLL_MS;
  const counting = () => {
    const waits: number[] = [];
    const wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    return { waits, wait };
  };

  it('is under the live workflow’s 90 minutes, with room to write the result', () => {
    expect(BATCH_DEADLINE_MS).toBeLessThanOrEqual(80 * 60_000);
    expect(Number.isInteger(POLLS)).toBe(true);
  });

  it('cancels a batch still running when the time is up, and rejects naming it, never with the key', async () => {
    const { waits, wait } = counting();
    const { stub, sent } = stubbedBatchesApi(succeeded, { polls: POLLS + 10 });
    const run = provider(stub, wait).completeAll([request()]);
    await expect(run).rejects.toBeInstanceOf(AiProviderError);
    await expect(run).rejects.toThrow(/msgbatch_1 did not end within 75 minutes.*canceled/);
    await expect(run).rejects.not.toThrow(API_KEY);
    expect(waits).toHaveLength(POLLS);
    expect(sent.at(-1)).toMatchObject({
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/cancel',
    });
    expect(sent.filter(({ url }) => url.includes('/results'))).toEqual([]);
  });

  it('counts the waiting on every batch of the run', async () => {
    const { waits, wait } = counting();
    const { stub, sent } = stubbedBatchesApi(succeeded, { polls: POLLS / 2 + 1 });
    const batches = provider(stub, wait);
    const [first] = await batches.completeAll([request()]);
    expect(first?.status).toBe('fulfilled');
    await expect(batches.completeAll([request()])).rejects.toThrow(/msgbatch_2.*canceled/);
    expect(waits).toHaveLength(POLLS);
    expect(sent.at(-1)?.url).toBe(
      'https://api.anthropic.com/v1/messages/batches/msgbatch_2/cancel',
    );
  });
});

describe('the live gate', () => {
  it('needs LZP_LIVE_AI=1 to start without a stubbed fetch, or with the real one', () => {
    expect(() => anthropicBatchProvider({ apiKey: API_KEY, env: {} })).toThrow(/LZP_LIVE_AI=1/);
    expect(() =>
      anthropicBatchProvider({
        apiKey: API_KEY,
        env: { LZP_LIVE_AI: 'true' },
        fetch: globalThis.fetch,
      }),
    ).toThrow(/LZP_LIVE_AI=1/);
    expect(() =>
      anthropicBatchProvider({ apiKey: API_KEY, env: { LZP_LIVE_AI: '1' } }),
    ).not.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('needs a key', () => {
    const { stub } = stubbedBatchesApi(succeeded);
    expect(() => anthropicBatchProvider({ apiKey: ' ', env: {}, fetch: stub })).toThrow(/API key/);
  });
});
