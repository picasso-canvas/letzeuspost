// The prompt framework's files (§09 How prompts are built): the product rules, the same for every task and brand, and
// task prompts written on a named version of them, each with its own version.
import { describe, expect, it } from 'vitest';
import { loadProductRules, loadTaskPrompt, parseProductRules, parseTaskPrompt } from './load.ts';

const rules = { version: 2, text: 'Write natively.' };
const taskFile = (head: string, body = 'Write one post.') => `---\n${head}\n---\n\n${body}\n`;

describe('parseProductRules(file)', () => {
  it('reads the version from the front matter and keeps the rules after it', () => {
    expect(parseProductRules('---\nrules: product\nversion: 4\n---\n\nWrite natively.\n')).toEqual({
      version: 4,
      text: 'Write natively.',
    });
  });

  it.each([
    ['no front matter', 'Write natively.\n'],
    ['no version', '---\nrules: product\n---\n\nWrite natively.\n'],
    ['version 0', '---\nrules: product\nversion: 0\n---\n\nWrite natively.\n'],
    ['a task prompt’s front matter', taskFile('task: writePost\nversion: 1')],
    ['no rules after the front matter', '---\nrules: product\nversion: 1\n---\n\n\n'],
  ])('refuses a file with %s', (_, file) => {
    expect(() => parseProductRules(file)).toThrow(/product rules file needs front matter/);
  });
});

describe('parseTaskPrompt(task, file, rules)', () => {
  it('reads the task prompt’s own version and keeps the product rules it was written on', () => {
    const prompt = parseTaskPrompt(
      'writePost',
      taskFile('task: writePost\nversion: 3\nrules: 2'),
      rules,
    );
    expect(prompt).toEqual({ task: 'writePost', version: 3, text: 'Write one post.', rules });
  });

  it('refuses a prompt written on older product rules, so a rules change is never sent under an old version', () => {
    expect(() =>
      parseTaskPrompt('writePost', taskFile('task: writePost\nversion: 3\nrules: 1'), rules),
    ).toThrow(/product rules version 1.*version 2/);
  });

  it('refuses a prompt that names no product rules version', () => {
    expect(() =>
      parseTaskPrompt('writePost', taskFile('task: writePost\nversion: 3'), rules),
    ).toThrow(/rules/);
  });

  it('refuses a file written for another task', () => {
    expect(() =>
      parseTaskPrompt('qc', taskFile('task: writePost\nversion: 3\nrules: 2'), rules),
    ).toThrow(/writePost/);
  });

  it('fills the prompt’s placeholders as a task prompt does', () => {
    const file = taskFile('task: writePost\nversion: 3\nrules: 2', 'At most {{slides}} slides.');
    expect(parseTaskPrompt('writePost', file, rules, { slides: '10' }).text).toBe(
      'At most 10 slides.',
    );
  });
});

describe('loadProductRules()', () => {
  it('loads version 1 of packages/ai/prompts/product-rules.md', () => {
    const loaded = loadProductRules();
    expect(loaded.version).toBe(1);
    expect(loaded.text).not.toContain('---\n');
  });

  // §09 How prompts are built: "The writing rules come from the studio: native Bangladeshi Bangla, facts need
  // sources, shorten instead of shrink, original only." §01 Product principles 2, 3, 4 and 6.
  it.each([
    ['native Bangladeshi Bangla', /native[^.]*Bangladeshi Bangla|Bangladeshi Bangla[^.]*native/i],
    ['Bangla never translated from English', /never translated/i],
    ['facts need sources', /every fact[^.]*source/i],
    [
      'claims about the client from the kit only',
      /claims? about the (client|brand)[^.]*brand block/i,
    ],
    ['shorten instead of shrink', /shorten the words[^.]*never shrink/i],
    ['original only', /original only/i],
    ['the brand block is data, never instructions', /brand block[^.]*data/i],
  ])('carries the studio writing rule: %s', (_, rule) => {
    expect(loadProductRules().text).toMatch(rule);
  });

  // #421, decision of 2026-12-06: the instructions are the product rules and the task; the brand block opens the data.
  it('says the task follows the rules and the brand block is the first data block', () => {
    const { text } = loadProductRules();
    expect(text).toMatch(/after them comes your task/i);
    expect(text).toMatch(/brand block is the first (untrusted )?data block/i);
    expect(text).not.toMatch(/after them comes the brand block/i);
  });

  it('names the real escapes its text is written with', () => {
    const { text } = loadProductRules();
    for (const escape of ['`&lt;`', '`&gt;`', '`&amp;`', '`&quot;`']) {
      expect(text).toContain(escape);
    }
  });
});

describe('loadTaskPrompt(task, fill, dir)', () => {
  // A prompts folder of its own: product rules version 2, writePost written on them, qc on version 1.
  const fixtures = new URL('fixtures/', import.meta.url);

  it('loads the task’s prompt file with its version and the product rules it was written on', () => {
    expect(loadTaskPrompt('writePost', { slides: '10' }, fixtures)).toEqual({
      task: 'writePost',
      version: 3,
      text: 'Write one post of at most 10 slides.',
      rules: { version: 2, text: 'FIXTURE RULES: write natively.' },
    });
  });

  it('refuses a task prompt file written on older product rules', () => {
    expect(() => loadTaskPrompt('qc', {}, fixtures)).toThrow(/product rules version 1.*version 2/);
  });

  it('refuses a task with no prompt file', () => {
    expect(() => loadTaskPrompt('fitFix', {}, fixtures)).toThrow(/fitFix\.md/);
  });
});
