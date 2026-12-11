// Can this PR change an AI eval result (#519, §17)? The `evals` job is required by the merge gate, so it runs on every
// PR; this decides whether it runs the evals or passes in seconds. Only files on the list below run them; an empty diff
// or any doubt does too. A file that could change a result is added to the list, never left to a guess.
//
//   node scripts/evals-scope.ts >> "$GITHUB_OUTPUT"      prints `run=true` or `run=false`, and says why on stderr
import { execFileSync } from 'node:child_process';
import { isEntryPoint } from './lib/entry.ts';

/** Whole files, and folders (a trailing slash), whose change can move an eval result. */
const RUNS_ON = [
  'packages/ai/', // the tasks, prompts, policy, caps and the eval suites themselves
  'config/models.ts', // which model answers, and its price
  'config/providers.ts',
  // What packages/ai imports: the output schemas, caption limits, brand kit, fonts. scripts/evals-scope.test.ts fails
  // when the AI package reaches a file this list doesn't cover.
  'packages/core/',
  'packages/render/',
  'config/networks.ts',
  'config/ai-limits.ts', // the cost caps packages/ai/src/caps reads: a change can stop a run or a call
  'config/plans.ts', // the plan limits those caps are taken from
  'packages/db/src/seed/', // the sample brands the write-post fixtures import
  // What it is built and run with: the SDK and zod versions, the Node version.
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.nvmrc',
];

export function evalsScope(files: readonly string[]): { run: boolean; reason: string } {
  if (files.length === 0)
    return { run: true, reason: 'an empty diff: running the evals to be safe' };
  const hit = files.find((file) =>
    RUNS_ON.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry)),
  );
  return hit === undefined
    ? { run: false, reason: 'nothing that can change an eval result changed' }
    : { run: true, reason: `${hit} can change an eval result` };
}

/** The file names from `git diff -z --name-only`: NUL-separated, so a name with a newline stays whole. */
export function namesFromGit(output: string): string[] {
  return output.split('\0').filter((name) => name !== '');
}

if (isEntryPoint(import.meta.url)) {
  // The PR's merge commit against its base; `--no-renames` lists a moved file under its old path too.
  const files = namesFromGit(
    execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', 'HEAD^1', 'HEAD'], {
      encoding: 'utf8',
    }),
  );
  const scope = evalsScope(files);
  console.error(`evals scope: ${scope.reason}`);
  console.log(`run=${String(scope.run)}`);
}
