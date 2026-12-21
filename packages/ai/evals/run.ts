// The eval runner's command line (#435, §22 Evals, §17 AI evals):
//
//   node packages/ai/evals/run.ts [--max-cost-usd dollars] [--out result.json] [suite.json ...]
//
// With no file named, it runs every suite in packages/ai/evals/suites/. It runs on the mock, each case on its recorded
// answers, unless LZP_LIVE_AI is exactly `1`: then on the Anthropic Message Batches API (#522, half the Messages API's
// price), with the key in ANTHROPIC_API_KEY (set by the live run's environment; nothing here reads a .env file, logs the
// key or puts it in the result), within the budget --max-cost-usd gives, which a live run requires (§17: about $10 a
// full run). No batch is sent whose worst case would take the run past it (./runner.ts). It prints what failed on
// stderr (live, with how many checks were skipped as holding only on the mock's recorded answers, a count the result
// carries as `skippedChecks`), writes the JSON result to --out (stdout without it), and exits 0 when every suite
// reaches its threshold, 1 when one doesn't, and 2 when it can't run or is stopped: no suite, a broken suite, no key
// or no budget for a live run, the budget reached, or a batch that couldn't be sent or read.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anthropicBatchProvider, LIVE_AI_FLAG } from '../src/anthropic-provider.ts';
import { AiProviderError } from '../src/provider.ts';
import {
  EvalBudgetError,
  parseSuite,
  runSuites,
  summary,
  type EvalResult,
  type RunOptions,
  type Suite,
} from './runner.ts';
import { subjects } from './subjects.ts';

const KEY = 'ANTHROPIC_API_KEY';
const USAGE = 'run.ts [--max-cost-usd dollars] [--out result.json] [suite.json ...]';

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Tests pass a stubbed fetch for a live run; left out, a live run uses the real one. */
  readonly fetch?: typeof globalThis.fetch;
  /** Where the suites are when no file is named; packages/ai/evals/suites/ when left out. */
  readonly suitesDir?: string;
}

/** A budget in dollars (`10`, `2.50`) as whole micro-dollars; throws unless it is more than 0. */
function budgetOf(value: string | undefined): number {
  const microUsd =
    value !== undefined && /^\d+(?:\.\d+)?$/.test(value)
      ? Math.round(Number(value) * 1_000_000)
      : Number.NaN;
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) {
    throw new Error(
      `--max-cost-usd needs the run's budget in dollars, more than 0 (--max-cost-usd 10), got ${JSON.stringify(value ?? null)}`,
    );
  }
  return microUsd;
}

function parseArgs(args: readonly string[]): {
  out: string | undefined;
  budgetMicroUsd: number | undefined;
  files: string[];
} {
  let out: string | undefined;
  let budgetMicroUsd: number | undefined;
  const files: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--out') {
      out = args[index + 1];
      if (out === undefined) throw new Error('--out needs a file to write the result to');
      index += 1;
    } else if (arg === '--max-cost-usd') {
      budgetMicroUsd = budgetOf(args[index + 1]);
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg}: ${USAGE}`);
    } else {
      files.push(arg);
    }
  }
  return { out, budgetMicroUsd, files };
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

/**
 * With LZP_LIVE_AI=1, the live provider and the run's budget, which it requires; otherwise none, and each case runs on
 * the mock, where nothing costs.
 */
function liveRun(io: CliIo, budgetMicroUsd: number | undefined): RunOptions {
  if (io.env[LIVE_AI_FLAG] !== '1') return { subjects };
  const apiKey = io.env[KEY]?.trim() ?? '';
  if (apiKey === '')
    throw new Error(`A live run (${LIVE_AI_FLAG}=1) needs ${KEY} in its environment`);
  if (budgetMicroUsd === undefined) {
    throw new Error(
      `A live run (${LIVE_AI_FLAG}=1) needs a budget: --max-cost-usd <dollars> (§17: about $10 a full run)`,
    );
  }
  const batches = anthropicBatchProvider({
    apiKey,
    env: io.env,
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
  });
  return { subjects, batches, budgetMicroUsd };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs the evals; resolves with the exit code. */
export async function main(args: readonly string[], io: CliIo): Promise<number> {
  let suites: Suite[];
  let options: RunOptions;
  let out: string | undefined;
  try {
    const parsed = parseArgs(args);
    out = parsed.out;
    const files =
      parsed.files.length > 0
        ? parsed.files
        : suiteFiles(io.suitesDir ?? join(import.meta.dirname, 'suites'));
    suites = files.map(loadSuite);
    options = liveRun(io, parsed.budgetMicroUsd);
  } catch (error) {
    io.stderr(`${messageOf(error)}\n`);
    return 2;
  }
  let result: EvalResult;
  try {
    result = await runSuites(suites, options);
  } catch (error) {
    // The budget reached, or a batch that couldn't be sent or read (its message names the batch, never the key).
    if (!(error instanceof EvalBudgetError || error instanceof AiProviderError)) throw error;
    io.stderr(`${error.message}\n`);
    return 2;
  }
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
