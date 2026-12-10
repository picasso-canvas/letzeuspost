#!/usr/bin/env node
// The weekly report (§19, #32): "Week YYYY-Wnn", for Zeus.
//   node scripts/weekly-report.ts [--since YYYY-MM-DD] [--create] [--no-freeze]
// It lists every merge with its tier, reviews and merge-gate result (from ~/.letzeuspost/merges.jsonl), open
// sensitive PRs, tasks waiting on Zeus and guardrail hits. It also checks `main`'s history against the merge log:
// a commit on `main` that didn't come through the gate sets AGENTS_PAUSED=true (unless --no-freeze) and leads the
// report. Its Lessons section lists each finding type found on 2 or more PRs, with its prevention from
// docs/ops/lessons.md (§19 Learning loop). Prints the report; --create opens it as an `audit` issue.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry.ts';
import {
  countLessons,
  lessonRows,
  parseLessonsDoc,
  readFindings,
  type LessonRow,
} from './lessons.ts';
import { REPO } from './merge-gate/collect.ts';
import { STATE_DIR } from './merge-gate/reviews.ts';
import { auditStaging } from './merge-gate/staging.ts';

export interface MainCommit {
  sha: string;
  at: string;
  subject: string;
}

export interface LogEntry {
  at: string;
  pr: number;
  result: string;
  sha?: string;
  tier?: string;
  reviewers?: string[];
  mergeCommit?: string;
  failed?: number[];
  message?: string;
  /** The branch the gate merged into (`staging` or `main`); older entries have none (main). */
  base?: string;
  /** `batch` for the PR from staging into main. */
  kind?: string;
}

