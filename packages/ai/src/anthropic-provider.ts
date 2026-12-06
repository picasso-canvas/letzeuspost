// The Anthropic provider (#420, §09 Model and provider config, Opus 5.5 specifics, Web search, Cost; §22 Controls 2
// and 6): sends an `AiRequest` to the Messages API and returns the structured output and the tokens it used.
//
// - The model and effort come from config/models.ts through the runner. Opus 5.5's thinking can't be turned off, so
//   only the effort is set, never a thinking budget; forced tool choice isn't used.
// - Structured output: the task's zod schema becomes the JSON schema the answer must follow. The runner still checks
//   the answer with the schema and retries a failure once.
// - The instructions are sent first, with the default 5-minute prompt cache (never the 1-hour one, which has no price);
//   then the labelled data and the images, in order (vision input).
// - Server-side refusal fallbacks are on (`fallbacks: "default"`); a final refusal rejects with `AiRefusalError`.
// - No tool, unless the request asks for web search (only a task whose config line has `webSearch`): then the web
//   search tool, and only it.
// - Spend it can't price (1-hour cache writes, web searches, tokens from a fallback model) fails closed: the call is
//   rejected with no usage rather than recorded at a cost that could be too low (as the runner does, #404).
//
// It is the only file that imports the SDK, and nothing here uses the SDK's signed-event helper (no-network.test.ts,
// #486, #487). Builders and tests never make a live call: without a `fetch` stub it starts only with LZP_LIVE_AI=1,
// and the key is passed in by the caller (from the local .env, which this package never reads).
import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import { z } from 'zod';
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
  /** Tests pass a stub; with it, no call leaves the process. Without it, a live call needs LZP_LIVE_AI=1. */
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

/** The usage as the runner records it: cache reads and cache writes apart from plain input. */
function usageOf({ usage }: Message): AiUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** Why the answer's spend can't be priced from config/models.ts, or null when it can. */
function unpricedSpend(request: AiRequest, { usage }: Message): string | null {
  const hourCache = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  if (hourCache > 0) {
    return `${String(hourCache)} tokens were written to the 1-hour cache, which has no price in config/models.ts`;
  }
  const searches = usage.server_tool_use?.web_search_requests ?? 0;
  if (searches > 0) return `${String(searches)} web searches have no price in config/models.ts`;
  for (const iteration of usage.iterations ?? []) {
    if (iteration.type === 'fallback_message') {
      return 'a fallback model answered, and its tokens have no price in config/models.ts';
    }
    if (
      iteration.type === 'message' &&
      iteration.model != null &&
      iteration.model !== request.model
    ) {
      return `${iteration.model} ran as a fallback, and its tokens have no price in config/models.ts`;
    }
  }
  return null;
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

export function anthropicProvider(options: AnthropicProviderOptions): AiProvider {
  const apiKey = options.apiKey.trim();
  if (apiKey === '') throw new Error('The Anthropic provider needs an API key');
  const env = options.env ?? process.env;
  if (options.fetch === undefined && env[LIVE_AI_FLAG] !== '1') {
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
        system: [
          { type: 'text', text: request.instructions, cache_control: { type: 'ephemeral' } },
        ],
        messages: [
          {
            role: 'user',
            content: [
              ...(request.data === '' ? [] : [{ type: 'text' as const, text: request.data }]),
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

    const unpriced = unpricedSpend(request, answer);
    const usage = usageOf(answer);
    if (answer.stop_reason === 'refusal') {
      throw new AiRefusalError(`${task}: the model declined to answer, and so did its fallback`, {
        usage: unpriced === null ? usage : undefined,
        category: answer.stop_details?.category ?? null,
      });
    }
    if (unpriced !== null) throw new AiProviderError(`${task}: ${unpriced}`);
    if (answer.stop_reason !== 'end_turn') {
      throw new AiProviderError(
        `${task}: the answer stopped early (${String(answer.stop_reason)})`,
        { usage },
      );
    }
    return { output: outputOf(answer.content), usage };
  }

  return { complete };
}
