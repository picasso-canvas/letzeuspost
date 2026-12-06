// The prompt builder (§09 How prompts are built). Not built yet: the tests come first.
import type { OutputSchema } from '../provider.ts';
import type {
  AiScope,
  TaskDefinition,
  TaskInput,
  UntrustedImage,
  UntrustedText,
} from '../runner.ts';
import type { TaskPrompt } from './load.ts';

export interface Scoped {
  readonly scope: AiScope;
}

export interface BrandBlock extends Scoped {
  readonly kitVersion: number;
  readonly kit: unknown;
  readonly lessons: readonly string[];
}

export interface PromptCall extends Scoped {
  readonly brand: BrandBlock;
  readonly data?: readonly (UntrustedText & Scoped)[];
  readonly images?: readonly (UntrustedImage & Scoped)[];
  readonly request: string;
  readonly webSearch?: boolean;
}

export interface BuiltPrompt<Output> {
  readonly definition: TaskDefinition<Output>;
  readonly input: TaskInput;
  readonly cacheKey: string;
}

export function buildPrompt<Output>(
  prompt: TaskPrompt,
  output: OutputSchema<Output>,
  call: PromptCall,
): BuiltPrompt<Output> {
  throw new Error(`not built yet (${prompt.task} ${typeof output} ${call.request})`);
}