export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${String(d.getUTCFullYear())}-W${String(week).padStart(2, '0')}`;
}

/**
 * Commits on `main` that the gate didn't merge. `commits` is `git log --first-parent` order (newest first). The audit
 * starts at the first commit the gate merged (its merge commit is in the log): everything after it on main's
 * first-parent line must be a gated merge. Dates aren't trusted (whoever pushes sets them). A commit passes when it is
 * a logged merge commit, or, for a merged PR whose merge commit couldn't be read back, when its subject ends in that
 * PR's `(#n)`; each such number counts once.
 */
export function auditMain(commits: readonly MainCommit[], log: readonly LogEntry[]): MainCommit[] {
  // Only merges into main belong on main's line (older entries have no base: main).
  const onMainLog = log.filter((e) => e.base === undefined || e.base === 'main');
  const mergeCommits = new Set(
    onMainLog.filter((e) => e.result === 'merge-commit').map((e) => e.mergeCommit),
  );
  // Every gated merge must still be on main's first-parent line: a crafted merge commit could otherwise step around
  // them and hide everything after it from this walk.
  const onMain = new Set(commits.map((c) => c.sha));
  const missing: MainCommit[] = onMainLog
    .filter(
      (e) =>
        e.result === 'merge-commit' && e.mergeCommit !== undefined && !onMain.has(e.mergeCommit),
    )
    .map((e) => ({
      sha: e.mergeCommit ?? '',
      at: e.at,
      subject: `gated merge of #${String(e.pr)} is missing from main's first-parent history`,
    }));
  const anchor = commits.findLastIndex((c) => mergeCommits.has(c.sha));
  if (anchor < 0) return missing;
  const withCommit = new Set(onMainLog.filter((e) => e.result === 'merge-commit').map((e) => e.pr));
  const unmatched = new Set(
    onMainLog.filter((e) => e.result === 'merged' && !withCommit.has(e.pr)).map((e) => e.pr),
  );
  const unknown: MainCommit[] = [];
  for (const c of commits.slice(0, anchor).reverse()) {
    if (mergeCommits.has(c.sha)) continue;
    const pr = Number(/\(#(\d+)\)\s*$/.exec(c.subject)?.[1]);
    if (unmatched.has(pr)) {
      unmatched.delete(pr);
      continue;
    }
    unknown.push(c);
  }
  return [...missing, ...unknown.reverse()];
}

export interface ReportData {
  week: string;
  merges: LogEntry[];
  titles: Record<number, string>;
  unknown: MainCommit[];
  froze: boolean;
  openSensitive: { number: number; title: string }[];
  needsZeus: { number: number; title: string }[];
  guardrailHits: Record<string, number>;
  /** The month's Actions minutes so far, estimated from run times (#160). */
  actionsMinutes?: { month: string; minutes: number; capped?: boolean };
  /** Review answers that needed a retry this week (#158): the answer didn't start with its verdict line. */
  reviewRetries?: number;
  /** The learning loop's repeated finding types (scripts/lessons.ts). */
  lessons?: LessonRow[];
  /** Each batch's features, from the `feature:<slug>` labels of the issues it closed (#139). */
  batchFeatures?: Record<number, string[]>;
  /** The latest `evals-live` run on main (#519); `unreadable` when it exists but its result couldn't be read. */
  evals?: { at: string; result: LiveEvals } | 'unreadable' | 'no-result';
}

/** The part of the eval runner's JSON result (packages/ai/evals/runner.ts) a live run's report line needs. */
export interface LiveEvals {
  mode: 'live';
  ok: boolean;
  costMicroUsd: number;
  suites: {
    suite: string;
    passed: number;
    total: number;
    passRate: number;
    threshold: number;
    ok: boolean;
  }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** A live run's result, or undefined for anything else: a mock run, a broken file, a number out of range. */
export function parseEvalsResult(text: string): LiveEvals | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw.mode !== 'live' || typeof raw.ok !== 'boolean') return undefined;
  if (!count(raw.costMicroUsd) || !Array.isArray(raw.suites)) return undefined;
  const suites: LiveEvals['suites'] = [];
  for (const entry of raw.suites as unknown[]) {
    if (!isRecord(entry) || typeof entry.suite !== 'string' || typeof entry.ok !== 'boolean') {
      return undefined;
    }
    const { suite, passed, total, passRate, threshold, ok } = entry;
    if (![passed, total, passRate, threshold].every(count)) return undefined;
    suites.push({
      suite,
      passed: passed as number,
      total: total as number,
      passRate: passRate as number,
      threshold: threshold as number,
      ok,
    });
  }
  return { mode: 'live', ok: raw.ok, costMicroUsd: raw.costMicroUsd, suites };
}

const percent = (fraction: number) => `${String(Number((fraction * 100).toFixed(1)))}%`;

function evalsLines(evals: ReportData['evals']): string[] {
  if (evals === undefined) return ['No live eval run has finished yet.'];
  if (evals === 'unreadable') return ['The latest live eval result could not be read.'];
  if (evals === 'no-result') return ['Live eval runs have finished, but none produced a result.'];
  const below = evals.result.suites.filter(({ ok }) => !ok).length;
  return [
    `Latest live run: ${evals.at.slice(0, 10)}, cost $${(evals.result.costMicroUsd / 1_000_000).toFixed(2)}; ` +
      (below === 0
        ? 'every suite reached its threshold.'
        : `${String(below)} of ${String(evals.result.suites.length)} suites below their threshold.`),
    '',
    '| Suite | Cases passed | Pass rate | Threshold | Result |',
    '|---|---|---|---|---|',
    ...evals.result.suites.map(
      (s) =>
        `| \`${s.suite.replace(/[`|\r\n]/g, '')}\` | ${String(s.passed)}/${String(s.total)} | ${percent(s.passRate)} | ${percent(s.threshold)} | ${s.ok ? 'pass' : 'FAIL'} |`,
    ),
  ];
}

