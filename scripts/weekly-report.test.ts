import { describe, expect, it } from 'vitest';
import {
  auditMain,
  isoWeek,
  countRetries,
  estimateMinutes,
  monthDays,
  monthEstimate,
  renderReport,
  type LogEntry,
  type MainCommit,
  parseEvalsResult,
  pickEvals,
  parseReportArgs,
} from './weekly-report.ts';

const commit = (sha: string, at: string, subject: string): MainCommit => ({ sha, at, subject });
const merged = (pr: number, at: string, mergeCommit?: string): LogEntry[] => [
  {
    at,
    pr,
    sha: 'h'.repeat(40),
    result: 'merged',
    tier: 'sensitive',
    reviewers: ['argus:pass', 'cerberus:pass'],
  },
  ...(mergeCommit ? [{ at, pr, result: 'merge-commit', mergeCommit }] : []),
];

describe('isoWeek', () => {
  it('names the ISO week', () => {
    expect(isoWeek(new Date('2026-11-07T12:00:00Z'))).toBe('2026-W45');
    expect(isoWeek(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
  });
});

describe('auditMain', () => {
  const log = [
    ...merged(45, '2026-11-07T05:00:31Z', 'a'.repeat(40)),
    ...merged(47, '2026-11-07T06:00:00Z'),
  ];

  it('accepts commits that came through the gate, by merge commit or by PR number', () => {
    const commits = [
      commit('b'.repeat(40), '2026-11-07T06:00:05Z', '[H0] Risk gate (#47)'),
      commit('a'.repeat(40), '2026-11-07T05:00:35Z', '[H0] Settings (#45)'),
    ];
    expect(auditMain(commits, log)).toEqual([]);
  });

  it('flags a commit on main the gate never merged', () => {
    const commits = [
      commit('d'.repeat(40), '2026-11-07T07:10:00Z', 'looks like a PR (#99)'),
      commit('c'.repeat(40), '2026-11-07T07:00:00Z', 'quick fix pushed straight to main'),
      commit('a'.repeat(40), '2026-11-07T05:00:35Z', '[H0] Settings (#45)'),
    ];
    expect(auditMain(commits, log).map((c) => c.sha[0])).toEqual(['d', 'c']);
  });

  it('ignores commits from before the first gated merge (the bootstrap merges)', () => {
    const commits = [
      commit('a'.repeat(40), '2026-11-07T05:00:35Z', '[H0] Settings (#45)'),
      commit('e'.repeat(40), '2026-11-07T04:00:00Z', 'bootstrap (#42)'),
    ];
    expect(auditMain(commits, log)).toEqual([]);
  });

  it('treats a log with no merge commit as "no gate yet", not as a breach', () => {
    expect(auditMain([commit('f'.repeat(40), '2026-11-07T04:00:00Z', 'x')], [])).toEqual([]);
  });
});

describe('renderReport', () => {
  it('lists merges with tier, reviews and result, and puts any breach first', () => {
    const text = renderReport({
      week: '2026-W45',
      merges: merged(45, '2026-11-07T05:00:31Z', 'a'.repeat(40)),
      titles: { 45: '[H0] Settings' },
      unknown: [commit('c'.repeat(40), '2026-11-07T07:00:00Z', 'pushed straight to main')],
      froze: true,
      openSensitive: [{ number: 50, title: 'x' }],
      needsZeus: [{ number: 35, title: "[H0] Zeus's setup" }],
      guardrailHits: { 'pre-tool-use: git push': 2 },
    });
    expect(text.indexOf('Commits on main that skipped the merge gate')).toBeLessThan(
      text.indexOf('Merged'),
    );
    expect(text).toContain('AGENTS_PAUSED was set to true');
    expect(text).toContain(
      '| #45 | [H0] Settings | sensitive | argus:pass, cerberus:pass | merged as aaaaaaa |',
    );
    expect(text).toContain('#50');
    expect(text).toContain('#35');
    expect(text).toContain('pre-tool-use: git push | 2');
  });

  it('lists the lessons: each repeated finding type, its prevention, or that it has none yet', () => {
    const base = {
      week: '2026-W46',
      merges: [],
      titles: {},
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
    };
    const text = renderReport({
      ...base,
      lessons: [
        {
          type: 'evidence',
          prs: [130, 134],
          findings: 3,
          blocking: 2,
          approximate: false,
          prevention: 'Ship refuses evidence without the head commit',
          status: 'Planned',
        },
        {
          type: 'correctness',
          prs: [130, 140],
          findings: 2,
          blocking: 0,
          approximate: true,
          prevention: null,
          status: null,
        },
      ],
    });
    expect(text).toContain('## Lessons');
    expect(text).toContain(
      '| `evidence` | 2 (#130, #134) | 3 (2 blocking) | Ship refuses evidence without the head commit | Planned |',
    );
    expect(text).toContain(
      '| `correctness` | 2 (#130, #140) | 2 (0 blocking), approximate | none yet: Athena proposes one | — |',
    );
    expect(text.indexOf('## Lessons')).toBeLessThan(text.indexOf('🦉 Athena'));
    expect(renderReport({ ...base, lessons: [] })).toContain(
      'No finding type was found on 2 or more PRs.',
    );
  });
});

describe('auditMain: first-parent history, not dates', () => {
  // newest first, as `git log --first-parent` prints them
  const gated = 'a'.repeat(40);
  const log = [...merged(45, '2026-11-07T05:00:31Z', gated), ...merged(47, '2026-11-07T06:00:00Z')];

  it('flags a backdated direct push made after the first gated merge', () => {
    const commits = [
      commit('z'.repeat(40), '2026-01-01T00:00:00Z', 'backdated push'),
      commit(gated, '2026-11-07T05:00:35Z', '[H0] Settings (#45)'),
      commit('b'.repeat(40), '2026-11-07T04:00:00Z', 'bootstrap (#42)'),
    ];
    expect(auditMain(commits, log).map((c) => c.sha[0])).toEqual(['z']);
  });

  it('accepts a (#n) only for a merged PR with no merge-commit entry, and only once', () => {
    const commits = [
      commit('d'.repeat(40), '2026-11-07T07:00:00Z', 'reuses (#47)'),
      commit('c'.repeat(40), '2026-11-07T06:00:05Z', '[H0] Risk gate (#47)'),
      commit('e'.repeat(40), '2026-11-07T05:30:00Z', 'pretends (#45)'),
      commit(gated, '2026-11-07T05:00:35Z', '[H0] Settings (#45)'),
    ];
    expect(auditMain(commits, log).map((c) => c.sha[0])).toEqual(['d', 'e']);
  });
});

describe('auditMain: gated merges must stay on main', () => {
  it('flags a logged merge commit that is missing from the first-parent line', () => {
    const log = [
      ...merged(45, '2026-11-07T05:00:31Z', 'a'.repeat(40)),
      ...merged(47, '2026-11-07T06:00:00Z', 'b'.repeat(40)),
    ];
    // a crafted merge made main's first-parent line skip both gated merges
    const commits = [
      commit('x'.repeat(40), '2026-11-07T08:00:00Z', 'Merge branch main'),
      commit('e'.repeat(40), '2026-11-07T04:00:00Z', 'bootstrap (#42)'),
    ];
    const flagged = auditMain(commits, log);
    expect(flagged.map((c) => c.sha[0])).toEqual(['a', 'b']);
    expect(flagged[0]?.subject).toMatch(/missing from main/);
  });
});

describe('parseReportArgs', () => {
  it('reads --since, --create and --no-freeze, and refuses anything else', () => {
    expect(parseReportArgs([])).toEqual({ since: null, create: false, freeze: true });
    expect(parseReportArgs(['--since', '2026-11-01', '--create', '--no-freeze'])).toEqual({
      since: '2026-11-01',
      create: true,
      freeze: false,
    });
    expect(() => parseReportArgs(['--creat'])).toThrow(/unknown option: --creat/);
    expect(() => parseReportArgs(['--no-freez'])).toThrow(/unknown option/);
    expect(() => parseReportArgs(['--since'])).toThrow(/--since needs a date/);
    expect(() => parseReportArgs(['--since', 'last week'])).toThrow(/--since needs a date/);
    expect(() => parseReportArgs(['extra'])).toThrow(/unexpected argument/);
  });
});

describe('renderReport: staging (Zeus, 2026-11-07)', () => {
  it('says which branch each merge went into', () => {
    const report = renderReport({
      week: '2026-W45',
      merges: [
        {
          at: '2026-11-07T10:00:00Z',
          pr: 70,
          result: 'merged',
          tier: 'routine',
          reviewers: [],
          base: 'staging',
        },
        {
          at: '2026-11-07T11:00:00Z',
          pr: 75,
          result: 'merged',
          tier: 'sensitive',
          reviewers: ['argus:pass@abc1234'],
          base: 'main',
        },
      ],
      titles: { 70: '[M0] Workspaces', 75: '[Batch] 5 tasks' },
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
    });
    expect(report).toContain('| #70 | [M0] Workspaces | routine |  | merged into staging |');
    expect(report).toContain(
      '| #75 | [Batch] 5 tasks | sensitive | argus:pass@abc1234 | merged into main |',
    );
  });
});

describe('auditMain: staging merges (#63 review)', () => {
  it("doesn't report a merge into staging as missing from main", () => {
    const log: LogEntry[] = [
      {
        at: '2026-11-07T10:00:00Z',
        pr: 70,
        result: 'merge-commit',
        base: 'staging',
        mergeCommit: 's'.repeat(40),
      },
    ];
    expect(auditMain([commit('m'.repeat(40), '2026-11-07T09:00:00Z', 'x')], log)).toEqual([]);
  });
});

describe('renderReport: review retries (#158)', () => {
  it('counts the reviews that needed a retry this week', () => {
    const text = renderReport({
      week: '2026-W46',
      merges: [],
      titles: {},
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
      reviewRetries: 2,
    });
    expect(text).toContain(
      "Review answers that needed a retry (didn't start with its verdict line): 2.",
    );
  });
});

describe('countRetries (Argus F4 on #165)', () => {
  it("counts the week's retries from the log, leaving out older ones and ones without a time", () => {
    const since = new Date('2026-11-09T00:00:00Z');
    expect(
      countRetries(
        [
          { at: '2026-11-10T08:00:00Z' },
          { at: '2026-11-08T23:59:59Z' },
          {},
          { at: '2026-11-09T00:00:00Z' },
        ],
        since,
      ),
    ).toBe(2);
  });
});

describe('renderReport: batches by feature (#139)', () => {
  it('names the feature a batch merged', () => {
    const text = renderReport({
      week: '2026-W46',
      merges: [
        {
          at: '2026-11-12T05:00:00Z',
          pr: 160,
          sha: 'h'.repeat(40),
          result: 'merged',
          tier: 'sensitive',
          base: 'main',
          kind: 'batch',
          reviewers: ['argus:pass'],
        },
      ],
      titles: { 160: '[Batch] 5 tasks' },
      batchFeatures: { 160: ['data'] },
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
    });
    expect(text).toContain('| #160 | [Batch] 5 tasks (feature: data) | sensitive |');
  });
});

describe('estimateMinutes (#160)', () => {
  it('bills each run as its whole minutes, at least one, the way GitHub bills a one-job workflow', () => {
    expect(
      estimateMinutes([
        { started: '2026-11-10T08:00:00Z', updated: '2026-11-10T08:00:17Z' },
        { started: '2026-11-10T08:00:00Z', updated: '2026-11-10T08:02:01Z' },
        { started: '2026-11-10T08:00:00Z', updated: '2026-11-10T08:00:00Z' },
        { started: 'bad', updated: '2026-11-10T08:00:00Z' },
      ]),
    ).toBe(5);
  });

  it('shows the month so far against the free minutes', () => {
    const text = renderReport({
      week: '2026-W46',
      merges: [],
      titles: {},
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
      actionsMinutes: { month: '2026-11', minutes: 1234 },
    });
    expect(text).toContain(
      'Actions minutes this month (2026-11, estimated from run times): about 1234 of the 2,000 free.',
    );
  });
});

describe("the month's minutes, a day at a time (Argus F1 on #168)", () => {
  it('lists every day of the month up to today, so no query nears the 1,000-run cap', () => {
    expect(monthDays(new Date('2026-11-03T10:00:00Z'))).toEqual([
      '2026-11-01',
      '2026-11-02',
      '2026-11-03',
    ]);
  });

  it('adds the days up, and says "at least" when a day reached the cap', () => {
    const run = { started: '2026-11-10T08:00:00Z', updated: '2026-11-10T08:01:30Z' };
    expect(
      monthEstimate([
        { runs: [run, run], total: 2 },
        { runs: [run], total: 1 },
      ]),
    ).toEqual({
      minutes: 6,
      capped: false,
    });
    expect(monthEstimate([{ runs: [run], total: 1200 }])).toEqual({ minutes: 2, capped: true });
  });

  it('counts a run once when it comes back on two pages, and notices a day still short of its total (Argus F1 on #168)', () => {
    const at = { started: '2026-11-10T08:00:00Z', updated: '2026-11-10T08:01:30Z' };
    const a = { id: 1, ...at };
    const b = { id: 2, ...at };
    expect(monthEstimate([{ runs: [a, b, a], total: 2 }])).toEqual({ minutes: 4, capped: false });
    // Three rows, but only two different runs, of a day with three: a run was missed.
    expect(monthEstimate([{ runs: [a, b, a], total: 3 }])).toEqual({ minutes: 4, capped: true });
    // A row with no id can't be matched with another, so each counts.
    expect(monthEstimate([{ runs: [at, at], total: 2 }])).toEqual({ minutes: 4, capped: false });
  });

  it('shows "at least" in the report when capped', () => {
    const text = renderReport({
      week: '2026-W46',
      merges: [],
      titles: {},
      unknown: [],
      froze: false,
      openSensitive: [],
      needsZeus: [],
      guardrailHits: {},
      actionsMinutes: { month: '2026-11', minutes: 1234, capped: true },
    });
    expect(text).toContain('at least 1234 of the 2,000 free');
  });
});

describe('the product evals section (#519)', () => {
  const live = {
    mode: 'live',
    ok: false,
    costMicroUsd: 4_250_000,
    suites: [
      { suite: 'policy', passed: 12, total: 12, passRate: 1, threshold: 1, ok: true },
      { suite: 'quality', passed: 100, total: 120, passRate: 100 / 120, threshold: 0.9, ok: false },
    ],
  };
  const base = {
    week: '2026-W50',
    merges: [],
    titles: {},
    unknown: [],
    froze: false,
    openSensitive: [],
    needsZeus: [],
    guardrailHits: {},
  };

  it('parses a live result and refuses anything else', () => {
    expect(parseEvalsResult(JSON.stringify(live))?.suites).toHaveLength(2);
    expect(parseEvalsResult(JSON.stringify({ ...live, mode: 'mock' }))).toBeUndefined();
    expect(parseEvalsResult(JSON.stringify({ ...live, suites: 'x' }))).toBeUndefined();
    expect(parseEvalsResult(JSON.stringify({ ...live, costMicroUsd: -1 }))).toBeUndefined();
    expect(parseEvalsResult('not json')).toBeUndefined();
    expect(parseEvalsResult('null')).toBeUndefined();
  });

  it('shows the latest live run: each suite, its pass rate against its threshold, and the cost', () => {
    const text = renderReport({
      ...base,
      evals: { at: '2026-12-07T03:00:00Z', result: live as never },
    });
    expect(text).toContain('## Product evals');
    expect(text).toContain('2026-12-07');
    expect(text).toContain('| `policy` | 12/12 | 100% | 100% | pass |');
    expect(text).toContain('| `quality` | 100/120 | 83.3% | 90% | FAIL |');
    expect(text).toContain('$4.25');
    expect(text).not.toContain('product evals are added as they start');
  });

  it('keeps a suite name from breaking the table', () => {
    const odd = { ...live, suites: [{ ...live.suites[0], suite: 'po`l|icy\nx' }] };
    const text = renderReport({
      ...base,
      evals: { at: '2026-12-07T03:00:00Z', result: odd as never },
    });
    expect(text).toContain('| `policyx` | 12/12 | 100% | 100% | pass |');
  });

  it('takes the newest run that has a result, and skips a run that produced none', () => {
    const runs = [
      { databaseId: 3, createdAt: '2026-12-14T03:00:00Z' }, // exit 2: no key, nothing uploaded
      { databaseId: 2, createdAt: '2026-12-07T03:00:00Z' },
      { databaseId: 1, createdAt: '2026-11-30T03:00:00Z' },
    ];
    const seen: number[] = [];
    const picked = pickEvals(runs, (id) => {
      seen.push(id);
      return id === 3 ? undefined : JSON.stringify(live);
    });
    expect(picked).toMatchObject({ at: '2026-12-07T03:00:00Z' });
    expect(seen).toEqual([3, 2]);
  });

  it('says so when runs finished but none produced a result, and when there are no runs', () => {
    const runs = [{ databaseId: 3, createdAt: '2026-12-14T03:00:00Z' }];
    expect(pickEvals(runs, () => undefined)).toBe('no-result');
    expect(pickEvals([], () => 'x')).toBeUndefined();
    expect(renderReport({ ...base, evals: 'no-result' })).toContain(
      'Live eval runs have finished, but none produced a result.',
    );
  });

  it('reports a newest result that is not valid rather than falling back to an older one', () => {
    const runs = [
      { databaseId: 2, createdAt: '2026-12-07T03:00:00Z' },
      { databaseId: 1, createdAt: '2026-11-30T03:00:00Z' },
    ];
    expect(pickEvals(runs, (id) => (id === 2 ? 'not json' : JSON.stringify(live)))).toBe(
      'unreadable',
    );
  });

  it('says plainly when there is no live run yet, and when it could not be read', () => {
    expect(renderReport(base)).toContain('No live eval run has finished yet.');
    expect(renderReport({ ...base, evals: 'unreadable' })).toContain(
      'The latest live eval result could not be read.',
    );
  });
});
