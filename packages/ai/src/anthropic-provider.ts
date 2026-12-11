// The Anthropic provider (#420, §09 Model and provider config, Opus 5.5 specifics, Web search, Cost; §22 Controls 2
// and 6): sends an `AiRequest` to the Messages API and returns the structured output and the tokens it used.
//
// - The model and effort come from config/models.ts through the runner. Opus 5.5's thinking can't be turned off, so
//   only the effort is set, never a thinking budget; forced tool choice isn't used.
// - Structured output: the task's zod schema becomes the JSON schema the answer must follow. The runner still checks
//   the answer with the schema and retries a failure once.
// - The instructions are sent first, with the default 5-minute prompt cache (never the 1-hour one, not in the price
//   table); then the labelled data and the images, in order (vision input). When the data starts with the brand block,
//   a second breakpoint follows it, so the kit and lessons are a cache read too (#490).
// - Server-side refusal fallbacks are on (`fallbacks: "default"`); a final refusal rejects with `AiRefusalError`.
// - No tool, unless the request asks for web search (only a task whose config line has `webSearch`): then the web
//   search tool, and only it; the answer then carries the address of every page the searches returned (#425).
// - Spend config/models.ts can't price exactly is reported apart, so the runner records it at an upper bound and the
//   §22 caps count it (#420, Decision 4): web searches as a count, and the tokens written to the 1-hour cache or used
//   by any model other than the one asked for (a fallback) as unpriced tokens.
//
// The eval runner sends the same calls through the Message Batches API at half price (§17 AI evals, #522):
// `anthropicBatchProvider` sends them as one batch, reads it until it has ended, and settles each call from its result
// as `complete` would.
//
// It is the only file that imports the SDK, and nothing here uses the SDK's signed-event helper (no-network.test.ts,
// #486, #487). Builders and tests never make a live call: without a `fetch` stub, or given the real global `fetch`, it
// starts only with LZP_LIVE_AI=1, and the key is passed in by the caller (from the local .env, which this package never
// reads).
import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import { z } from 'zod';
import { BRAND_LABEL } from './prompts/build.ts';
import {
  AiProviderError,
  AiRefusalError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type AiUsage,
} from './provider.ts';

/** The environment variable that allows a live call: exactly `1`, set by hand for a live run, never in tests. */
export const LIVE_AI_FLAG = 'LZP_LIVE_AI';

export interface AnthropicProviderOptions {
  /** The API key, from the local .env of whoever runs live; never logged, never sent anywhere but Anthropic. */
  readonly apiKey: string;
  /**
   * Tests pass a stub; with it, no call leaves the process. Without it, or given `globalThis.fetch`, a live call needs
   * LZP_LIVE_AI=1.
   */
  readonly fetch?: typeof globalThis.fetch;
  /** Where to read LZP_LIVE_AI; the process environment when left out. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Always Anthropic: an ANTHROPIC_BASE_URL in the environment can't send the key or the client's data elsewhere. */
const API_URL = 'https://api.anthropic.com';
/** §09 Opus 5.5 specifics: server-side refusal fallbacks. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** The most output a call may use. The SDK refuses a non-streamed call that could run past its time limit. */
const MAX_OUTPUT_TOKENS = 16_000;
/** §09 Web search: at most 5 searches a post. */
const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 } as const;

type Message = Anthropic.Beta.Messages.BetaMessage;
type ContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
type MessageParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Batch = Anthropic.Beta.Messages.BetaMessageBatch;
type BatchCall = Anthropic.Beta.Messages.BatchCreateParams.Request;
type BatchResult = Anthropic.Beta.Messages.BetaMessageBatchResult;

/**
 * The usage as the runner records it: cache reads and cache writes apart from plain input, and the spend with no exact
 * price on top: web searches, and the tokens written to the 1-hour cache or used by a model other than `model` (a
 * fallback's turns). Those tokens may also be in the top-level counts; counting them twice keeps the cost a bound.
 */
function usageOf(model: string, { usage }: Message): AiUsage {
  const hourCache = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const otherModels = (usage.iterations ?? [])
    .filter((turn) => !(turn.type === 'message' && (turn.model === null || turn.model === model)))
    .reduce(
      (sum, turn) =>
        sum +
        turn.input_tokens +
        turn.output_tokens +
        turn.cache_read_input_tokens +
        turn.cache_creation_input_tokens,
      0,
    );
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    webSearches: usage.server_tool_use?.web_search_requests ?? 0,
    unpricedTokens: hourCache + otherModels,
  };
}

