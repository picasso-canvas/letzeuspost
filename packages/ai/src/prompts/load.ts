// The prompt framework's files (§09 How prompts are built). Two kinds live in packages/ai/prompts:
//
// - product-rules.md: the product rules, the same for every task and brand (the studio's writing rules), with a version:
//
//     ---
//     rules: product
//     version: 1
//     ---
//
// - <task>.md: a task's prompt, with its own version and the product rules version it was written and evaluated on:
//
//     ---
//     task: writePost
//     version: 3
//     rules: 1
//     ---
//
// Every call records the task prompt's version (the runner writes it on the ai_usage row). The product rules are part
// of every prompt built on them, so a prompt pinned to an older rules version is refused: changing the rules means
// re-checking each task prompt against them (the evals, §22) and giving it a new version, so a recorded version always
// names the rules it ran with.
import { readFileSync } from 'node:fs';
import type { AiTask } from '../../../../config/models.ts';
import { parsePrompt, type Prompt } from '../tasks/prompt.ts';

export interface ProductRules {
  readonly version: number;
  readonly text: string;
}

/** A task prompt and the product rules it was written on, as `buildPrompt` takes it. */
export interface TaskPrompt extends Prompt {
  readonly task: AiTask;
  readonly rules: ProductRules;
}

const RULES_FILE = /^---\nrules: product\nversion: ([1-9]\d*)\n---\n\n([\s\S]*\S)\s*$/;
/** A task prompt's front matter with its `rules:` line: the lines before it, the version it names, and the rest. */
const PINNED = /^(---\ntask: [^\n]*\nversion: [^\n]*\n)rules: ([^\n]*)\n(---\n[\s\S]*)$/;

/** packages/ai/prompts/, where the product rules and the task prompts live. */
const PROMPTS = new URL('../../prompts/', import.meta.url);

const read = (dir: URL, name: string) => readFileSync(new URL(`${name}.md`, dir), 'utf8');

/** Reads the product rules file; refuses one with no front matter, no version or no rules. */
export function parseProductRules(file: string): ProductRules {
  const match = RULES_FILE.exec(file);
  if (match === null) {
    throw new Error(
      'The product rules file needs front matter (rules: product, version) and rules',
    );
  }
  const [, version = '', text = ''] = match;
  return { version: Number(version), text };
}

/** The product rules, from packages/ai/prompts/product-rules.md (or `dir`'s product-rules.md). */
export function loadProductRules(dir: URL = PROMPTS): ProductRules {
  return parseProductRules(read(dir, 'product-rules'));
}

/**
 * Reads a task prompt written on `rules`: refuses one that names no rules version or another one, then reads it as any
 * task prompt (`parsePrompt`: the task's own, a version, placeholders filled).
 */
export function parseTaskPrompt(
  task: AiTask,
  file: string,
  rules: ProductRules,
  fill: Readonly<Record<string, string>> = {},
): TaskPrompt {
  const match = PINNED.exec(file);
  if (match === null) {
    throw new Error(
      `${task}: the prompt's front matter needs a rules: line (its product rules version)`,
    );
  }
  const [, head = '', pinned = '', rest = ''] = match;
  if (pinned !== String(rules.version)) {
    throw new Error(
      `${task}: the prompt was written on product rules version ${pinned}, and they are version ` +
        `${String(rules.version)}: check it against them and give it a new version`,
    );
  }
  return { task, ...parsePrompt(task, head + rest, fill), rules };
}

/**
 * The task's prompt from packages/ai/prompts/<task>.md, with the product rules it was written on. `dir` is another
 * prompts folder (the tests' fixtures).
 */
export function loadTaskPrompt(
  task: AiTask,
  fill: Readonly<Record<string, string>> = {},
  dir: URL = PROMPTS,
): TaskPrompt {
  return parseTaskPrompt(task, read(dir, task), loadProductRules(dir), fill);
}
