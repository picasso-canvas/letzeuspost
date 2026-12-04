// Prompts live in packages/ai/prompts/<task>.md with a version number (§09 How prompts are built).
import { describe, expect, it } from 'vitest';
import { loadPrompt, parsePrompt } from './prompt.ts';

const file = (body: string, head = 'task: extractSource\nversion: 3') =>
  `---\n${head}\n---\n\n${body}\n`;

describe('parsePrompt(task, file)', () => {
  it('reads the version from the front matter and keeps the prompt after it', () => {
    expect(parsePrompt('extractSource', file('Read the source.'))).toEqual({
      version: 3,
      text: 'Read the source.',
    });
  });

  it('refuses a file written for another task, so a prompt is never sent for the wrong task', () => {
    expect(() => parsePrompt('brandProfile', file('Read the source.'))).toThrow(/extractSource/);
  });

  it.each([
    ['no front matter', 'Read the source.\n'],
    ['no version', file('Read the source.', 'task: extractSource')],
    ['version 0', file('Read the source.', 'task: extractSource\nversion: 0')],
    ['a version that is not a whole number', file('x', 'task: extractSource\nversion: 1.5')],
    ['no prompt after the front matter', file('')],
  ])('refuses a file with %s', (_, text) => {
    expect(() => parsePrompt('extractSource', text)).toThrow();
  });

  it('fills each {{placeholder}} with its value', () => {
    const prompt = parsePrompt('extractSource', file('Fonts: {{fonts.en}}.'), {
      'fonts.en': 'Nunito, Baloo 2',
    });
    expect(prompt.text).toBe('Fonts: Nunito, Baloo 2.');
  });

  it('refuses a placeholder left without a value, and a value with no placeholder', () => {
    expect(() => parsePrompt('extractSource', file('Fonts: {{fonts.en}}.'))).toThrow(/fonts\.en/);
    expect(() => parsePrompt('extractSource', file('Fonts.'), { 'fonts.en': 'Nunito' })).toThrow(
      /fonts\.en/,
    );
  });
});

describe('loadPrompt(task)', () => {
  it('loads version 1 of the extractSource prompt from packages/ai/prompts', () => {
    const prompt = loadPrompt('extractSource');
    expect(prompt.version).toBe(1);
    expect(prompt.text).toMatch(/^You read one source about a brand/);
    expect(prompt.text).not.toContain('---');
  });

  it('loads version 1 of the brandProfile prompt, with its placeholders filled', () => {
    const prompt = loadPrompt('brandProfile', {
      'fonts.en': 'Nunito',
      'fonts.bn': 'Hind Siliguri',
    });
    expect(prompt.version).toBe(1);
    expect(prompt.text).toContain('- English: Nunito\n- Bangla: Hind Siliguri');
    expect(prompt.text).not.toContain('{{');
  });
});
