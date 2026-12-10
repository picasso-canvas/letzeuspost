// The eval runner's command line (#435, §22 Evals, §17 AI evals):
//
//   node packages/ai/evals/run.ts [--out result.json] [suite.json ...]
//
// With no file named, it runs every suite in packages/ai/evals/suites/. It runs on the mock, each case on its recorded
// answers, unless LZP_LIVE_AI is exactly `1`: then on the Anthropic API, with the key in ANTHROPIC_API_KEY (set by the
// live run's environment; nothing here reads a .env file, logs the key or puts it in the result). It prints what
// failed on stderr, writes the JSON result to --out (stdout without it), and exits 0 when every suite reaches its
// threshold, 1 when one doesn't, and 2 when it can't run: no suite, a broken suite, no key for a live run.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anthropicProvider, LIVE_AI_FLAG } from '../src/anthropic-provider.ts';
import type { AiProvider } from '../src/provider.ts';
import { parseSuite, runSuites, summary, type Suite } from './runner.ts';
import { subjects } from './subjects.ts';

const KEY = 'ANTHROPIC_API_KEY';

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Tests pass a stubbed fetch for a live run; left out, a live run uses the real one. */
  readonly fetch?: typeof globalThis.fetch;
  /** Where the suites are when no file is named; packages/ai/evals/suites/ when left out. */
  readonly suitesDir?: string;
}

function parseArgs(args: readonly string[]): { out: string | undefined; files: string[] } {
  let out: string | undefined;
  const files: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--out') {
      out = args[index + 1];
      if (out === undefined) throw new Error('--out needs a file to write the result to');
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg}: run.ts [--out result.json] [suite.json ...]`);
    } else {
      files.push(arg);
    }
  }
  return { out, files };
}

function suiteFiles(dir: string): string[] {
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file.endsWith('.json'))
        .sort()
        .map((file) => join(dir, file))
    : [];
  if (files.length === 0) throw new Error(`No eval suites in ${dir}: a gate with nothing in it`);
  return files;
}

function loadSuite(file: string): Suite {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return parseSuite(json, subjects, file);
}

/** The live provider with LZP_LIVE_AI=1; otherwise none, and each case runs on the mock. */
function liveProvider(io: CliIo): AiProvider | undefined {
  if (io.env[LIVE_AI_FLAG] !== '1') return undefined;
  const apiKey = io.env[KEY]?.trim() ?? '';
  if (apiKey === '')
    throw new Error(`A live run (${LIVE_AI_FLAG}=1) needs ${KEY} in its environment`);
  return anthropicProvider({
    apiKey,
    env: io.env,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
}

/** Runs the evals; resolves with the exit code. */
export async function main(args: readonly string[], io: CliIo): Promise<number> {
  let suites: Suite[];
  let provider: AiProvider | undefined;
  let out: string | undefined;
  try {
    const parsed = parseArgs(args);
    out = parsed.out;
    const files =
      parsed.files.length > 0
        ? parsed.files
        : suiteFiles(io.suitesDir ?? join(import.meta.dirname, 'suites'));
    suites = files.map(loadSuite);
    provider = liveProvider(io);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const result = await runSuites(suites, {
    subjects,
    ...(provider === undefined ? {} : { provider }),
  });
  io.stderr(`${summary(result)}\n`);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (out === undefined) io.stdout(json);
  else writeFileSync(out, json);
  return result.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
}
