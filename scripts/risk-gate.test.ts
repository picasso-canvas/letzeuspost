import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { safeName } from './lib/safe-name.ts';
import { judge, parseJsonLines } from './risk-gate.ts';

const LIST = `# sensitive
packages/auth/**   packages/db/**   .github/**   scripts/**   **/CLAUDE.md   docs/plan/**`;

describe('judge', () => {
  it('marks a PR that touches a sensitive path as sensitive, naming the paths', () => {
    const result = judge(['packages/auth/src/session.ts', 'packages/ui/src/b.ts'], LIST);
    expect(result.tier).toBe('sensitive');
    expect(result.sensitive).toEqual(['packages/auth/src/session.ts']);
    expect(result.summary).toContain('packages/auth/src/session.ts');
  });

  it('marks UI-only and docs outside docs/plan/ as routine', () => {
    expect(judge(['packages/ui/src/button.ts'], LIST).tier).toBe('routine');
    expect(judge(['docs/design/notes.md'], LIST).tier).toBe('routine');
  });

  it('flags harness changes', () => {
    const result = judge(['.github/workflows/ci.yml', 'packages/db/CLAUDE.md'], LIST);
    expect(result.tier).toBe('sensitive');
    expect(result.harness).toBe(true);
    expect(result.summary).toMatch(/harness/i);
  });

  it('sees dot folders and any letter case', () => {
    expect(judge(['packages/auth/.internal/x.ts'], LIST).tier).toBe('sensitive');
    expect(judge(['packages/web/Claude.md'], LIST).tier).toBe('sensitive');
  });

  it('fails safe: no list on main, or no changed files, is sensitive', () => {
    expect(judge(['packages/ui/a.ts'], null).tier).toBe('sensitive');
    expect(judge([], LIST).tier).toBe('sensitive');
  });
});

describe('parseJsonLines', () => {
  it('keeps odd file names whole and refuses anything that is not a string', () => {
    expect(parseJsonLines('"a.ts"\n"odd\\nname.ts"\n\n')).toEqual(['a.ts', 'odd\nname.ts']);
    expect(() => parseJsonLines('42')).toThrow();
  });
});

describe('comment safety', () => {
  it('keeps a crafted file name inside the code block', () => {
    const evil = 'packages/auth/a`\n\n**routine** @zeus <!--.ts';
    const summary = judge([evil], LIST).summary;
    expect(summary).toContain('```text');
    expect(summary).not.toContain('a`');
    expect(safeName(evil)).toBe("packages/auth/a'??**routine** @zeus <!--.ts");
  });

  it('takes the harness paths it is given', () => {
    expect(judge(['.husky/pre-commit'], LIST, ['.husky/**']).harness).toBe(true);
    expect(judge(['.husky/pre-commit'], LIST, ['.github/**']).harness).toBe(false);
  });
});

describe('safeName format characters', () => {
  it('replaces bidi and zero-width characters', () => {
    expect(safeName('a\u202eb\u200bc.ts')).toBe('a?b?c.ts');
  });

  it('replaces the line and paragraph separators, which end a line in a comment or a JSON string', () => {
    expect(safeName('a\u2028b\u2029c.ts')).toBe('a?b?c.ts');
  });
});

describe('the harness line', () => {
  it('names the changed harness files, safely', () => {
    const summary = judge(['.husky/pre-commit', 'packages/auth/a.ts', '.github/x`y.yml'], LIST, [
      '.husky/**',
      '.github/**',
    ]).summary;
    expect(summary).toContain('.husky/pre-commit');
    expect(summary).toContain(".github/x'y.yml");
  });
});

describe('the harness list cap', () => {
  it('shows ten harness files and counts the rest', () => {
    const files = Array.from({ length: 12 }, (_, i) => `.husky/h${String(i)}`);
    const summary = judge([...files, 'packages/auth/a.ts'], LIST, ['.husky/**']).summary;
    expect(summary).toContain('.husky/h9');
    expect(summary).not.toContain('.husky/h10');
    expect(summary).toContain('… and 2 more');
  });
});

describe("the repo's own sensitive-paths list", () => {
  const list = readFileSync(new URL('../.github/sensitive-paths.txt', import.meta.url), 'utf8');

  it('holds .gitignore at any depth: it decides what a commit leaves out (Cerberus on #51)', () => {
    expect(judge(['.gitignore'], list).tier).toBe('sensitive');
    expect(judge(['packages/ui/.gitignore'], list).tier).toBe('sensitive');
  });

  it('holds the cost caps and their limits: billing and quota controls (Cerberus F1 on #505)', () => {
    expect(judge(['config/ai-limits.ts'], list).tier).toBe('sensitive');
    expect(judge(['packages/ai/src/caps/cost-cap.ts'], list).tier).toBe('sensitive');
    expect(judge(['packages/ai/src/caps/check.test.ts'], list).tier).toBe('sensitive');
    expect(judge(['packages/ai/src/index.ts'], list).tier).toBe('routine');
  });

  it('holds the eval suites and their thresholds: a product AI guardrail, §22 (#435)', () => {
    expect(judge(['packages/ai/evals/suites/policy.json'], list).tier).toBe('sensitive');
    expect(judge(['packages/ai/evals/harness/run.ts'], list).tier).toBe('sensitive');
    expect(judge(['packages/ai/src/index.ts'], list).tier).toBe('routine');
  });
});
