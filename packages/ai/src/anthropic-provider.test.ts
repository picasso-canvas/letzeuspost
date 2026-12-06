// The Anthropic provider (#420, §09 Model and provider config, Opus 5.5 specifics, Web search, Cost; §22 Controls 2
// and 6), tested only against stubbed HTTP: every call goes to the `fetch` the test passes the SDK, and the global
// `fetch` throws if anything reaches for it. Without a stub, the provider refuses to start unless `LZP_LIVE_AI=1`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageRefSchema } from '../../core/src/index.ts';
import { anthropicProvider, LIVE_AI_FLAG } from './anthropic-provider.ts';
import { AiProviderError, AiRefusalError, type AiRequest } from './provider.ts';
import { AiOutputError, createRunner, type TaskDefinition } from './runner.ts';
import { brandProfileTask } from './tasks/brand-profile.ts';
import { extractSourceTask } from './tasks/extract-source.ts';
import { tagAsset } from './tasks/tag-asset.ts';

const API_KEY = 'sk-ant-test-not-a-real-key';

/** A pickImages call as the runner builds it: a photo for a slide, with one image the model reads. */
function request(overrides: Partial<AiRequest> = {}): AiRequest {
  return {
    task: 'pickImages',
    promptVersion: 3,
    model: 'claude-opus-5-5',
    effort: 'low',
    instructions: 'Choose the library photo that fits the slide best.',
    data: '<untrusted-data label="slide">\nপিঠা উৎসব\n</untrusted-data>',
    images: [{ mediaType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }],
    output: ImageRefSchema,
    webSearch: false,
    ...overrides,
  };
}

interface ApiUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_creation: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null;
  server_tool_use: { web_search_requests: number; web_fetch_requests: number } | null;
  iterations: { type: string; model?: string }[] | null;
}

const apiUsage = (overrides: Partial<ApiUsage> = {}): ApiUsage => ({
  input_tokens: 1_200,
  output_tokens: 800,
  cache_read_input_tokens: 9_000,
  cache_creation_input_tokens: 300,
  cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 0 },
  server_tool_use: null,
  iterations: null,
  ...overrides,
});

/** A Messages API answer, as Anthropic sends it. */
function message({
  content = [{ type: 'text', text: JSON.stringify({ asset: 'golpo-latte' }) }],
  stopReason = 'end_turn',
  stopDetails = null,
  usage = apiUsage(),
}: {
  content?: Record<string, unknown>[];
  stopReason?: string;
  stopDetails?: Record<string, unknown> | null;
  usage?: ApiUsage;
} = {}) {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: stopDetails,
    container: null,
    context_management: null,
    diagnostics: null,
    usage,
  };
}

interface SentCall {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A stubbed `fetch` that answers every call with `status` and `body`, and keeps what was sent. */
function stubbedHttp(body: unknown, status = 200) {
  const sent: SentCall[] = [];
  const stub = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const text = typeof init?.body === 'string' ? init.body : '{}';
    sent.push({
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(text) as Record<string, unknown>,
    });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'request-id': 'req_01' },
      }),
    );
  });
  return { fetch: stub as unknown as typeof globalThis.fetch, sent };
}

const providerOn = (body: unknown, status = 200) => {
  const http = stubbedHttp(body, status);
  return { provider: anthropicProvider({ apiKey: API_KEY, fetch: http.fetch }), sent: http.sent };
};

