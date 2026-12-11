import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evalsScope, namesFromGit } from './evals-scope.ts';

const root = resolve(import.meta.dirname, '..');

describe('evalsScope', () => {
  it.each([
    'packages/ai/prompts/brandProfile.md',
    'packages/ai/src/runner.ts',
    'packages/ai/evals/run.ts',
    'packages/ai/policy/elections.json',
    'config/models.ts',
    'config/providers.ts',
    // what packages/ai imports or is built with (Cerberus F1)
    'config/networks.ts',
    // the cost caps packages/ai/src/caps reads: a change there can stop a run or a call
    'config/ai-limits.ts',
    'config/plans.ts',
    'packages/core/src/post-content/index.ts',
    'packages/core/src/text/graphemes.ts',
    'packages/render/src/fonts/library.ts',
    'package.json',
    'pnpm-lock.yaml',
    '.nvmrc',
  ])('runs the evals when %s changes', (file) => {
    expect(evalsScope([file]).run).toBe(true);
  });

  it('skips when nothing that can change an eval result changed', () => {
    const scope = evalsScope([
      'apps/web/src/page.tsx',
      'docs/plan/17-testing.md',
      'docs/ops/lessons.md',
    ]);
    expect(scope.run).toBe(false);
    expect(scope.reason).toMatch(/nothing/i);
  });

  it('runs when one file of many is an AI file', () => {
    expect(evalsScope(['apps/web/src/page.tsx', 'packages/ai/prompts/qc.md']).run).toBe(true);
  });

  it('runs on an empty diff: any doubt runs them', () => {
    expect(evalsScope([]).run).toBe(true);
  });

  it('does not mistake a look-alike path for an AI file', () => {
    expect(evalsScope(['packages/ai-notes/readme.md']).run).toBe(false);
    expect(evalsScope(['config/models.ts.bak']).run).toBe(false);
    expect(evalsScope(['packages/web/packages/ai/x.ts']).run).toBe(false);
  });

  it('counts a file moved out of packages/ai/ under its old path', () => {
    // `git diff --no-renames` lists the old path and the new one.
    expect(evalsScope(['packages/ai/prompts/old.md', 'docs/old.md']).run).toBe(true);
  });
});

// The list can't drift: every file the AI package reaches through a relative import, at any depth, must run the evals.
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(path).isDirectory()
      ? sourceFiles(path)
      : /\.[cm]?[jt]s$/.test(path)
        ? [path]
        : [];
  });
}

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  return [base, `${base}.ts`, join(base, 'index.ts')].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

function reachable(): string[] {
  const seen = new Set<string>();
  const queue = sourceFiles(join(root, 'packages/ai'));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:from|import\()\s*'(\.[^']*)'/g)) {
      const next = resolveImport(file, match[1] as string);
      if (next !== undefined) queue.push(next);
    }
  }
  return [...seen].map((file) => relative(root, file));
}

describe('the scope covers everything packages/ai reaches', () => {
  it('runs the evals for every file reached through a relative import', () => {
    const files = reachable();
    expect(files.length).toBeGreaterThan(10);
    const missed = files.filter((file) => !evalsScope([file]).run);
    expect(missed).toEqual([]);
  });
});

describe('namesFromGit', () => {
  it('splits the NUL-separated list, keeping odd names whole', () => {
    expect(namesFromGit('a.ts\0odd\nname.ts\0 spaced.ts\0')).toEqual([
      'a.ts',
      'odd\nname.ts',
      ' spaced.ts',
    ]);
  });

  it('gives an empty list for no output', () => {
    expect(namesFromGit('')).toEqual([]);
  });
});
