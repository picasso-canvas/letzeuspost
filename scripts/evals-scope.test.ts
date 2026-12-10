import { describe, expect, it } from 'vitest';
import { evalsScope, namesFromGit } from './evals-scope.ts';

describe('evalsScope', () => {
  it.each([
    'packages/ai/prompts/brandProfile.md',
    'packages/ai/src/runner.ts',
    'packages/ai/evals/run.ts',
    'packages/ai/policy/elections.json',
    'config/models.ts',
    'config/providers.ts',
  ])('runs the evals when %s changes', (file) => {
    expect(evalsScope([file]).run).toBe(true);
  });

  it('skips when nothing that can change an eval result changed', () => {
    const scope = evalsScope([
      'apps/web/src/page.tsx',
      'docs/plan/17-testing.md',
      'config/plans.ts',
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
