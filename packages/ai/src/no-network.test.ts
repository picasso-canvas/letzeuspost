// No network call in builder code paths (#404, §09 Development and tests: "builders never call the live API"; §20).
// The checks: running tasks on the mock (an answer, a retried answer, a refused answer, a missing recording) opens no
// connection of any kind; no file in @lzp/ai's source reaches for the network, except that the Anthropic provider
// (`anthropic-provider.ts`, #420) is the one file that imports the Anthropic SDK; only the provider's own test (on
// stubbed HTTP) imports that file, and no journey does; and nothing mentions the SDK's webhook
// helper (#420, #486, #487): GHSA-x3ff-w252-2g7j in `@stablelib/ed25519` is accepted only because nothing calls it.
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
    /\bfetch\s*\(/,
    /\bnew\s+(WebSocket|XMLHttpRequest|EventSource)\b/,
  ];
  const sdk = /['"]@anthropic-ai\//;
  /** The one file allowed to import the Anthropic SDK (#420). */
  const PROVIDER_FILE = 'anthropic-provider.ts';
  /**
   * The files allowed to import the provider: only its own stubbed-HTTP test. The package's index doesn't export it
   * yet (#420): the app that runs it live is wired up in a later task.
   */
  const providerImporters = ['anthropic-provider.test.ts'];
  const importsProvider = /['"]\.{1,2}\/(?:[^'"]*\/)?anthropic-provider(?:\.ts)?['"]/;

  it('has files to check', () => {
    expect(sources.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        'index.ts',
        'mock-provider.ts',
        'provider.ts',
        'runner.ts',
        PROVIDER_FILE,
      ]),
    );
  });

  it('imports no HTTP client, socket or DNS, and calls no fetch, in any file, the provider included', () => {
    const found = sources.flatMap(({ file, text }) =>
      network
        .filter((pattern) => pattern.test(text))
        .map((pattern) => `${file}: ${String(pattern)}`),
    );
    expect(found).toEqual([]);
  });

  it(`imports the Anthropic SDK only in ${PROVIDER_FILE}`, () => {
    const importers = sources.filter(({ text }) => sdk.test(text)).map(({ file }) => file);
    expect(importers).toEqual([PROVIDER_FILE]);
  });

  it(`imports ${PROVIDER_FILE} only from its own stubbed-HTTP test`, () => {
    const importers = sources
      .filter(({ text }) => importsProvider.test(text))
      .map(({ file }) => file);
    expect(importers.sort()).toEqual([...providerImporters].sort());
  });

  it('has no journey that reaches the Anthropic SDK or the provider: journeys run on the mock', () => {
    const journeys = join(root, '../../../tests/journeys');
    const found = readdirSync(journeys, { encoding: 'utf8' })
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .filter((file) => {
        const text = readFileSync(join(journeys, file), 'utf8');
        return sdk.test(text) || /anthropic-provider|anthropicProvider/.test(text);
      });
    expect(found).toEqual([]);
  });
});

/**
 * The SDK's webhook helper is the only code that reaches `@stablelib/ed25519` (through the SDK's signing package), an
 * accepted advisory (GHSA-x3ff-w252-2g7j, #486) only while nothing calls it. Any mention of a webhook in the package's
 * source is refused: a member access, an index with the name, a destructuring, an import or a client option.
 */
const WEBHOOKS = /webhook/i;

/**
 * The examples below are built from parts, so this file's own text never spells out a use of the helper:
 * scripts/accepted-advisories.test.ts greps every source file for one, and an example is not a use.
 */
const member = ['web', 'hooks'].join('');

describe('the SDK’s webhooks member', () => {
  it.each([
    `await client.beta.${member}.unwrap(body, headers);`,
    `const helper = client.beta['${member}'];`,
    `const { ${member} } = client.beta;`,
    `import { Webhook } from 'standard${member}';`,
    'new Anthropic({ apiKey, webhookKey: secret });',
    'type Hooks = Anthropic.Beta.Webhooks;',
  ])('is refused in source: %s', (line) => {
    expect(WEBHOOKS.test(line)).toBe(true);
  });

  it('lets the provider’s own use of the SDK through', () => {
    expect(WEBHOOKS.test('await client.beta.messages.create(params, { signal });')).toBe(false);
  });

  it('is mentioned by no file in @lzp/ai’s source, the provider included', () => {
    const root = import.meta.dirname;
    const found = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('no-network.test.ts'))
      .filter((file) => WEBHOOKS.test(readFileSync(join(root, file), 'utf8')));
    expect(found).toEqual([]);
  });
});
