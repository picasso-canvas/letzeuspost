// The prompt builder (§09 How prompts are built; §22 Controls 1 and 7). Every task's prompt is built in one order, so
// most of each prompt is a cache read:
//
// 1. tools: web search, the only one (§22 Controls 2). The provider sends it as the API's `tools`, which the model's
//    prompt cache puts ahead of the instructions;
// 2. the product rules (packages/ai/prompts/product-rules.md), the same for everyone;
// 3. the brand block: the kit at its version, and the brand's lessons, as JSON inside a <brand-block> tag;
// 4. the task's prompt (packages/ai/prompts/<task>.md).
//
// Those make the instructions, the stable part: byte-identical between calls for the same brand and kit version (no
// timestamps or ids, refused if any get in), so it's cached and shared by every task of the brand up to the task's
// prompt. Then come the per-call parts, as data the runner wraps, labels and escapes (§22 Controls 1):
//
// 5. the untrusted inputs, each a labelled data block (then the images the runner numbers);
// 6. the request, last: what to make this time. It's data too, since its fields come from people (an idea, an
//    editor's instruction); the task's prompt says how to read it.
//
// The build is the runner's own task and input (`runTask(built.definition, built.input)`), so the call records the task
// prompt's version on its ai_usage row. Every piece carries the workspace and brand it belongs to, and one from
// another brand or workspace is refused (§22 Controls 7: "No other brand's data enters a prompt"); the cache key starts
// with the workspace ("cache keys include the workspace").
import { createHash } from 'node:crypto';
import type { OutputSchema } from '../provider.ts';
import type {
  AiScope,
  TaskDefinition,
  TaskInput,
  UntrustedImage,
  UntrustedText,
} from '../runner.ts';
import type { TaskPrompt } from './load.ts';

/** The workspace and brand a piece of a prompt belongs to. */
export interface Scoped {
  readonly scope: AiScope;
}

/** The brand block: the brand's kit at a saved version, and its lessons (§09 Learning per brand). */
export interface BrandBlock extends Scoped {
  readonly kitVersion: number;
  /** Plain JSON: the kit fields the prompt needs, with no timestamps or ids (they'd change the stable part). */
  readonly kit: unknown;
  /** At most 10 short lessons (§09 Learning per brand). */
  readonly lessons: readonly string[];
}

/** One call: its scope, the brand block, the untrusted inputs and the request. */
export interface PromptCall extends Scoped {
  readonly brand: BrandBlock;
  readonly data?: readonly (UntrustedText & Scoped)[];
  readonly images?: readonly (UntrustedImage & Scoped)[];
  readonly request: string;
  /** Let the model search the web (§09 Web search); the runner refuses it for a task config/models.ts doesn't let. */
  readonly webSearch?: boolean;
}

export interface BuiltPrompt<Output> {
  readonly definition: TaskDefinition<Output>;
  readonly input: TaskInput;
  /** `<workspace id>:<sha-256 of the tools and the stable part>`: the key any cache of this prompt is kept under. */
  readonly cacheKey: string;
}

const MAX_LESSONS = 10;
const REQUEST_LABEL = 'request';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** `value` as plain JSON with every object's keys sorted, so the same kit is the same text however it was read. */
function canonical(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return (value as unknown[]).map(canonical);
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const entries = Object.entries(value).filter(([, item]) => item !== undefined);
      return Object.fromEntries(
        entries
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, item]) => [key, canonical(item)]),
      );
    }
  }
  throw new Error('The brand kit must be plain JSON');
}

/** JSON with `<`, `>` and `&` written as escapes, so a planted `</brand-block>` stays inside its block. */
const tagSafe = (json: Json) =>
  JSON.stringify(json).replace(
    /[<>&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function brandBlock(task: string, { kitVersion, kit, lessons }: BrandBlock): string {
  if (!Number.isSafeInteger(kitVersion) || kitVersion < 1) {
    throw new Error(`${task}: the kit version must be a whole number from 1`);
  }
  if (lessons.length > MAX_LESSONS) {
    throw new Error(`${task}: a brand has at most ${String(MAX_LESSONS)} lessons`);
  }
  if (lessons.some((lesson) => lesson.trim() === '')) throw new Error(`${task}: a blank lesson`);
  const json = tagSafe(canonical({ kit, lessons }));
  return `<brand-block kit-version="${String(kitVersion)}">\n${json}\n</brand-block>`;
}

/** Refuses a piece of the prompt that belongs to another brand or workspace than the call. */
function checkOwner(task: string, scope: AiScope, piece: Scoped, what: string): void {
  if (piece.scope.workspaceId !== scope.workspaceId || piece.scope.brandId !== scope.brandId) {
    throw new Error(`${task}: ${what} is from another brand or workspace`);
  }
}

/** The call's prompt, in cache order, as the runner's task and input. */
export function buildPrompt<Output>(
  prompt: TaskPrompt,
  output: OutputSchema<Output>,
  call: PromptCall,
): BuiltPrompt<Output> {
  const { task } = prompt;
  const { scope, brand, data = [], images = [], request } = call;
  checkOwner(task, scope, brand, 'the brand block');
  data.forEach((piece, index) => {
    checkOwner(task, scope, piece, `data block ${String(index + 1)}`);
  });
  images.forEach((piece, index) => {
    checkOwner(task, scope, piece, `image ${String(index + 1)}`);
  });
  if (request.trim() === '') throw new Error(`${task}: a prompt needs a request`);
  if (data.some(({ label }) => label.trim().toLowerCase() === REQUEST_LABEL)) {
    throw new Error(`${task}: a data block can't be labelled "${REQUEST_LABEL}": the request is`);
  }

  const instructions = [prompt.rules.text, brandBlock(task, brand), prompt.text].join('\n\n');
  if (ID.test(instructions) || TIMESTAMP.test(instructions)) {
    throw new Error(
      `${task}: the stable part of the prompt holds an id or a timestamp, so it would change between calls and miss the cache`,
    );
  }
  const webSearch = call.webSearch === true;
  const hash = createHash('sha256')
    .update(JSON.stringify([task, prompt.version, webSearch, instructions]))
    .digest('hex');

  return {
    definition: { name: task, promptVersion: prompt.version, instructions, output },
    input: {
      scope,
      data: [
        ...data.map(({ label, text }) => ({ label, text })),
        { label: REQUEST_LABEL, text: request },
      ],
      images: images.map(({ label, image }) => ({ label, image })),
      webSearch,
    },
    cacheKey: `${scope.workspaceId}:${hash}`,
  };
}