const onlyCall = (sent: SentCall[]): SentCall => {
  expect(sent).toHaveLength(1);
  const [call] = sent;
  if (call === undefined) throw new Error('no call was sent');
  return call;
};

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('a live network call in a test');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('anthropicProvider: the request', () => {
  it('asks the config’s model with its effort, structured output from the zod schema and the default refusal fallbacks', async () => {
    const { provider, sent } = providerOn(message());
    await provider.complete(request({ effort: 'medium' }));
    const { url, headers, body } = onlyCall(sent);

    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(body['model']).toBe('claude-opus-5-5');
    // Opus 5.5's thinking can't be turned off: the effort is what's set, never a thinking budget.
    expect(body['thinking']).toBeUndefined();
    expect(body['output_config']).toEqual({
      effort: 'medium',
      format: {
        type: 'json_schema',
        schema: expect.objectContaining({
          type: 'object',
          properties: expect.objectContaining({ asset: expect.any(Object) as unknown }) as unknown,
        }) as unknown,
      },
    });
    // §09: server-side refusal fallbacks are on; forced tool choice isn't used.
    expect(body['fallbacks']).toBe('default');
    expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(body['tool_choice']).toBeUndefined();
    expect(body['max_tokens']).toBeGreaterThan(0);
  });

  it('sends the instructions first, cached with the default 5-minute cache, then the data and the images in order (vision)', async () => {
    const { provider, sent } = providerOn(message());
    const second = { mediaType: 'image/jpeg' as const, bytes: new Uint8Array([255, 216, 255]) };
    const first = request().images[0];
    if (first === undefined) throw new Error('the request has no image');
    await provider.complete(request({ images: [first, second] }));
    const { body } = onlyCall(sent);

    expect(body['system']).toEqual([
      {
        type: 'text',
        text: 'Choose the library photo that fits the slide best.',
        cache_control: { type: 'ephemeral' },
      },
    ]);
    expect(body['messages']).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '<untrusted-data label="slide">\nপিঠা উৎসব\n</untrusted-data>' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
          },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } },
        ],
      },
    ]);
    // Never the 1-hour cache, which costs more and has no price in config/models.ts.
    expect(JSON.stringify(body)).not.toContain('"ttl"');
  });

  it('sends no tool at all unless the request asks for web search (§22 Controls 2: no acting tools)', async () => {
    const { provider, sent } = providerOn(message());
    await provider.complete(request());
    expect(onlyCall(sent).body['tools']).toBeUndefined();
  });

  it('adds only the web search tool, at most 5 searches, when the request asks for it (§09 Web search)', async () => {
    const { provider, sent } = providerOn(message());
    await provider.complete(request({ task: 'writePost', effort: 'high', webSearch: true }));
    expect(onlyCall(sent).body['tools']).toEqual([
      { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
    ]);
  });

  it('sends the key only in the authorization header, and to Anthropic even when ANTHROPIC_BASE_URL says otherwise', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://attacker.example');
    const { provider, sent } = providerOn(message());
    await provider.complete(request());
    const { url, headers, body } = onlyCall(sent);
    expect(url.startsWith('https://api.anthropic.com/')).toBe(true);
    // SDK 1.16.0 sends an API key as a bearer token.
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('x-api-key')).toBeNull();
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it('turns each task’s own output schema into the structured output format', async () => {
    for (const task of [tagAsset, extractSourceTask, brandProfileTask]) {
      const { provider, sent } = providerOn(message());
      await provider.complete(request({ task: task.name, output: task.output }));
      const format = (onlyCall(sent).body['output_config'] as { format: unknown }).format;
      expect(format, task.name).toMatchObject({
        type: 'json_schema',
        schema: { type: 'object', properties: expect.any(Object) as unknown },
      });
    }
  });

  it('sends a tuple (an image crop) as an array of its item types; the runner’s schema check keeps its length', async () => {
    const { provider, sent } = providerOn(message());
    await provider.complete(request());
    const { format } = onlyCall(sent).body['output_config'] as {
      format: { schema: { properties: Record<string, unknown> } };
    };
    const integer = expect.objectContaining({ type: 'integer' }) as unknown;
    expect(format.schema.properties['crop']).toMatchObject({
      type: 'array',
      items: { anyOf: [integer, integer, integer, integer] },
    });
    expect(JSON.stringify(format.schema)).not.toContain('prefixItems');
  });

  it('refuses an output schema that isn’t zod, before any call', async () => {
    const { provider, sent } = providerOn(message());
    const notZod = { safeParse: (value: unknown) => ({ success: true as const, data: value }) };
    await expect(provider.complete(request({ output: notZod }))).rejects.toThrow(AiProviderError);
    expect(sent).toEqual([]);
  });

  it('refuses a call with no data and no image, before any call', async () => {
    const { provider, sent } = providerOn(message());
    await expect(provider.complete(request({ data: '', images: [] }))).rejects.toThrow(
      'pickImages: there is no input to send',
    );
    expect(sent).toEqual([]);
  });
});