/** Every day of `now`'s month up to `now`, as `YYYY-MM-DD` (UTC). */
export function monthDays(now: Date): string[] {
  const month = now.toISOString().slice(0, 7);
  return Array.from(
    { length: now.getUTCDate() },
    (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`,
  );
}

/**
 * The month's minutes from each day's runs. GitHub lists at most 1,000 runs for a filtered query, so the month is read
 * a day at a time; a day whose `total_count` is above what came back makes the estimate "at least" (Argus F1 on #168).
 */
export function monthEstimate(
  days: readonly {
    runs: readonly { id?: number; started: string; updated: string }[];
    total: number;
  }[],
): { minutes: number; capped: boolean } {
  // A run can come back on two pages when runs start while the pages are read: each id counts once, the first time
  // (Argus F1 on #168). A row with no id can't be matched, so it counts.
  const counted = days.map((d) => {
    const seen = new Set<number>();
    return {
      total: d.total,
      runs: d.runs.filter((r) => {
        if (r.id === undefined) return true;
        if (seen.has(r.id)) return false;
        seen.add(r.id);
        return true;
      }),
    };
  });
  return {
    minutes: counted.reduce((sum, d) => sum + estimateMinutes(d.runs), 0),
    capped: counted.some((d) => d.total > d.runs.length),
  };
}

/** This month's runs from GitHub, estimated; undefined when GitHub can't be read (the report says nothing then). */
function monthMinutes(): { month: string; minutes: number; capped: boolean } | undefined {
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  try {
    const days = monthDays(now).map((day) => {
      const pages = JSON.parse(
        run('gh', [
          'api',
          '--paginate',
          '--slurp',
          `repos/${REPO}/actions/runs?created=${day}&per_page=100`,
        ]),
      ) as {
        total_count: number;
        workflow_runs: { id: number; run_started_at: string; updated_at: string }[];
      }[];
      return {
        total: pages[0]?.total_count ?? 0,
        runs: pages.flatMap((p) =>
          p.workflow_runs.map((r) => ({
            id: r.id,
            started: r.run_started_at,
            updated: r.updated_at,
          })),
        ),
      };
    });
    return { month, ...monthEstimate(days) };
  } catch (error) {
    console.error(
      `weekly report: couldn't read this month's Actions runs: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`,
    );
    return undefined;
  }
}

function featureNote(features: readonly string[] | undefined): string {
  return features === undefined || features.length === 0
    ? ''
    : ` (feature: ${features.join(', ')})`;
}

/**
 * The Actions minutes a list of runs costs, estimated the way GitHub bills a one-job workflow: each run's whole
 * minutes, rounded up, at least one (#160). A run with an unreadable time counts nothing. Only an estimate:
 * `updated_at` moves with any later change to a run, and a re-run's earlier attempts count once (Argus F3 on #168).
 */
export function estimateMinutes(runs: readonly { started: string; updated: string }[]): number {
  return runs.reduce((sum, { started, updated }) => {
    const ms = Date.parse(updated) - Date.parse(started);
    return Number.isNaN(ms) ? sum : sum + Math.max(1, Math.ceil(ms / 60_000));
  }, 0);
}

/** The week's review retries (#158): entries from `since` on; one without a time doesn't count. */
export function countRetries(entries: readonly { at?: string }[], since: Date): number {
  return entries.filter((r) => r.at !== undefined && Date.parse(r.at) >= since.getTime()).length;
}

export function renderReport(d: ReportData): string {
  const lines = [`# Week ${d.week}`, ''];
  if (d.unknown.length > 0) {
    lines.push('## ⚠️ Commits on main that skipped the merge gate', '');
    for (const c of d.unknown) lines.push(`- \`${c.sha.slice(0, 7)}\` ${c.at}: ${c.subject}`);
    lines.push(
      '',
      d.froze
        ? 'AGENTS_PAUSED was set to true: every agent is frozen until Zeus looks.'
        : 'AGENTS_PAUSED was NOT changed (--no-freeze).',
      '',
    );
  }
  const commits = new Map(
    d.merges.filter((e) => e.result === 'merge-commit').map((e) => [e.pr, e.mergeCommit ?? '']),
  );
  const merged = d.merges.filter((e) => e.result === 'merged');
  lines.push('## Merged through the gate', '');
  if (merged.length === 0) lines.push('Nothing this week.');
  else {
    lines.push('| PR | Title | Tier | Reviews | Result |', '|---|---|---|---|---|');
    for (const e of merged) {
      const commit = commits.get(e.pr);
      lines.push(
        `| #${String(e.pr)} | ${d.titles[e.pr] ?? ''}${featureNote(d.batchFeatures?.[e.pr])} | ${e.tier ?? ''} | ${(e.reviewers ?? []).join(', ')} | ${e.base === undefined ? (commit ? `merged as ${commit.slice(0, 7)}` : 'merged') : `merged into ${e.base}${commit ? ` as ${commit.slice(0, 7)}` : ''}`} |`,
      );
    }
  }
  const refused = d.merges.filter((e) => e.result === 'refused' || e.result === 'error');
  if (refused.length > 0) {
    lines.push('', '## Refused or failed', '');
    for (const e of refused)
      lines.push(
        `- #${String(e.pr)}: ${e.result}${e.failed ? ` (items ${e.failed.join(', ')})` : ''}${e.message ? `: ${e.message}` : ''}`,
      );
  }
  lines.push('', '## Open sensitive PRs', '');
  lines.push(
    ...(d.openSensitive.length
      ? d.openSensitive.map((p) => `- #${String(p.number)} ${p.title}`)
      : ['None.']),
  );
  lines.push('', '## Waiting on Zeus (`needs-zeus`)', '');
  lines.push(
    ...(d.needsZeus.length
      ? d.needsZeus.map((i) => `- #${String(i.number)} ${i.title}`)
      : ['None.']),
  );
  lines.push('', '## Guardrail hits', '');
  const hits = Object.entries(d.guardrailHits);
  if (hits.length === 0) lines.push('None.');
  else
    lines.push(
      '| Rule | Hits |',
      '|---|---|',
      ...hits.map(([rule, n]) => `| ${rule} | ${String(n)} |`),
    );
  if (d.actionsMinutes !== undefined)
    lines.push(
      '',
      `Actions minutes this month (${d.actionsMinutes.month}, estimated from run times): ${d.actionsMinutes.capped === true ? 'at least' : 'about'} ${String(d.actionsMinutes.minutes)} of the 2,000 free.`,
    );
  if (d.reviewRetries !== undefined)
    lines.push(
      '',
      `Review answers that needed a retry (didn't start with its verdict line): ${String(d.reviewRetries)}.`,
    );
  if (d.lessons !== undefined) {
    lines.push('', '## Lessons', '');
    if (d.lessons.length === 0) lines.push('No finding type was found on 2 or more PRs.');
    else
      lines.push(
        '| Type | PRs | Findings | Prevention | Status |',
        '|---|---|---|---|---|',
        ...d.lessons.map(
          (l) =>
            `| \`${l.type}\` | ${String(l.prs.length)} (${l.prs.map((pr) => `#${String(pr)}`).join(', ')}) | ${String(l.findings)} (${String(l.blocking)} blocking)${l.approximate ? ', approximate' : ''} | ${l.prevention ?? 'none yet: Athena proposes one'} | ${l.status ?? '—'} |`,
        ),
      );
  }
  lines.push('', '## Product evals', '', ...evalsLines(d.evals));
  lines.push(
    '',
    "_AI usage against Zeus's limits and flaky tests are added as they start (§19)._",
    '',
    '🦉 Athena',
  );
  return `${lines.join('\n')}\n`;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd: string, args: string[], input?: string): string {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

/**
 * The latest finished `evals-live` run on main and its result (#519). A run whose suites missed a threshold finishes
 * as a failure and counts: that is the result the report is for. Not a run before the workflow exists, and not a smoke
 * run on a PR branch.
 */
/**
 * The newest run with a result. A run that uploaded none (no key, the budget reached, cancelled) is skipped, so it
 * doesn't hide the last good result; the newest result that is not valid is reported, not replaced by an older one.
 */
export function pickEvals(
  runs: readonly { databaseId: number; createdAt: string }[],
  fetchResult: (id: number) => string | undefined,
): ReportData['evals'] {
  if (runs.length === 0) return undefined;
  for (const { databaseId, createdAt } of runs) {
    const text = fetchResult(databaseId);
    if (text === undefined) continue;
    const result = parseEvalsResult(text);
    return result === undefined ? 'unreadable' : { at: createdAt, result };
  }
  return 'no-result';
}

function latestEvals(): ReportData['evals'] {
  try {
    const runs = JSON.parse(
      run('gh', [
        'run',
        'list',
        '-R',
        REPO,
        '--workflow',
        'evals-live.yml',
        '--branch',
        'main',
        '--status',
        'completed',
        '--limit',
        '10',
        '--json',
        'databaseId,createdAt',
      ]),
    ) as { databaseId: number; createdAt: string }[];
    return pickEvals(runs, (id) => {
      const dir = mkdtempSync(join(tmpdir(), 'lzp-evals-'));
      try {
        run('gh', ['run', 'download', String(id), '-R', REPO, '-n', 'evals-result', '-D', dir]);
        return readFileSync(join(dir, 'result.json'), 'utf8');
      } catch {
        return undefined; // no artifact on this run
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  } catch {
    return 'unreadable';
  }
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
}

/** Unknown options are refused: `--creat` must not quietly skip the issue, nor `--no-freez` freeze by surprise. */
export function parseReportArgs(argv: readonly string[]): {
  since: string | null;
  create: boolean;
  freeze: boolean;
} {
  const args = { since: null as string | null, create: false, freeze: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--create') args.create = true;
    else if (arg === '--no-freeze') args.freeze = false;
    else if (arg === '--since') {
      const value = argv[++i];
      if (
        value === undefined ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        Number.isNaN(Date.parse(value))
      )
        throw new Error('--since needs a date (YYYY-MM-DD)');
      args.since = value;
    } else if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return args;
}

function main(argv: string[]): number {
  let args: ReturnType<typeof parseReportArgs>;
  try {
    args = parseReportArgs(argv);
  } catch (error) {
    console.error(
      `${error instanceof Error ? error.message : String(error)}\nusage: node scripts/weekly-report.ts [--since YYYY-MM-DD] [--create] [--no-freeze]`,
    );
    return 2;
  }
  const since = args.since ? new Date(args.since) : new Date(Date.now() - 7 * 86_400_000);
  run('git', ['fetch', '--quiet', 'origin', 'main']);
  const commits = run('git', ['log', '--first-parent', '--format=%H%x09%cI%x09%s', 'origin/main'])
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', at = '', ...subject] = line.split('\t');
      return { sha, at, subject: subject.join('\t') };
    });
  const log = readJsonLines<LogEntry>(join(STATE_DIR, 'merges.jsonl'));
  const unknown = auditMain(commits, log);
  // Nobody pushes to staging either (no branch rules on the free plan): a commit there the gate didn't make counts too.
  unknown.push(...auditStaging(run, log));
  let froze = false;
  if (unknown.length > 0 && args.freeze) {
    run('gh', ['variable', 'set', 'AGENTS_PAUSED', '-b', 'true', '-R', REPO]);
    froze = true;
  }
  const merges = log.filter((e) => Date.parse(e.at) >= since.getTime());
  const titles: Record<number, string> = {};
  for (const pr of new Set(merges.filter((e) => typeof e.pr === 'number').map((e) => e.pr))) {
    try {
      titles[pr] = run('gh', [
        'pr',
        'view',
        String(pr),
        '-R',
        REPO,
        '--json',
        'title',
        '--jq',
        '.title',
      ]).trim();
    } catch {
      titles[pr] = '';
    }
  }
  // A batch's features: the feature labels of the issues it closed.
  const batchFeatures: Record<number, string[]> = {};
  for (const e of merges.filter((m) => m.kind === 'batch' && m.result === 'merged')) {
    try {
      const closed = JSON.parse(
        run('gh', ['pr', 'view', String(e.pr), '-R', REPO, '--json', 'closingIssuesReferences']),
      ) as { closingIssuesReferences: { number: number }[] };
      const labels = closed.closingIssuesReferences.flatMap(
        ({ number }) =>
          (
            JSON.parse(
              run('gh', ['issue', 'view', String(number), '-R', REPO, '--json', 'labels']),
            ) as { labels: { name: string }[] }
          ).labels,
      );
      batchFeatures[e.pr] = [
        ...new Set(
          labels
            .filter((l) => l.name.startsWith('feature:'))
            .map((l) => l.name.slice('feature:'.length)),
        ),
      ];
    } catch (error) {
      // Say so, rather than show a batch with no feature (Argus F3 on #155).
      console.error(
        `weekly report: couldn't read batch #${String(e.pr)}'s features: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`,
      );
      batchFeatures[e.pr] = [];
    }
  }
  const list = (args: string[]) =>
    JSON.parse(run('gh', [...args, '-R', REPO, '--json', 'number,title'])) as {
      number: number;
      title: string;
    }[];
  const hits: Record<string, number> = {};
  for (const hit of readJsonLines<{ at?: string; rule?: string; hook?: string }>(
    join(STATE_DIR, 'logs', 'guardrail-hits.jsonl'),
  )) {
    if (hit.at !== undefined && Date.parse(hit.at) < since.getTime()) continue;
    // The hooks (#29) write {at, role, session, agent, project, hook, rule, reason, tool, detail}; rule names its hook.
    const rule = hit.rule ?? hit.hook ?? 'unknown';
    hits[rule] = (hits[rule] ?? 0) + 1;
  }
  const report = renderReport({
    week: isoWeek(new Date()),
    merges,
    titles,
    unknown,
    froze,
    openSensitive: list(['pr', 'list', '--state', 'open', '--label', 'sensitive']),
    needsZeus: list(['issue', 'list', '--state', 'open', '--label', 'needs-zeus']),
    guardrailHits: hits,
    reviewRetries: countRetries(
      readJsonLines<{ at?: string }>(join(STATE_DIR, 'logs', 'review-retries.jsonl')),
      since,
    ),
    batchFeatures,
    evals: latestEvals(),
    actionsMinutes: monthMinutes(),
    lessons: lessonRows(
      countLessons(readFindings()),
      parseLessonsDoc(
        existsSync(join(ROOT, 'docs/ops/lessons.md'))
          ? readFileSync(join(ROOT, 'docs/ops/lessons.md'), 'utf8')
          : '',
      ),
    ),
  });
  if (args.create) {
    const url = run(
      'gh',
      [
        'issue',
        'create',
        '-R',
        REPO,
        '--title',
        `Week ${isoWeek(new Date())}`,
        '--label',
        'audit',
        '--assignee',
        'picasso-canvas',
        '--body-file',
        '-',
      ],
      report,
    );
    console.log(url.trim());
  } else {
    process.stdout.write(report);
  }
  return unknown.length > 0 ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`weekly-report error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
