import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

// The runner writes its --out file but doesn't create the folder (found on #533), so a workflow that passes
// "$RUNNER_TEMP/evals/…" must create "$RUNNER_TEMP/evals" in the same step first.
const OUT_DIR = '"$RUNNER_TEMP/evals"';

/** The `run:` blocks of a workflow, one string per step (a block scalar or a single line). */
function runBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i] ?? '');
    if (!match) continue;
    const indent = match[1]?.length ?? 0;
    const rest = (match[2] ?? '').trim();
    if (!/^[|>][+-]?$/.test(rest)) {
      blocks.push(rest);
      continue;
    }
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? '';
      if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break;
      body.push(line);
    }
    blocks.push(body.join('\n'));
  }
  return blocks;
}

describe.each(['evals.yml', 'evals-live.yml'])('%s', (file) => {
  const text = readFileSync(resolve(root, '.github/workflows', file), 'utf8');
  const writers = runBlocks(text).filter((block) => block.includes('"$RUNNER_TEMP/evals/'));

  it('has a step that writes the result', () => {
    expect(writers.length).toBeGreaterThan(0);
  });

  it('creates the result folder before the runner writes there', () => {
    for (const block of writers) {
      const made = block.indexOf(`mkdir -p ${OUT_DIR}`);
      const runs = block.indexOf('packages/ai/evals/run.ts');
      expect(made, `no mkdir -p ${OUT_DIR} in: ${block}`).toBeGreaterThanOrEqual(0);
      expect(made).toBeLessThan(runs);
    }
  });
});

describe('runBlocks', () => {
  it('reads a one-line run and a block scalar, and stops at the next key', () => {
    const text = [
      'steps:',
      '  - run: echo one',
      '  - name: two',
      '    run: |',
      '      echo a',
      '      echo b',
      '    env:',
      '      X: 1',
    ].join('\n');
    expect(runBlocks(text)).toEqual(['echo one', '      echo a\n      echo b']);
  });
});