describe('anthropicProvider: the answer', () => {
  it('returns the structured output and the usage, cache reads and writes counted apart', async () => {
    const { provider } = providerOn(message());
    expect(await provider.complete(request())).toEqual({
      output: { asset: 'golpo-latte' },
      usage: { inputTokens: 1_200, outputTokens: 800, cachedTokens: 9_000, cacheWriteTokens: 300 },
    });
  });

  it('reads the answer after any thinking and web search blocks, and counts missing cache fields as 0', async () => {
    const answer = { asset: 'ইলিশ-থালা', focus: 'center' };
    const { provider } = providerOn(
      message({
        content: [
          { type: 'thinking', thinking: 'The ilish photo fits.', signature: 'sig' },
          { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
          { type: 'text', text: JSON.stringify(answer) },
        ],
        usage: apiUsage({
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
          cache_creation: null,
        }),
      }),
    );
    expect(await provider.complete(request())).toEqual({
      output: answer,
      usage: { inputTokens: 1_200, outputTokens: 800, cachedTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it('gives no output for an answer that isn’t JSON, so the runner’s schema check retries it', async () => {
    const { provider } = providerOn(
      message({ content: [{ type: 'text', text: 'Sorry, here is my answer: golpo-latte' }] }),
    );
    expect((await provider.complete(request())).output).toBeUndefined();
  });

  it('rejects a final refusal with a typed refusal that carries the usage and a plain reason (§22 Controls 6)', async () => {
    const { provider } = providerOn(
      message({
        content: [],
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: 'general_harms', explanation: 'policy' },
        usage: apiUsage({ output_tokens: 12, cache_creation_input_tokens: 0 }),
      }),
    );
    const refusal = provider.complete(request());
    await expect(refusal).rejects.toBeInstanceOf(AiRefusalError);
    await expect(refusal).rejects.toMatchObject({
      message: 'pickImages: the model declined to answer, and so did its fallback',
      category: 'general_harms',
      usage: { inputTokens: 1_200, outputTokens: 12, cachedTokens: 9_000, cacheWriteTokens: 0 },
    });
  });

  it('keeps a final refusal typed when a fallback model declined too, but gives no usage it can’t price', async () => {
    const { provider } = providerOn(
      message({
        content: [],
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: null, explanation: null },
        usage: apiUsage({
          iterations: [
            { type: 'message', model: 'claude-opus-5-5' },
            { type: 'message', model: 'claude-other-1' },
          ],
        }),
      }),
    );
    const refusal = provider.complete(request());
    await expect(refusal).rejects.toBeInstanceOf(AiRefusalError);
    await expect(refusal).rejects.toMatchObject({
      message: 'pickImages: the model declined to answer, and so did its fallback',
      category: null,
      usage: undefined,
    });
  });

  it('rejects an answer cut off at the token limit, with its usage', async () => {
    const { provider } = providerOn(
      message({ content: [{ type: 'text', text: '{"asset": "gol' }], stopReason: 'max_tokens' }),
    );
    const cut = provider.complete(request());
    await expect(cut).rejects.toThrow('pickImages: the answer stopped early (max_tokens)');
    await expect(cut).rejects.toMatchObject({ usage: { outputTokens: 800 } });
  });

  it('rejects an API error with no usage: the call never ran', async () => {
    const { provider } = providerOn(
      { type: 'error', error: { type: 'invalid_request_error', message: 'bad schema' } },
      400,
    );
    const failed = provider.complete(request());
    await expect(failed).rejects.toThrow(
      'pickImages: the Anthropic API refused the call (HTTP 400)',
    );
    await expect(failed).rejects.toMatchObject({ usage: undefined });
  });

  // Fail closed, as the runner does for unpriced cache writes (#404, Cerberus F1): spend that could be priced too low
  // is never recorded as if it were known.
  it.each([
    [
      'tokens written to the 1-hour cache',
      apiUsage({
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 },
      }),
      'pickImages: 300 tokens were written to the 1-hour cache, which has no price in config/models.ts',
    ],
    [
      'web searches',
      apiUsage({ server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } }),
      'pickImages: 2 web searches have no price in config/models.ts',
    ],
    [
      'an answer from a fallback model',
      apiUsage({ iterations: [{ type: 'message' }, { type: 'fallback_message', model: 'x' }] }),
      'pickImages: a fallback model answered, and its tokens have no price in config/models.ts',
    ],
    [
      'tokens from a fallback model that declined',
      apiUsage({
        iterations: [
          { type: 'message', model: 'claude-opus-5-5' },
          { type: 'message', model: 'claude-other-1' },
        ],
      }),
      'pickImages: claude-other-1 ran as a fallback, and its tokens have no price in config/models.ts',
    ],
  ])('refuses an answer with %s, which it can’t price', async (_, usage, reason) => {
    const { provider } = providerOn(message({ usage }));
    const unpriced = provider.complete(request());
    await expect(unpriced).rejects.toThrow(reason);
    await expect(unpriced).rejects.toMatchObject({ usage: undefined });
  });
});

describe('anthropicProvider: through the runner', () => {
  const pickPhoto: TaskDefinition<{ asset: string }> = {
    name: 'pickImages',
    promptVersion: 3,
    instructions: 'Choose the library photo that fits the slide best.',
    output: ImageRefSchema,
  };
  const scope = {
    workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
    brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
  };
  const data = [{ label: 'slide', text: 'পিঠা উৎসব' }];

  it('retries an answer that fails the schema once, then fails with a plain reason', async () => {
    const http = stubbedHttp(
      message({
        content: [{ type: 'text', text: '{"asset": ""}' }],
        usage: apiUsage({ cache_creation_input_tokens: 0, cache_creation: null }),
      }),
    );
    const rows: unknown[] = [];
    const { runTask } = createRunner({
      providers: { anthropic: anthropicProvider({ apiKey: API_KEY, fetch: http.fetch }) },
      recordUsage: (_ctx, row) => {
        rows.push(row);
        return Promise.resolve();
      },
    });
    const failure = runTask(pickPhoto, { scope, data });
    await expect(failure).rejects.toThrow(AiOutputError);
    await expect(failure).rejects.toThrow(
      'pickImages: the answer did not have the expected shape, twice',
    );
    expect(http.sent).toHaveLength(2);
    expect(rows).toHaveLength(2);
  });

  it('asks for web search only on a task whose config allows it, when its input asks', async () => {
    const http = stubbedHttp(
      message({ usage: apiUsage({ cache_creation_input_tokens: 0, cache_creation: null }) }),
    );
    const { runTask } = createRunner({
      providers: { anthropic: anthropicProvider({ apiKey: API_KEY, fetch: http.fetch }) },
      recordUsage: () => Promise.resolve(),
    });
    const writePost = { ...pickPhoto, name: 'writePost' as const };
    await runTask(writePost, { scope, data, webSearch: true });
    await runTask(writePost, { scope, data });
    expect(http.sent.map(({ body }) => body['tools'])).toEqual([
      [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
      undefined,
    ]);
    await expect(runTask(pickPhoto, { scope, data, webSearch: true })).rejects.toThrow(
      'pickImages: web search is not allowed for this task in config/models.ts',
    );
    expect(http.sent).toHaveLength(2);
  });
});

describe('anthropicProvider: no live call without the explicit flag', () => {
  it(`refuses to start without a stubbed fetch unless ${LIVE_AI_FLAG}=1`, () => {
    for (const env of [
      {},
      { [LIVE_AI_FLAG]: '0' },
      { [LIVE_AI_FLAG]: 'true' },
      { [LIVE_AI_FLAG]: '' },
    ]) {
      expect(() => anthropicProvider({ apiKey: API_KEY, env }), JSON.stringify(env)).toThrow(
        `A live AI call needs ${LIVE_AI_FLAG}=1`,
      );
    }
  });

  it('reads the flag from the process environment when none is passed', () => {
    vi.stubEnv(LIVE_AI_FLAG, '');
    expect(() => anthropicProvider({ apiKey: API_KEY })).toThrow(
      `A live AI call needs ${LIVE_AI_FLAG}=1`,
    );
  });

  it(`starts live only with ${LIVE_AI_FLAG}=1 and a key, and makes no call until asked`, () => {
    expect(() =>
      anthropicProvider({ apiKey: API_KEY, env: { [LIVE_AI_FLAG]: '1' } }),
    ).not.toThrow();
    expect(() => anthropicProvider({ apiKey: ' ', env: { [LIVE_AI_FLAG]: '1' } })).toThrow(
      'The Anthropic provider needs an API key',
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
