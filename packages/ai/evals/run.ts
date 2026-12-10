export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly fetch?: typeof globalThis.fetch;
  readonly suitesDir?: string;
}

export function main(_args: readonly string[], _io: CliIo): Promise<number> {
  return Promise.reject(new Error('not built yet'));
}
