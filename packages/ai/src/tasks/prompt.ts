// Prompts live in packages/ai/prompts/<task>.md with a version number (§09 How prompts are built). A prompt file starts
// with front matter naming its task and version, then the prompt itself:
//
//   ---
//   task: extractSource
//   version: 1
//   ---
//
//   You read one source about a brand…
//
// Changing a prompt means a new version (every call records the version it used, and the mock's recordings are kept
// per version). A prompt may name `{{placeholders}}` the task fills from code, like the fonts of the render font
// manifest; the filled text has no timestamps or ids, so it stays byte-identical between calls and cached.
import { readFileSync } from 'node:fs';
import type { AiTask } from '../../../../config/models.ts';

export interface Prompt {
  readonly version: number;
  /** The prompt, with its front matter taken off and its placeholders filled. */
  readonly text: string;
}

const FILE = /^---\ntask: ([A-Za-z]+)\nversion: ([1-9]\d*)\n---\n\n([\s\S]*\S)\s*$/;
const PLACEHOLDER = /\{\{([a-z.]+)\}\}/gi;

/** Reads a prompt file's text; refuses one that isn't the task's, has no version, or leaves a placeholder unfilled. */
export function parsePrompt(
  task: AiTask,
  file: string,
  fill: Readonly<Record<string, string>> = {},
): Prompt {
  const match = FILE.exec(file);
  if (match === null) {
    throw new Error(`${task}: a prompt file needs front matter (task, version) and a prompt`);
  }
  const [, named = '', version = '', body = ''] = match;
  if (named !== task) throw new Error(`${task}: the prompt file is ${named}'s`);

  const used = new Set<string>();
  const text = body.replace(PLACEHOLDER, (_, name: string) => {
    const value = fill[name];
    if (value === undefined) throw new Error(`${task}: no value for {{${name}}}`);
    used.add(name);
    return value;
  });
  const unused = Object.keys(fill).filter((name) => !used.has(name));
  if (unused.length > 0) {
    throw new Error(`${task}: the prompt has no {{${unused.join('}}, {{')}}}`);
  }
  return { version: Number(version), text };
}

/** The task's prompt, from packages/ai/prompts/<task>.md. */
export function loadPrompt(task: AiTask, fill: Readonly<Record<string, string>> = {}): Prompt {
  const file = readFileSync(new URL(`../../prompts/${task}.md`, import.meta.url), 'utf8');
  return parsePrompt(task, file, fill);
}
