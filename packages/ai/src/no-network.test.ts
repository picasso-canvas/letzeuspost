// No network call in builder code paths (#404, §09 Development and tests: "builders never call the live API"; §20).
// Two checks: running tasks on the mock (an answer, a retried answer, a refused answer, a missing recording) opens no
// connection of any kind; and no file in @lzp/ai's source reaches for the network at all (the Anthropic provider is a
// later task, so nothing here may import an HTTP client or the Anthropic SDK yet).
import dns from 'node:dns';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { join, relative } from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageRefSchema } from '../../core/src/index.ts';
import { MissingFixtureError, mockProvider } from './mock-provider.ts';
import { AiOutputError, createRunner, type TaskDefinition } from './runner.ts';

const scope = {
  workspaceId: '019ab8c2-7f00-7000-8000-000000000001',
  brandId: '019ab8c2-7f00-7000-8000-0000000000b1',
};
const pickPhoto: TaskDefinition<{ asset: string }> = {
  name: 'pickImages',
  promptVersion: 1,
  instructions: 'Choose the library photo that fits the slide best.',
  output: ImageRefSchema,
};
const usage = { inputTokens: 100, outputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0 };

describe('running tasks on the mock', () => {
  const attempts: string[] = [];
  const refuse = (way: string) => () => {
    attempts.push(way);
    throw new Error(`a network call (${way}) in a builder code path`);
  };

  beforeEach(() => {
    attempts.length = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(refuse('fetch'));
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(refuse('net.Socket.connect'));
    vi.spyOn(net, 'createConnection').mockImplementation(refuse('net.createConnection'));
    vi.spyOn(tls, 'connect').mockImplementation(refuse('tls.connect'));
    vi.spyOn(http, 'request').mockImplementation(refuse('http.request'));
    vi.spyOn(https, 'request').mockImplementation(refuse('https.request'));
    vi.spyOn(dns, 'lookup').mockImplementation(refuse('dns.lookup'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens no connection: an answer, a retried answer, a refused answer and a missing recording', async () => {
    const mock = mockProvider([
      {
        task: 'pickImages',
        promptVersion: 1,
        responses: [
          { output: { asset: 'golpo-latte' }, usage },
          { output: {}, usage },
          { output: { asset: 'ok' }, usage },
          { output: {}, usage },
          { output: {}, usage },
        ],
      },
    ]);
    const { runTask } = createRunner({
      providers: { anthropic: mock },
      recordUsage: () => Promise.resolve(),
    });
    const data = [{ label: 'slide text', text: 'Visit https://example.com today' }];

    await expect(runTask(pickPhoto, { scope, data })).resolves.toEqual({ asset: 'golpo-latte' });
    await expect(runTask(pickPhoto, { scope, data })).resolves.toEqual({ asset: 'ok' });
    await expect(runTask(pickPhoto, { scope, data })).rejects.toThrow(AiOutputError);
    await expect(runTask({ ...pickPhoto, promptVersion: 2 }, { scope, data })).rejects.toThrow(
      MissingFixtureError,
    );
    expect(mock.calls).toHaveLength(6);
    expect(attempts).toEqual([]);
  });
});

describe('@lzp/ai source', () => {
  const root = import.meta.dirname;
  const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('no-network.test.ts'))
    .map((file) => ({
      file: relative(root, join(root, file)),
      text: readFileSync(join(root, file), 'utf8'),
    }));

  const network = [
    /\bfrom\s+['"](node:)?(http|https|http2|net|tls|dns|dgram)(\/[^'"]*)?['"]/,
    /\bimport\(\s*['"](node:)?(http|https|http2|net|tls|dns|dgram)(\/[^'"]*)?['"]/,
    /\brequire\(\s*['"](node:)?(http|https|http2|net|tls|dns|dgram)(\/[^'"]*)?['"]/,
    /['"](undici|axios|got|node-fetch|ky|ws)['"]/,
    /['"]@anthropic-ai\//,
    /\bfetch\s*\(/,
    /\bnew\s+(WebSocket|XMLHttpRequest|EventSource)\b/,
  ];

  it('has files to check', () => {
    expect(sources.map(({ file }) => file)).toEqual(
      expect.arrayContaining(['index.ts', 'mock-provider.ts', 'provider.ts', 'runner.ts']),
    );
  });

  it('imports no HTTP client, socket, DNS or Anthropic SDK, and calls no fetch', () => {
    const found = sources.flatMap(({ file, text }) =>
      network
        .filter((pattern) => pattern.test(text))
        .map((pattern) => `${file}: ${String(pattern)}`),
    );
    expect(found).toEqual([]);
  });
});