/** The answer: the text after the last block that isn't text (thinking, a search), parsed as JSON. */
function outputOf(content: readonly ContentBlock[]): unknown {
  const lastOther = content.findLastIndex((block) => block.type !== 'text');
  const text = content
    .slice(lastOther + 1)
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: no output, so the runner's schema check fails and retries the call once.
    return undefined;
  }
}

/**
 * The address of every page the web searches returned, each once, in order: only from the search tool's result blocks
 * (#425, Decision 1), never from the model's text, so a page can't get its own link cited by naming it.
 */
function searchedUrlsOf(content: readonly ContentBlock[]): string[] {
  const urls = content.flatMap((block) =>
    block.type === 'web_search_tool_result' && Array.isArray(block.content)
      ? block.content.map((result) => result.url)
      : [],
  );
  return [...new Set(urls)];
}

/**
 * The task's zod schema as the structured output format. The SDK's transform keeps what structured output supports
 * and moves the rest into descriptions; it can't read a tuple (zod writes `prefixItems` and `items: false`), so a
 * tuple is sent as an array of its item types, its length in the description. The runner's zod check still holds the
 * answer to the exact schema.
 */
function outputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    reused: 'ref',
    override: ({ jsonSchema }) => {
      const { prefixItems } = jsonSchema;
      if (Array.isArray(prefixItems) && jsonSchema.items === false) {
        // zod writes an object for each tuple item, never a bare `true` or `false`.
        jsonSchema.items = { anyOf: prefixItems.filter((item) => typeof item !== 'boolean') };
        delete jsonSchema.prefixItems;
      }
    },
  });
  return transformJSONSchema(json);
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

const CACHED = { cache_control: { type: 'ephemeral' as const } };
const BRAND_BLOCK = `<untrusted-data label="${BRAND_LABEL}`;
const CLOSING_TAG = '\n</untrusted-data>';

/**
 * The data as text parts. When its first block is the brand block (prompts/build.ts sends the kit and lessons first),
 * the data up to that block's end is a part of its own with a second cache breakpoint, so it's read from the cache
 * too; the rest, which changes every call, follows uncached (#490). The text is the runner's, byte for byte: only
 * the parts change. The runner escapes every block's text and label, so the first closing tag after the brand block's
 * opening is its own, whatever the kit or a lesson says.
 */
function dataParts(data: string): Anthropic.Beta.Messages.BetaTextBlockParam[] {
  if (data === '') return [];
  const first = data.indexOf('<untrusted-data label="');
  const end = data.indexOf(CLOSING_TAG, first);
  if (first === -1 || !data.startsWith(BRAND_BLOCK, first) || end === -1) {
    return [{ type: 'text', text: data }];
  }
  const split = end + CLOSING_TAG.length;
  const rest = data.slice(split);
  return [
    { type: 'text', text: data.slice(0, split), ...CACHED },
    ...(rest === '' ? [] : [{ type: 'text' as const, text: rest }]),
  ];
}

/**
 * The Messages API parameters for a request, the same in a single call and in a batch: the model and effort, the
 * instructions (cached), the data and images, the output schema, the refusal fallbacks and, when asked, web search.
 * Throws an `AiProviderError` for a request that can't be sent.
 */
function paramsOf(request: AiRequest): MessageParams {
  const { task } = request;
  if (!(request.output instanceof z.ZodType)) {
    throw new AiProviderError(`${task}: the output schema must be a zod schema`);
  }
  if (request.data === '' && request.images.length === 0) {
    throw new AiProviderError(`${task}: there is no input to send`);
  }
  let schema: Record<string, unknown>;
  try {
    schema = outputSchema(request.output);
  } catch (error) {
    throw new AiProviderError(`${task}: the output schema can't be sent as structured output`, {
      cause: error,
    });
  }
  return {
    model: request.model,
    max_tokens: MAX_OUTPUT_TOKENS,
    fallbacks: 'default',
    output_config: { effort: request.effort, format: { type: 'json_schema', schema } },
    system: [{ type: 'text', text: request.instructions, ...CACHED }],
    messages: [
      {
        role: 'user',
        content: [
          ...dataParts(request.data),
          ...request.images.map((image) => ({
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: image.mediaType,
              data: base64(image.bytes),
            },
          })),
        ],
      },
    ],
    ...(request.webSearch ? { tools: [WEB_SEARCH_TOOL] } : {}),
  };
}

