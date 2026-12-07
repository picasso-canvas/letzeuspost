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

export function anthropicProvider(options: AnthropicProviderOptions): AiProvider {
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
  const client = new Anthropic({
    apiKey,
    baseURL: API_URL,
    logLevel: 'warn',
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  async function complete(request: AiRequest): Promise<AiResponse> {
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

    let answer: Message;
    try {
      answer = await client.beta.messages.create({
        model: request.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        betas: [FALLBACK_BETA],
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
      });
    } catch (error) {
      // The call never ran, so there's no usage to record. The SDK's error message stays in `cause`, out of the
      // plain reason.
      const reason =
        error instanceof APIError && error.status !== undefined
          ? `the Anthropic API refused the call (HTTP ${String(error.status)})`
          : 'the Anthropic API could not be reached';
      throw new AiProviderError(`${task}: ${reason}`, { cause: error });
    }

    const usage = usageOf(request.model, answer);
    if (answer.stop_reason === 'refusal') {
      throw new AiRefusalError(`${task}: the model declined to answer, and so did its fallback`, {
        usage,
        category: answer.stop_details?.category ?? null,
      });
    }
    if (answer.stop_reason !== 'end_turn') {
      throw new AiProviderError(
        `${task}: the answer stopped early (${String(answer.stop_reason)})`,
        { usage },
      );
    }
    return {
      output: outputOf(answer.content),
      usage,
      ...(request.webSearch ? { searchedUrls: searchedUrlsOf(answer.content) } : {}),
    };
  }

  return { complete };
}
