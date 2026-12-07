// The provider interface (#404, §09 Model and provider config: "the code talks to a provider interface, so another
// provider can be added later without touching the pipeline"). The runner (./runner.ts) builds an `AiRequest` from
// config/models.ts and the task; a provider sends it to a model and returns the structured output and the tokens it
// used. Builders and tests use the mock (./mock-provider.ts); the app uses the Anthropic provider
// (./anthropic-provider.ts, #420), which makes a live call only with LZP_LIVE_AI=1.
import type { AiTask } from '../../../config/models.ts';

export type { AiTask };

/** How hard the model thinks (§09: set explicitly on every task, since Opus 5.5's thinking can't be turned off). */
export type Effort = 'low' | 'medium' | 'high';

/**
 * What a task's output must pass. A zod schema is one: the task passes its own (one schema per thing, §13), as the app
 * passes `BrandKitSchema` to @lzp/db's `brandKits`. A provider that asks for structured output turns it into the
 * model's output format.
 */
export interface OutputSchema<Output> {
  safeParse: (
    value: unknown,
  ) => { success: true; data: Output } | { success: false; error: { message: string } };
}

/** Image types a model can read (vision input). */
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** An image the model reads (vision input): a logo, a post screenshot, a rendered slide. */
export interface AiImage {
  readonly mediaType: ImageType;
  readonly bytes: Uint8Array;
}

/** One call to a model, built by the runner. */
export interface AiRequest {
  readonly task: AiTask;
  readonly promptVersion: number;
  /** From config/models.ts: the model id as Anthropic publishes it, and the effort. */
  readonly model: string;
  readonly effort: Effort;
  /** The stable part, the same on every call of the task's prompt version (so it can be cached, §09). */
  readonly instructions: string;
  /**
   * The untrusted inputs, every one wrapped and labelled as data (§22 Controls 1), images included by number. A
   * provider sends it after the instructions, as it is.
   */
  readonly data: string;
  /** The images the data names, in order: image 1 is the first. */
  readonly images: readonly AiImage[];
  /** The output's shape (structured output, §09: every task returns structured output). */
  readonly output: OutputSchema<unknown>;
  /**
   * Whether the model may search the web (§09 Web search: fact, stat and photo-card posts only). The runner sets it
   * only for a task whose config/models.ts line has `webSearch`, when the task's input asks for it.
   */
  readonly webSearch: boolean;
}

/**
 * What a call used, as the provider counts it: cached tokens are the ones read from the prompt cache, cache-write
 * tokens the ones written to it (priced apart from plain input, so a provider reports them apart too).
 *
 * Spend config/models.ts can't price exactly is reported on top (#420, Decision 4): `webSearches` are priced per
 * search, and `unpricedTokens` (tokens written to the 1-hour cache, a fallback model's tokens) at the highest token
 * price in the table, an upper bound, so the §22 caps still count them. Both are 0 when left out.
 */
export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly webSearches?: number;
  readonly unpricedTokens?: number;
}

/** A model's answer: its structured output (not yet checked) and the tokens it used. */
export interface AiResponse {
  readonly output: unknown;
  readonly usage: AiUsage;
  /**
   * On a call that could search the web: the address of every page its searches returned, each once, as the search
   * tool gave them, never as the model wrote them (#425, Decision 1). A task checks the sources it cites against them.
   */
  readonly searchedUrls?: readonly string[];
}

/**
 * A call the provider couldn't complete. When the model ran before it failed (a final refusal, §22 Controls 6), the
 * provider gives what it used as `usage`, and the runner records it before passing the error on: it cost tokens.
 */
export class AiProviderError extends Error {
  override readonly name: string = 'AiProviderError';
  readonly usage: AiUsage | undefined;

  constructor(message: string, options: { usage?: AiUsage; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.usage = options.usage;
  }
}

/**
 * A final refusal (§22 Controls 6): the model declined, and so did the fallback the provider asked for. Its message is
 * a plain reason the post can be marked failed with; `category` is the provider's policy category, when it gives one.
 * `usage` is what both models used, the fallback's tokens as `unpricedTokens`, so the runner records it.
 */
export class AiRefusalError extends AiProviderError {
  override readonly name = 'AiRefusalError';
  readonly category: string | null;

  constructor(message: string, options: { usage: AiUsage; category: string | null }) {
    super(message, { usage: options.usage });
    this.category = options.category;
  }
}

export interface AiProvider {
  /** Resolves with the answer, or rejects; with an `AiProviderError` carrying `usage` if the model ran. */
  complete: (request: AiRequest) => Promise<AiResponse>;
}