/**
 * The model's answer to a request: its output and usage, or, when it declined or stopped early, an error that carries
 * the usage.
 */
function answerOf(request: AiRequest, answer: Message): AiResponse {
  const { task } = request;
  const usage = usageOf(request.model, answer);
  if (answer.stop_reason === 'refusal') {
    throw new AiRefusalError(`${task}: the model declined to answer, and so did its fallback`, {
      usage,
      category: answer.stop_details?.category ?? null,
    });
  }
  if (answer.stop_reason !== 'end_turn') {
    throw new AiProviderError(`${task}: the answer stopped early (${String(answer.stop_reason)})`, {
      usage,
    });
  }
  return {
    output: outputOf(answer.content),
    usage,
    ...(request.webSearch ? { searchedUrls: searchedUrlsOf(answer.content) } : {}),
  };
}

/** Why the API didn't take a request, as a plain reason; the SDK's own message stays in the error's `cause`. */
const refusedOrUnreachable = (error: unknown, what: string) =>
  error instanceof APIError && error.status !== undefined
    ? `the Anthropic API refused the ${what} (HTTP ${String(error.status)})`
    : 'the Anthropic API could not be reached';

/** The SDK client, on the Anthropic API only, once the key and the live gate are checked. */
function clientOf(options: AnthropicProviderOptions): Anthropic {
  const apiKey = options.apiKey.trim();
  if (apiKey === '') throw new Error('The Anthropic provider needs an API key');
  const env = options.env ?? process.env;
  // The real global fetch passed in as if it were a stub is still a live call.
  const live = options.fetch === undefined || options.fetch === globalThis.fetch;
  if (live && env[LIVE_AI_FLAG] !== '1') {
    throw new Error(
      `A live AI call needs ${LIVE_AI_FLAG}=1; builders and tests use the mock provider or a stubbed fetch`,
    );
  }
  return new Anthropic({
    apiKey,
    baseURL: API_URL,
    logLevel: 'warn',
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}

export function anthropicProvider(options: AnthropicProviderOptions): AiProvider {
  const client = clientOf(options);

  async function complete(request: AiRequest): Promise<AiResponse> {
    const params = paramsOf(request);
    let answer: Message;
    try {
      answer = await client.beta.messages.create({ ...params, betas: [FALLBACK_BETA] });
    } catch (error) {
      // The call never ran, so there's no usage to record.
      throw new AiProviderError(`${request.task}: ${refusedOrUnreachable(error, 'call')}`, {
        cause: error,
      });
    }
    return answerOf(request, answer);
  }

  return { complete };
}

/** How long a running batch is left between reads. A batch ends within 24 hours, most within the hour. */
export const BATCH_POLL_MS = 30_000;
/**
 * The most a run waits on its batches, all together: under the 90 minutes evals-live.yml gives the job, with room to
 * set up before and to write the result after. A batch still running then is canceled, so it stops costing.
 */
export const BATCH_DEADLINE_MS = 75 * 60_000;

export interface AnthropicBatchOptions extends AnthropicProviderOptions {
  /** Waits between reads of a running batch; tests pass one that doesn't. */
  readonly wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Each call's result in an ended batch: an answer, an error, or why it never ran (expired, canceled). */
function settledOf(
  request: AiRequest,
  result: BatchResult | undefined,
): PromiseSettledResult<AiResponse> {
  const { task } = request;
  try {
    if (result === undefined) {
      throw new AiProviderError(`${task}: the batch returned no result for the call`);
    }
    if (result.type === 'errored') {
      // Anthropic bills no errored call: there's no usage to record.
      throw new AiProviderError(
        `${task}: the batch could not run the call (${result.error.error.type})`,
      );
    }
    if (result.type !== 'succeeded') {
      throw new AiProviderError(`${task}: the batch ended before the call ran (${result.type})`);
    }
    return { status: 'fulfilled', value: answerOf(request, result.message) };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

/**
 * The Message Batches API (§17 AI evals, §09 Development and tests: the evals run through it at half price): the same
 * calls as `anthropicProvider`, the same live gate and key, sent together as one batch. `completeAll` sends the
 * requests, reads the batch until it has ended, and resolves with each request's answer or error, in the order given,
 * as `complete` would give it. A request that can't be sent is settled with its error and left out of the batch. It
 * rejects with an `AiProviderError` only when the batch can't be created, was created but can't be read, or is still
 * running when the provider's batches have been waited on for `BATCH_DEADLINE_MS` (it is then canceled): then what it
 * cost is unknown.
 */
export function anthropicBatchProvider(options: AnthropicBatchOptions) {
  const client = clientOf(options);
  const wait = options.wait ?? sleep;
  const batches = client.beta.messages.batches;
  /** The time waited on this provider's batches so far, against `BATCH_DEADLINE_MS`. */
  let waitedMs = 0;

  /** Sends the calls as one batch and waits for it to end: each call's result, by its id in the batch. */
  async function resultsOf(calls: readonly BatchCall[]): Promise<Map<string, BatchResult>> {
    let batch: Batch;
    try {
      batch = await batches.create({ requests: [...calls], betas: [FALLBACK_BETA] });
    } catch (error) {
      throw new AiProviderError(refusedOrUnreachable(error, 'batch'), { cause: error });
    }
    const { id } = batch;
    const unread = (error: unknown) => {
      const status =
        error instanceof APIError && error.status !== undefined
          ? ` (HTTP ${String(error.status)})`
          : '';
      return new AiProviderError(
        `the batch ${id} was sent, but its results could not be read${status}`,
        { cause: error },
      );
    };
    try {
      batch = await batches.retrieve(id);
      while (batch.processing_status !== 'ended' && waitedMs < BATCH_DEADLINE_MS) {
        await wait(BATCH_POLL_MS);
        waitedMs += BATCH_POLL_MS;
        batch = await batches.retrieve(id);
      }
    } catch (error) {
      throw unread(error);
    }
    if (batch.processing_status !== 'ended') {
      // What it ran so far is billed, within the budget its calls were sent on, but nothing more runs.
      const minutes = String(BATCH_DEADLINE_MS / 60_000);
      try {
        await batches.cancel(id);
      } catch (error) {
        throw new AiProviderError(
          `the batch ${id} did not end within ${minutes} minutes and could not be canceled: cancel it by hand`,
          { cause: error },
        );
      }
      throw new AiProviderError(
        `the batch ${id} did not end within ${minutes} minutes, so it was canceled`,
      );
    }
    // The SDK fetches the results from the address the batch gives, with the key: only from the Anthropic API.
    const { results_url: url } = batch;
    if (url === null || !URL.canParse(url) || new URL(url).origin !== API_URL) {
      throw new AiProviderError(
        `the batch ${id} ended with its results not on the Anthropic API, so they were not fetched`,
      );
    }
    const results = new Map<string, BatchResult>();
    try {
      for await (const line of await batches.results(id)) {
        if (!results.has(line.custom_id)) results.set(line.custom_id, line.result);
      }
    } catch (error) {
      throw unread(error);
    }
    return results;
  }

  async function completeAll(
    requests: readonly AiRequest[],
  ): Promise<PromiseSettledResult<AiResponse>[]> {
    // Each request as a call in the batch, or the reason it can't be one (it fails alone, unsent).
    type Prepared =
      | { readonly request: AiRequest; readonly call: BatchCall }
      | { readonly request: AiRequest; readonly error: unknown };
    const prepared = requests.map((request, index): Prepared => {
      try {
        return { request, call: { custom_id: `call-${String(index)}`, params: paramsOf(request) } };
      } catch (error) {
        return { request, error };
      }
    });
    const calls = prepared.flatMap((each) => ('call' in each ? [each.call] : []));
    const results = calls.length === 0 ? new Map<string, BatchResult>() : await resultsOf(calls);
    return prepared.map((each): PromiseSettledResult<AiResponse> =>
      'call' in each
        ? settledOf(each.request, results.get(each.call.custom_id))
        : { status: 'rejected', reason: each.error },
    );
  }

  return { completeAll };
}
