import { z } from 'zod';
import type { AiScope, createRunner, TaskDefinition } from '../runner.ts';

type RunTask = ReturnType<typeof createRunner>['runTask'];

export const SourceDocumentSchema = z.never();
export const ExtractSourceOutputSchema = z.never();
export const ExtractedSourceSchema = z.never();

export interface SourceDocument {
  readonly kind: 'file' | 'website';
  readonly ref: string;
  readonly readOn: string;
  readonly text: string;
}

interface ExtractedFact {
  kind: string;
  text: string;
  evidence: string;
  source: 'file' | 'website';
  ref: string;
  price: { what: string; price: string; checkedOn: string } | null;
}

export interface ExtractedSource {
  source: { kind: 'file' | 'website'; ref: string; readOn: string };
  facts: ExtractedFact[];
  voice: { toneWords: string[]; phrases: string[]; hashtags: string[]; languages: string[] };
  dropped: number;
}

export const extractSourceTask: TaskDefinition<unknown> = {
  name: 'extractSource',
  promptVersion: 0,
  instructions: '',
  output: ExtractSourceOutputSchema,
};

export function extractSource(
  _runTask: RunTask,
  _input: { scope: AiScope; source: SourceDocument },
): Promise<ExtractedSource> {
  return Promise.reject(new Error('not built yet'));
}
