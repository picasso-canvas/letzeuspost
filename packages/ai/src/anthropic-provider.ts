import type { AiProvider } from './provider.ts';

export const LIVE_AI_FLAG = 'LZP_LIVE_AI';

export interface AnthropicProviderOptions {
  readonly apiKey: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function anthropicProvider(_options: AnthropicProviderOptions): AiProvider {
  return { complete: () => Promise.reject(new Error('not built yet')) };
}
