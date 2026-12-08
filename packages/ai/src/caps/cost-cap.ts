// The check before every AI call (#431). Not written yet: the failing tests come first.
import type { AiScope } from '../runner.ts';
import type { RunTask } from '../tasks/shared.ts';
import type { CapCheck, CapLimits, CapName, WorkspaceSpend } from './check.ts';

export interface CapHit {
  readonly rule: 'monthly-cap' | 'global-daily-cap';
  readonly note: string;
  readonly since: Date;
}

export interface CostCapDeps {
  readonly workspaceSpend: (ctx: { workspaceId: string }, since: Date) => Promise<WorkspaceSpend>;
  readonly globalSpend: (since: Date) => Promise<number>;
  readonly recordCapHit: (ctx: { workspaceId: string }, hit: CapHit) => Promise<unknown>;
  readonly warn: (scope: AiScope, warnings: readonly CapName[]) => void;
  readonly now?: () => Date;
  readonly limits?: CapLimits;
}

export type CostCap = (scope: AiScope) => Promise<CapCheck>;

export class AiCapError extends Error {
  override readonly name = 'AiCapError';
  readonly cap: CapName;

  constructor(message: string, cap: CapName) {
    super(message);
    this.cap = cap;
  }
}

export function createCostCap(_deps: CostCapDeps): CostCap {
  return () => Promise.resolve({ ok: true, warnings: [] });
}

export function withCostCap(runTask: RunTask, _costCap: CostCap): RunTask {
  return runTask;
}
