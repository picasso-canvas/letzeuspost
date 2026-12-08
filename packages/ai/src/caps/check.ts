// The cap rule (#431). Not written yet: the failing tests come first.
import { aiLimits } from '../../../../config/ai-limits.ts';
import { globalDailyAiCap } from '../../../../config/plans.ts';

export type CapName = 'global-daily' | 'workspace-monthly';
export type Currency = 'usd' | 'bdt';

export interface WorkspaceSpend {
  readonly plan: string | null;
  readonly currency?: Currency;
  readonly aiCeilingMicroUsd: number | null;
  readonly spentMicroUsd: number;
}

export interface CapLimits {
  readonly globalDailyMicroUsd: number;
  readonly warnAtPercent: number;
}

export const capLimits: CapLimits = {
  globalDailyMicroUsd: globalDailyAiCap,
  warnAtPercent: aiLimits.warnAtPercent,
};

export type CapCheck =
  | { readonly ok: true; readonly warnings: readonly CapName[] }
  | { readonly ok: false; readonly cap: CapName; readonly reason: string };

export function workspaceCeiling(
  _workspace: Omit<WorkspaceSpend, 'spentMicroUsd'>,
  _limits: CapLimits,
): number {
  return 0;
}

export function checkAiCaps(
  _input: { readonly workspace: WorkspaceSpend; readonly globalSpentMicroUsd: number },
  _limits: CapLimits = capLimits,
): CapCheck {
  return { ok: true, warnings: [] };
}
