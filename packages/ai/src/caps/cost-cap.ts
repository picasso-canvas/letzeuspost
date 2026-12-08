// The check before every AI call (#431, §22 Controls 8): `withCostCap` wraps the runner's `runTask`, so a task
// module's call starts only after `createCostCap` has read the workspace's spend this month and every workspace's spend
// today and `checkAiCaps` let it through. A paused call throws `AiCapError` with the plain "contact us" reason and
// never reaches the model; the cap hit goes to the workspace's policy event log for Zeus's alert (§22 Controls 9),
// once per cap and period (`recordCapHit` in @lzp/db). A spend that can't be read stops the call too: a cap that can't
// be checked is not passed.
//
// Periods are UTC: the calendar month for a workspace's ceiling (there is no billing day yet, §02), the day for the
// global cap, whose total the database adds up by its own clock (0017's `ai_spend_today()`, the one way the app role
// sees past its workspace, as a single number). The reads come in as dependencies, so this package doesn't hold a database handle and a test can make
// the limits tiny.
import type { AiScope } from '../runner.ts';
import type { RunTask } from '../tasks/shared.ts';
import {
  capLimits,
  checkAiCaps,
  type CapCheck,
  type CapLimits,
  type CapName,
  type WorkspaceSpend,
} from './check.ts';

/** A cap hit as the policy event log takes it: the rule, a note for Zeus, and when the cap's period began. */
export interface CapHit {
  readonly rule: 'monthly-cap' | 'global-daily-cap';
  readonly note: string;
  readonly since: Date;
}

export interface CostCapDeps {
  /** The workspace's plan, raised ceiling, and what its calls cost since `since`, through `db.forWorkspace`. */
  readonly workspaceSpend: (ctx: { workspaceId: string }, since: Date) => Promise<WorkspaceSpend>;
  /**
   * What every workspace's calls cost today (the UTC day), in micro-dollars, read in the scope of the workspace being
   * checked: @lzp/db's `globalAiSpendToday`.
   */
  readonly globalSpend: (ctx: { workspaceId: string }) => Promise<number>;
  /** Writes the hit in the workspace whose call it paused, once per cap and period. */
  readonly recordCapHit: (ctx: { workspaceId: string }, hit: CapHit) => Promise<unknown>;
  /** Told on each call that starts at or past the warning share of a cap. */
  readonly warn: (scope: AiScope, warnings: readonly CapName[]) => void;
  readonly now?: () => Date;
  readonly limits?: CapLimits;
}

export type CostCap = (scope: AiScope) => Promise<CapCheck>;

/** A call the cost caps paused. Its message is the plain reason the person reads. */
export class AiCapError extends Error {
  override readonly name = 'AiCapError';
  readonly cap: CapName;

  constructor(message: string, cap: CapName) {
    super(message);
    this.cap = cap;
  }
}

const RULES: Readonly<Record<CapName, CapHit['rule']>> = {
  'workspace-monthly': 'monthly-cap',
  'global-daily': 'global-daily-cap',
};

/** Micro-dollars as dollars and cents, for Zeus's note. */
function usd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(2)}`;
}

/** The day, as 2026-12-08. */
function day(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function capHitNote(cap: CapName, since: Date, spent: number, limit: number): string {
  const amounts = `${usd(spent)} of ${usd(limit)}`;
  return cap === 'workspace-monthly'
    ? `The workspace’s AI spend since ${day(since)} (UTC) reached its monthly ceiling: ${amounts}. Generation is paused until the month ends or the ceiling is raised.`
    : `AI spend across every workspace on ${day(since)} (UTC) reached the global daily cap: ${amounts}. Generation is paused for every workspace until the day ends.`;
}

/** The check `withCostCap` runs before each call: reads both spends, checks them, and records a hit or warns. */
export function createCostCap(deps: CostCapDeps): CostCap {
  const now = deps.now ?? (() => new Date());
  const limits = deps.limits ?? capLimits;
  return async (scope) => {
    const at = now();
    const monthStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
    const dayStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
    const ctx = { workspaceId: scope.workspaceId };
    // The spends are read here, before the call, and its cost lands in `ai_usage` only after it: calls already running
    // aren't counted yet, so a cap can be overshot by a few calls, bounded by the AI jobs a workspace runs at once (4,
    // the `ai` queue's group concurrency) and, for the global cap, by all workspaces' running calls. A small overshoot
    // is accepted for now (Argus F2 and Cerberus F2 on #431).
    const [workspace, globalSpentMicroUsd] = await Promise.all([
      deps.workspaceSpend(ctx, monthStart),
      deps.globalSpend(ctx),
    ]);
    const check = checkAiCaps({ workspace, globalSpentMicroUsd }, limits);
    if (!check.ok) {
      const since = check.cap === 'workspace-monthly' ? monthStart : dayStart;
      await deps.recordCapHit(ctx, {
        rule: RULES[check.cap],
        note: capHitNote(check.cap, since, check.spentMicroUsd, check.limitMicroUsd),
        since,
      });
    } else if (check.warnings.length > 0) {
      deps.warn(scope, check.warnings);
    }
    return check;
  };
}

/** `runTask`, with the cost caps checked before every call: a paused one throws `AiCapError` and never starts. */
export function withCostCap(runTask: RunTask, costCap: CostCap): RunTask {
  return async (task, input) => {
    const check = await costCap(input.scope);
    if (!check.ok) throw new AiCapError(check.reason, check.cap);
    return runTask(task, input);
  };
}
