// The cap rule (#431, §22 Controls 8; the amounts are §02's Running out and limits, in config/plans.ts): before every
// AI call, the global daily cap across every workspace, then the workspace's monthly ceiling (its plan's, or the one
// Zeus raised it to). From `warnAtPercent` of either a warning; at 100% the call doesn't start, and the reason the
// person reads is the plain "contact us" one, with no amount in it. Pure: the spends come in, the verdict goes out;
// `createCostCap` (./cost-cap.ts) reads them and records the cap hits.
//
// Money is whole micro-dollars (§13): a plan's AI ceiling is in dollars in both currencies, because AI is paid in
// dollars (config/plans.ts).
import { aiLimits } from '../../../../config/ai-limits.ts';
import { globalDailyAiCap, plans } from '../../../../config/plans.ts';

export type CapName = 'global-daily' | 'workspace-monthly';

/** The currency a workspace is billed in (§02: from its country, Bangladesh in taka). */
export type Currency = 'usd' | 'bdt';

/** What the check reads about a workspace: its plan, Zeus's raise, and what it has spent this month. */
export interface WorkspaceSpend {
  /** Set by billing; null until it has, which holds the workspace to Starter's ceiling. */
  readonly plan: string | null;
  /** Unknown until the workspace records one: then the lower of the plan's two ceilings applies. */
  readonly currency?: Currency;
  /** Zeus's raise, in micro-dollars; null when the plan's ceiling applies. */
  readonly aiCeilingMicroUsd: number | null;
  /** What the workspace's calls cost this month, in micro-dollars. */
  readonly spentMicroUsd: number;
}

export interface CapLimits {
  /** Across every workspace, per UTC day, in micro-dollars. */
  readonly globalDailyMicroUsd: number;
  /** The share of a cap, in percent, from which each call warns. */
  readonly warnAtPercent: number;
}

/** The limits from config: §02's global daily cap, and the warning share from config/ai-limits.ts. */
export const capLimits: CapLimits = {
  globalDailyMicroUsd: globalDailyAiCap,
  warnAtPercent: aiLimits.warnAtPercent,
};

export type CapCheck =
  | { readonly ok: true; readonly warnings: readonly CapName[] }
  | {
      readonly ok: false;
      readonly cap: CapName;
      /** What the person reads: plain words, no amount. */
      readonly reason: string;
      /** For Zeus's alert only (the cap-hit note): the spend and the limit it reached, in micro-dollars. */
      readonly spentMicroUsd: number;
      readonly limitMicroUsd: number;
    };

/** §22's plain reason, the same for both caps: the person can't lift either, and isn't told the amounts. */
export const CAP_PAUSED_REASON =
  'Generation is paused: this workspace has reached its AI limit for now. Please contact us to go on.';

function isPlanName(plan: string): plan is keyof typeof plans {
  return Object.hasOwn(plans, plan);
}

function checkedSpend(name: string, spent: number): number {
  if (!Number.isSafeInteger(spent) || spent < 0) {
    throw new Error(
      `${name}: expected a spend of 0 or more whole micro-dollars, got ${String(spent)}`,
    );
  }
  return spent;
}

/** The workspace's monthly ceiling in micro-dollars: Zeus's raise when there is one, else its plan's. */
export function workspaceCeiling(workspace: Omit<WorkspaceSpend, 'spentMicroUsd'>): number {
  const raised = workspace.aiCeilingMicroUsd;
  if (raised !== null) {
    if (!Number.isSafeInteger(raised) || raised <= 0) {
      throw new Error(`a raised ceiling is more than 0 whole micro-dollars, got ${String(raised)}`);
    }
    return raised;
  }
  // Zeus, on #403 (2026-11-26): a workspace billing hasn't given a plan yet is held to Starter's amounts.
  const planName = workspace.plan ?? 'starter';
  if (!isPlanName(planName)) {
    throw new Error(`no AI ceiling for the plan "${planName}" in config/plans.ts`);
  }
  const { usd, bdt } = plans[planName].prices;
  if (workspace.currency === 'usd') return usd.aiCeiling;
  if (workspace.currency === 'bdt') return bdt.aiCeiling;
  return Math.min(usd.aiCeiling, bdt.aiCeiling);
}

/** Whether `spent` is at `warnAtPercent` of `limit` or past it, in whole numbers so nothing rounds. */
function reachesWarning(spent: number, limit: number, warnAtPercent: number): boolean {
  return BigInt(spent) * 100n >= BigInt(limit) * BigInt(warnAtPercent);
}

/**
 * Whether the next AI call may start: paused at 100% of either cap (the global one first, since it pauses every
 * workspace), and otherwise the caps it has passed `warnAtPercent` of.
 */
export function checkAiCaps(
  input: { readonly workspace: WorkspaceSpend; readonly globalSpentMicroUsd: number },
  limits: CapLimits = capLimits,
): CapCheck {
  const globalSpent = checkedSpend('global spend', input.globalSpentMicroUsd);
  const workspaceSpent = checkedSpend('workspace spend', input.workspace.spentMicroUsd);
  const ceiling = workspaceCeiling(input.workspace);
  const caps: readonly { cap: CapName; spent: number; limit: number }[] = [
    { cap: 'global-daily', spent: globalSpent, limit: limits.globalDailyMicroUsd },
    { cap: 'workspace-monthly', spent: workspaceSpent, limit: ceiling },
  ];
  for (const { cap, spent, limit } of caps) {
    if (spent >= limit) {
      return {
        ok: false,
        cap,
        reason: CAP_PAUSED_REASON,
        spentMicroUsd: spent,
        limitMicroUsd: limit,
      };
    }
  }
  const warnings = caps
    .filter(({ spent, limit }) => reachesWarning(spent, limit, limits.warnAtPercent))
    .map(({ cap }) => cap);
  return { ok: true, warnings };
}
