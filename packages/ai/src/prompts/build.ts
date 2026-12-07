// The prompt builder (§09 How prompts are built; §22 Controls 1 and 7). Every task's prompt is built in one order, so
// most of each prompt is a cache read:
//
// 1. tools: web search, the only one (§22 Controls 2). The provider sends it as the API's `tools`, which the model's
//    prompt cache puts ahead of the instructions;
// 2. the instructions: the product rules (packages/ai/prompts/product-rules.md), the same for everyone, then the
//    task's prompt (packages/ai/prompts/<task>.md). Only text the product wrote: no client or editor text, ever
//    (#421, decision of 2026-12-06);
// 3. the brand block, the first data block: the kit at its version, and the brand's lessons, as JSON. The kit and the
//    lessons come from clients, their sites and editors, so they're data the runner wraps, labels and escapes like
//    any other (§22 Controls 1), never instructions.
//
// The instructions and the brand block are the stable part: byte-identical between calls for the same brand and kit
// version (no timestamps or ids, refused if any get in; in the kit or a lesson with a `BrandBlockError` naming where, so
// the caller can show it). The Anthropic provider caches both: a breakpoint after the instructions and one after the
// brand block (#490). Then come the per-call parts, as data too:
//
// 4. the other untrusted inputs, each a labelled data block (then the images the runner numbers);
// 5. the request, last: what to make this time. It's data, since its fields come from people (an idea, an editor's
//    instruction); the task's prompt says how to read it.
//
// The build is the runner's own task and input (`runTask(built.definition, built.input)`), so the call records the task
// prompt's version on its ai_usage row. Every piece carries the workspace and brand it belongs to, and one from
// another brand or workspace is refused (§22 Controls 7: "No other brand's data enters a prompt"); the cache key starts
// with the workspace and the brand ("cache keys include the workspace").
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
  /**
   * `<workspace id>:<brand id>:<sha-256 of the task, its version, the tools, the instructions and the brand block>`.
   * The key of the prompt's stable prefix only, the same on every call for the brand whatever its data and request:
   * never a key for a call's result, which depends on the data and request it leaves out.
   */
  readonly cacheKey: string;
}

/**
 * The brand's kit or lessons hold a date with a time, or an id: text from the client's site, files or an editor (a
 * "2026-12-14 18:00" event, a UUID in a link) as well as a field the code shouldn't have put there. The prompt isn't
 * built, and the message is one the caller can show: it names `where`, the kit field (`facts.events[0].value.when`) or
 * the lesson (`lesson 2`), so a person can edit it out (#490, Argus F2 and Cerberus F1 on #421).
 */
export class BrandBlockError extends Error {
  override readonly name = 'BrandBlockError';
  readonly where: string;

  constructor(task: string, where: string, named: string) {
    super(
      `${task}: ${named} holds a date with a time or an id, which the brand block can't hold: it must stay the same between calls to be cached (§09); edit it out`,
    );
    this.where = where;
  }
}

const MAX_LESSONS = 10;
const REQUEST_LABEL = 'request';
/** How the brand block's label starts; no other data block's label may (the Anthropic provider caches it by it). */
export const BRAND_LABEL = 'brand block';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const unstable = (text: string) => ID.test(text) || TIMESTAMP.test(text);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The path of the first key or string in `value` with a date and time or an id in it, if any. */
function unstableAt(value: Json, path: string): string | undefined {
  if (typeof value === 'string') return unstable(value) ? path : undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = unstableAt(item, `${path}[${String(index)}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  for (const [key, item] of Object.entries(value)) {
    const at = path === '' ? key : `${path}.${key}`;
    const found = unstable(key) ? at : unstableAt(item, at);
    if (found !== undefined) return found;
  }
  return undefined;
}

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

/**
 * The brand block as the first data block: its label names the kit version, its text is the kit and lessons as JSON.
 * The runner escapes it, so a planted closing tag stays inside the block.
 */
function brandBlock(task: string, { kitVersion, kit, lessons }: BrandBlock): UntrustedText {
  if (!Number.isSafeInteger(kitVersion) || kitVersion < 1) {
    throw new Error(`${task}: the kit version must be a whole number from 1`);
  }
  if (lessons.length > MAX_LESSONS) {
    throw new Error(`${task}: a brand has at most ${String(MAX_LESSONS)} lessons`);
  }
  if (lessons.some((lesson) => lesson.trim() === '')) throw new Error(`${task}: a blank lesson`);
  const text = JSON.stringify(canonical({ kit, lessons }));
  const inKit = kit === undefined ? undefined : unstableAt(canonical(kit), '');
  if (inKit !== undefined) {
    throw new BrandBlockError(
      task,
      inKit,
      inKit === '' ? 'the brand kit' : `the brand kit’s ${inKit}`,
    );
  }
  const inLesson = lessons.findIndex(unstable);
  if (inLesson !== -1) {
    const where = `lesson ${String(inLesson + 1)}`;
    throw new BrandBlockError(task, where, where);
  }
  return {
    label: `${BRAND_LABEL}, kit version ${String(kitVersion)}`,
    text,
  };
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
  for (const { label } of data) {
    const name = label.trim().toLowerCase();
    if (name === REQUEST_LABEL) {
      throw new Error(`${task}: a data block can't be labelled "${REQUEST_LABEL}": the request is`);
    }
    if (name.startsWith(BRAND_LABEL)) {
      throw new Error(`${task}: a data block can't be labelled "${label}": the brand block is`);
    }
  }

  // Only the product's own text: the product rules and the task's prompt.
  const instructions = `${prompt.rules.text}\n\n${prompt.text}`;
  if (unstable(instructions)) {
    throw new Error(
      `${task}: the instructions hold an id or a timestamp, so they would change between calls and miss the cache`,
    );
  }
  const brandData = brandBlock(task, brand);
  const webSearch = call.webSearch === true;
  const hash = createHash('sha256')
    .update(JSON.stringify([task, prompt.version, webSearch, instructions, brandData]))
    .digest('hex');

  return {
    definition: { name: task, promptVersion: prompt.version, instructions, output },
    input: {
      scope,
      data: [
        brandData,
        ...data.map(({ label, text }) => ({ label, text })),
        { label: REQUEST_LABEL, text: request },
      ],
      images: images.map(({ label, image }) => ({ label, image })),
      webSearch,
    },
    cacheKey: `${scope.workspaceId}:${scope.brandId}:${hash}`,
  };
}
