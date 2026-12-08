// The cap rule (#431, §22 Controls 8, §02 Running out and limits): the global daily cap first, then the workspace's
// monthly ceiling, its plan's or the one Zeus raised it to; a warning from 80%, generation paused at 100%.
import { describe, expect, it } from 'vitest';
import { capLimits, checkAiCaps, workspaceCeiling, type WorkspaceSpend } from './check.ts';

const $ = (dollars: number) => Math.round(dollars * 1_000_000);

const agencyAbroad: WorkspaceSpend = {
  plan: 'agency',
  currency: 'usd',
  aiCeilingMicroUsd: null,
  spentMicroUsd: 0,
};

describe("a workspace's monthly ceiling", () => {
  it.each([
    ['starter', 'usd', 20],
    ['agency', 'usd', 75],
    ['scale', 'usd', 250],
    ['starter', 'bdt', 15],
    ['agency', 'bdt', 50],
    ['scale', 'bdt', 125],
  ] as const)("is the %s plan's in %s: $%d", (plan, currency, dollars) => {
    expect(workspaceCeiling({ plan, currency, aiCeilingMicroUsd: null }, capLimits)).toBe(
      $(dollars),
    );
  });

  it("holds a workspace billing hasn't given a plan yet to Starter's, as storage does (Zeus, 2026-11-26)", () => {
    expect(
      workspaceCeiling({ plan: null, currency: 'usd', aiCeilingMicroUsd: null }, capLimits),
    ).toBe($(20));
  });

  it("holds a workspace with no currency to the lower of its plan's two ceilings, never the higher", () => {
    expect(workspaceCeiling({ plan: 'agency', aiCeilingMicroUsd: null }, capLimits)).toBe($(50));
    expect(workspaceCeiling({ plan: 'scale', aiCeilingMicroUsd: null }, capLimits)).toBe($(125));
  });

  it('is the one Zeus raised it to, when he has', () => {
    expect(workspaceCeiling({ ...agencyAbroad, aiCeilingMicroUsd: $(120) }, capLimits)).toBe(
      $(120),
    );
  });

  it('refuses a plan config/plans.ts has no ceiling for, rather than guess one', () => {
    expect(() =>
      workspaceCeiling({ plan: 'enterprise', currency: 'usd', aiCeilingMicroUsd: null }, capLimits),
    ).toThrow(/plan/);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a raised ceiling of %s micro-dollars', (raised) => {
    expect(() =>
      workspaceCeiling({ ...agencyAbroad, aiCeilingMicroUsd: raised }, capLimits),
    ).toThrow(/ceiling/);
  });
});

describe('checkAiCaps', () => {
  const check = (spentMicroUsd: number, globalSpentMicroUsd = 0, raised: number | null = null) =>
    checkAiCaps({
      workspace: { ...agencyAbroad, spentMicroUsd, aiCeilingMicroUsd: raised },
      globalSpentMicroUsd,
    });

  it('lets a call start with no warning below 80% of both caps', () => {
    expect(check($(60) - 1, $(80) - 1)).toEqual({ ok: true, warnings: [] });
  });

  it("warns from 80% of the workspace's ceiling and still lets the call start", () => {
    expect(check($(60))).toEqual({ ok: true, warnings: ['workspace-monthly'] });
    expect(check($(75) - 1)).toEqual({ ok: true, warnings: ['workspace-monthly'] });
  });

  it('pauses generation at 100% of the ceiling, with the plain "contact us" reason and no dollar amount', () => {
    const paused = check($(75));
    expect(paused).toMatchObject({ ok: false, cap: 'workspace-monthly' });
    if (paused.ok) throw new Error('expected a pause');
    expect(paused.reason).toMatch(/contact us/i);
    expect(paused.reason).not.toMatch(/\$|dollar|\d/);
    expect(check($(300))).toMatchObject({ ok: false, cap: 'workspace-monthly' });
  });

  it('lets the workspace go on once Zeus has raised its ceiling', () => {
    expect(check($(75), 0, $(150))).toEqual({ ok: true, warnings: [] });
    expect(check($(150), 0, $(150))).toMatchObject({ ok: false, cap: 'workspace-monthly' });
  });

  it('warns from 80% of the global daily cap ($100)', () => {
    expect(check(0, $(80))).toEqual({ ok: true, warnings: ['global-daily'] });
    expect(check($(70), $(99))).toEqual({
      ok: true,
      warnings: ['global-daily', 'workspace-monthly'],
    });
  });

  it("pauses every workspace's generation at the global daily cap, however little it has spent", () => {
    const paused = check(0, $(100));
    expect(paused).toMatchObject({ ok: false, cap: 'global-daily' });
    if (paused.ok) throw new Error('expected a pause');
    expect(paused.reason).toMatch(/contact us/i);
  });

  it('names the global cap when both are reached: it pauses everyone', () => {
    expect(check($(75), $(100))).toMatchObject({ ok: false, cap: 'global-daily' });
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses a spend of %s micro-dollars',
    (spent) => {
      expect(() => check(spent)).toThrow(/spend/);
      expect(() => check(0, spent)).toThrow(/spend/);
    },
  );

  it('takes the limits it is given, so a test can make them tiny', () => {
    const tiny = { ...capLimits, globalDailyMicroUsd: 10 };
    expect(
      checkAiCaps(
        {
          workspace: { ...agencyAbroad, aiCeilingMicroUsd: 5, spentMicroUsd: 4 },
          globalSpentMicroUsd: 0,
        },
        tiny,
      ),
    ).toEqual({ ok: true, warnings: ['workspace-monthly'] });
    expect(
      checkAiCaps(
        {
          workspace: { ...agencyAbroad, aiCeilingMicroUsd: 5, spentMicroUsd: 5 },
          globalSpentMicroUsd: 0,
        },
        tiny,
      ),
    ).toMatchObject({ ok: false, cap: 'workspace-monthly' });
    expect(
      checkAiCaps(
        { workspace: { ...agencyAbroad, spentMicroUsd: 0 }, globalSpentMicroUsd: 10 },
        tiny,
      ),
    ).toMatchObject({ ok: false, cap: 'global-daily' });
  });
});

describe('capLimits, from config', () => {
  it("is §02's: $100 a day across every workspace, a warning at 80%", () => {
    expect(capLimits.globalDailyMicroUsd).toBe($(100));
    expect(capLimits.warnAtPercent).toBe(80);
  });
});
