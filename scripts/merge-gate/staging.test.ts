import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  auditStaging,
  issueFromBranch,
  mergeArgs,
  readStagingLog,
  stagingProblems,
  stagingRefusal,
  stagingSyncStep,
  syncFirst,
  syncStaging,
  syncsBeforeJudging,
  syncStagingAndLog,
  toStagingLogEntry,
  unreadMergeCommitNote,
  ungatedStagingCommits,
} from './staging.ts';

const sha = (c: string) => c.repeat(40);

describe('ungatedStagingCommits', () => {
  it('lists every first-parent commit on staging the gate neither merged into staging nor synced from main', () => {
    const log = [
      { result: 'merge-commit', base: 'staging', mergeCommit: sha('1') },
      { result: 'staging-sync', mergeCommit: sha('2') },
      { result: 'merge-commit', base: 'main', mergeCommit: sha('3') },
      { result: 'merge-commit', mergeCommit: sha('4') },
    ];
    expect(ungatedStagingCommits([sha('1'), sha('2'), sha('3'), sha('5')], log)).toEqual([
      sha('3'),
      sha('5'),
    ]);
    expect(ungatedStagingCommits([], log)).toEqual([]);
  });
});

describe('issueFromBranch', () => {
  it("reads the task issue from a builder branch's name (dispatch names it), since GitHub links no issues into staging", () => {
    expect(issueFromBranch('42-sign-in-page')).toBe(42);
    expect(issueFromBranch('staging')).toBeNull();
    expect(issueFromBranch('62-staging/x')).toBeNull();
    expect(issueFromBranch('0-x')).toBeNull();
  });
});

describe('stagingProblems', () => {
  it('refuses to start a builder from a staging that differs from main on a protected path or holds an ungated commit', () => {
    expect(stagingProblems([{ mode: '100644', path: 'apps/web/src/page.tsx' }], [])).toEqual([]);
    expect(stagingProblems([{ mode: '100644', path: '.claude/settings.json' }], [])).toEqual([
      'protected path: .claude/settings.json',
    ]);
    expect(stagingProblems([], ['e'.repeat(40)])).toEqual([
      "a commit on staging that didn't come through the gate: eeeeeee",
    ]);
  });
});

describe('mergeArgs', () => {
  it('merges a batch with a merge commit and keeps staging; squashes and deletes every other branch', () => {
    expect(mergeArgs('batch')).toEqual(['--merge']);
    expect(mergeArgs('staging')).toEqual(['--squash', '--delete-branch']);
    expect(mergeArgs('main')).toEqual(['--squash', '--delete-branch']);
  });
});

describe('toStagingLogEntry (Argus F1, Cerberus F1 on #170)', () => {
  it("keeps a batch's PR and kind, which the gate needs to know which batches merged", () => {
    expect(
      toStagingLogEntry({
        at: 'x',
        pr: 130,
        kind: 'batch',
        result: 'merged',
        base: 'main',
        sha: 's',
      }),
    ).toEqual({ result: 'merged', base: 'main', pr: 130, kind: 'batch' });
    expect(
      toStagingLogEntry({ result: 'merged', base: 'staging', issue: 42, pr: 50, mergeCommit: 'm' }),
    ).toEqual({ result: 'merged', base: 'staging', issue: 42, pr: 50, mergeCommit: 'm' });
    expect(toStagingLogEntry({ result: 'staging-sync', pr: 'x', kind: 7 })).toEqual({
      result: 'staging-sync',
    });
  });
});

/** A `run` that answers by the command's first words and throws for `fail`; every call is kept in `calls`. */
function fakeRun(answers: Record<string, string>, fail: string[] = []) {
  const calls: string[] = [];
  const run = (cmd: string, args: string[]): string => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (fail.some((f) => line.includes(f)))
      throw Object.assign(new Error(`Command failed: ${cmd}`), { stderr: 'boom\nmore' });
    const hit = Object.keys(answers).find((key) => line.includes(key));
    return hit === undefined ? '' : (answers[hit] ?? '');
  };
  return { run, calls };
}

describe('readStagingLog', () => {
  it('reads the merge log once, as the typed entries every reader wants, and skips lines that are no entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lzp-state-'));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(
      join(dir, 'merges.jsonl'),
      [
        JSON.stringify({ result: 'merge-commit', base: 'staging', mergeCommit: sha('1'), pr: 7 }),
        'not json',
        JSON.stringify({ result: 'merged', base: 'staging', pr: '8', issue: 3 }),
        '',
      ].join('\n'),
    );
    expect(readStagingLog(dir)).toEqual([
      { result: 'merge-commit', base: 'staging', mergeCommit: sha('1'), pr: 7 },
      { result: 'merged', base: 'staging', issue: 3 },
    ]);
  });

  it('reads no log as an empty one', () => {
    expect(readStagingLog(join(tmpdir(), 'lzp-no-such-state-dir'))).toEqual([]);
  });
});

describe('syncStaging', () => {
  const repo = 'o/r';

  it('reports the merge commit GitHub made (201)', () => {
    const { run, calls } = fakeRun({ 'api -X POST': JSON.stringify({ sha: sha('a') }) });
    expect(syncStaging(run, repo)).toEqual({
      ok: true,
      message: 'Merged main into staging as aaaaaaa.',
      entry: { result: 'staging-sync', mergeCommit: sha('a') },
    });
    expect(calls[0]).toContain('repos/o/r/merges');
    expect(calls[0]).toContain('base=staging');
    expect(calls[0]).toContain('head=main');
  });

  it('says staging already contains main when GitHub answers with no body (204)', () => {
    expect(syncStaging(fakeRun({}).run, repo)).toEqual({
      ok: true,
      message: 'staging already contains main.',
      entry: { result: 'staging-sync', mergeCommit: '' },
    });
  });

  it("fails with gh's own first words and a log line that is no sync, so dispatch refuses (409, anything else)", () => {
    const result = syncStaging(fakeRun({}, ['api -X POST']).run, repo);
    expect(result.ok).toBe(false);
    expect(result.entry).toEqual({ result: 'staging-sync-failed' });
    expect(result.message).toBe(
      "Couldn't merge main into staging: boom\nmore. Settle it before dispatching builders.",
    );
  });

  it('fails the same way on an answer that is no JSON, with nothing from stderr to show', () => {
    const result = syncStaging(fakeRun({ 'api -X POST': '<html>' }).run, repo);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Couldn't merge main into staging: unknown.");
  });
});

describe('syncStagingAndLog (#446)', () => {
  const stateDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lzp-sync-'));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  };

  it("writes the merge commit it made to the gate's log, so the batch and the audit count it as the gate's", () => {
    const dir = stateDir();
    const { run } = fakeRun({ 'api -X POST': JSON.stringify({ sha: sha('a') }) });
    expect(syncStagingAndLog(run, 'o/r', dir).ok).toBe(true);
    expect(readStagingLog(dir)).toEqual([{ result: 'staging-sync', mergeCommit: sha('a') }]);
  });

  it('logs a failed sync as no sync, and says so', () => {
    const dir = stateDir();
    const result = syncStagingAndLog(fakeRun({}, ['api -X POST']).run, 'o/r', dir);
    expect(result.ok).toBe(false);
    expect(readStagingLog(dir)).toEqual([{ result: 'staging-sync-failed' }]);
  });

  it('is safe to repeat: an already synced staging (204) adds a log line with no commit', () => {
    const dir = stateDir();
    const { run } = fakeRun({});
    expect(syncStagingAndLog(run, 'o/r', dir).message).toBe('staging already contains main.');
    expect(ungatedStagingCommits([sha('1')], readStagingLog(dir))).toEqual([sha('1')]);
  });
});

describe('stagingSyncStep (#446, Cerberus F1 and F2 on #447)', () => {
  it('syncs before it judges a builder PR into staging, after a batch, and never after a harness merge', () => {
    expect(stagingSyncStep('staging')).toBe('before');
    expect(stagingSyncStep('batch')).toBe('after');
    expect(stagingSyncStep('main')).toBeNull();
    expect(stagingSyncStep(null)).toBeNull();
  });
});

describe('syncsBeforeJudging (Cerberus F1 on #447)', () => {
  const open = { paused: 'false', state: 'OPEN', isDraft: false };

  it('syncs for an open builder PR into staging while the gate is not frozen', () => {
    expect(syncsBeforeJudging(open, 'staging')).toBe(true);
  });

  it('never syncs for a frozen gate (true, missing, or anything but false), a draft, or a closed PR', () => {
    expect(syncsBeforeJudging({ ...open, paused: 'true' }, 'staging')).toBe(false);
    expect(syncsBeforeJudging({ ...open, paused: null }, 'staging')).toBe(false);
    expect(syncsBeforeJudging({ ...open, paused: 'maybe' }, 'staging')).toBe(false);
    expect(syncsBeforeJudging({ ...open, isDraft: true }, 'staging')).toBe(false);
    expect(syncsBeforeJudging({ ...open, state: 'CLOSED' }, 'staging')).toBe(false);
    expect(syncsBeforeJudging({ ...open, state: 'MERGED' }, 'staging')).toBe(false);
  });

  it('never syncs before judging a batch, a harness PR, or a PR with no known base', () => {
    expect(syncsBeforeJudging(open, 'batch')).toBe(false);
    expect(syncsBeforeJudging(open, 'main')).toBe(false);
    expect(syncsBeforeJudging(open, null)).toBe(false);
  });
});

describe('syncFirst', () => {
  const say = () => {
    const out: string[] = [];
    return {
      out,
      log: (m: string) => out.push(`log: ${m}`),
      error: (m: string) => out.push(`error: ${m}`),
    };
  };

  it('prints the message on stdout and lets the step go on when staging holds main', () => {
    const s = say();
    expect(
      syncFirst(
        () => ({
          ok: true,
          message: 'in sync',
          entry: { result: 'staging-sync', mergeCommit: '' },
        }),
        s,
      ).ok,
    ).toBe(true);
    expect(s.out).toEqual(['log: in sync']);
  });

  it('prints the message on stderr and stops the step when the sync failed', () => {
    const s = say();
    expect(
      syncFirst(
        () => ({ ok: false, message: 'conflict', entry: { result: 'staging-sync-failed' } }),
        s,
      ).ok,
    ).toBe(false);
    expect(s.out).toEqual(['error: conflict']);
  });
});

describe('stagingRefusal', () => {
  const log = [{ result: 'merge-commit', base: 'staging', mergeCommit: sha('1') }];
  const answers = { 'log --first-parent': `${sha('1')}\n` };

  it('fetches staging, and finds nothing wrong when it holds main and only gated commits', () => {
    const { run, calls } = fakeRun(answers);
    expect(stagingRefusal(run, log)).toBeNull();
    expect(calls[0]).toContain('+refs/heads/staging:refs/remotes/origin/staging');
  });

  it("refuses staging that doesn't contain main, before looking at anything else", () => {
    const { run, calls } = fakeRun(answers, ['merge-base --is-ancestor']);
    expect(stagingRefusal(run, log)).toBe(
      "Refused: staging doesn't contain main (dispatch merges main into staging before it looks; a sync that failed has to be settled first).",
    );
    expect(calls.some((c) => c.includes('diff --raw'))).toBe(false);
  });

  it('refuses a commit on staging that is not in the log', () => {
    const { run } = fakeRun({ 'log --first-parent': `${sha('1')}\n${sha('2')}\n` });
    expect(stagingRefusal(run, log)).toBe(
      "Refused: staging isn't safe to build on:\n- a commit on staging that didn't come through the gate: 2222222",
    );
  });

  it('refuses a protected path that differs from main', () => {
    const raw = `:100644 100644 ${sha('a')} ${sha('b')} M\0.claude/settings.json\0`;
    const { run } = fakeRun({ ...answers, 'diff --raw': raw });
    expect(stagingRefusal(run, log)).toMatch(
      /^Refused: staging isn't safe to build on:\n- .*\.claude/s,
    );
  });

  describe('with a sync (#446)', () => {
    const synced = {
      ok: true,
      message: 'synced',
      entry: { result: 'staging-sync', mergeCommit: sha('9') },
    } as const;

    it('syncs after the ungated check and before the ancestor check, then fetches staging again', () => {
      const { run, calls } = fakeRun(answers);
      const order: string[] = [];
      const sync = () => {
        order.push(`sync after ${String(calls.length)} calls`);
        return synced;
      };
      expect(stagingRefusal(run, () => log, sync)).toBeNull();
      expect(order).toEqual(['sync after 2 calls']);
      expect(calls[1]).toContain('log --first-parent');
      expect(calls[2]).toContain('+refs/heads/staging:refs/remotes/origin/staging');
      expect(calls[3]).toContain('merge-base --is-ancestor');
    });

    it('refuses with the sync message when the sync failed, before the ancestor check', () => {
      const { run, calls } = fakeRun(answers);
      const sync = () =>
        ({ ok: false, message: 'conflict', entry: { result: 'staging-sync-failed' } }) as const;
      expect(stagingRefusal(run, () => log, sync)).toBe('Refused: conflict');
      expect(calls.some((c) => c.includes('merge-base'))).toBe(false);
    });

    it('does not sync a staging that holds a commit the gate did not make (Cerberus F4)', () => {
      const { run } = fakeRun({ 'log --first-parent': `${sha('1')}\n${sha('2')}\n` });
      let synced = false;
      const refusal = stagingRefusal(
        run,
        () => log,
        () => {
          synced = true;
          return { ok: true, message: '', entry: { result: 'staging-sync', mergeCommit: '' } };
        },
      );
      expect(refusal).toMatch(/didn't come through the gate: 2222222/);
      expect(synced).toBe(false);
    });

    it('checks for ungated commits again on the staging fetched after the sync, with the log read again (Cerberus F2)', () => {
      const calls: string[] = [];
      let logs = 0;
      let fetches = 0;
      // A push lands on staging while the sync runs: only the second `git log` shows it.
      const run = (cmd: string, args: string[]): string => {
        const line = [cmd, ...args].join(' ');
        calls.push(line);
        if (line.includes('fetch')) fetches += 1;
        if (line.includes('log --first-parent'))
          return fetches < 2 ? `${sha('1')}\n` : `${sha('1')}\n${sha('2')}\n`;
        return '';
      };
      const readLog = () => {
        logs += 1;
        return log;
      };
      const refusal = stagingRefusal(run, readLog, () => synced);
      expect(refusal).toBe(
        "Refused: staging isn't safe to build on:\n- a commit on staging that didn't come through the gate: 2222222",
      );
      expect(logs).toBe(2);
      expect(calls.some((c) => c.includes('diff --raw'))).toBe(false);
    });

    it("counts the sync's own commit as gated, because the log is read again after the sync", () => {
      let fetches = 0;
      const run = (cmd: string, args: string[]): string => {
        const line = [cmd, ...args].join(' ');
        if (line.includes('fetch')) fetches += 1;
        if (line.includes('log --first-parent'))
          return fetches < 2 ? `${sha('1')}\n` : `${sha('1')}\n${sha('9')}\n`;
        return '';
      };
      const readLog = () =>
        fetches < 2 ? log : [...log, { result: 'staging-sync', mergeCommit: sha('9') }];
      expect(stagingRefusal(run, readLog, () => synced)).toBeNull();
    });
  });
});

describe('auditStaging', () => {
  const log = [{ result: 'staging-sync', mergeCommit: sha('1') }];
  const line = (c: string, subject: string) => `${sha(c)}\t2026-11-20T10:00:00Z\t${subject}`;

  it('reports each first-parent commit on staging the gate did not make', () => {
    const { run } = fakeRun({
      'ls-remote': `${sha('9')}\trefs/heads/staging\n`,
      'log --first-parent': `${line('1', 'Merge main')}\n${line('2', 'sneaky push')}\n`,
    });
    expect(auditStaging(run, log)).toEqual([
      {
        sha: sha('2'),
        at: '2026-11-20T10:00:00Z',
        subject: 'on staging, not through the gate: sneaky push',
      },
    ]);
  });

  it('skips the audit when there is no staging branch at all', () => {
    const { run, calls } = fakeRun({ 'ls-remote': '' });
    expect(auditStaging(run, log)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('makes a failed ls-remote a finding, since then nobody knows whether staging exists (it freezes)', () => {
    const { run } = fakeRun({}, ['ls-remote']);
    const found = auditStaging(run, log, new Date('2026-11-20T12:00:00Z'));
    expect(found).toEqual([
      {
        sha: '',
        at: '2026-11-20T12:00:00.000Z',
        subject: "couldn't audit staging: Command failed: git",
      },
    ]);
  });

  it('makes a failed fetch of an existing staging a finding too', () => {
    const { run } = fakeRun({ 'ls-remote': `${sha('9')}\trefs/heads/staging\n` }, ['fetch']);
    const [found] = auditStaging(run, log, new Date('2026-11-20T12:00:00Z'));
    expect(found?.subject).toBe("couldn't audit staging: Command failed: git");
  });
});

describe('unreadMergeCommitNote', () => {
  it('for staging says dispatch and the batch will refuse it, and gives the log line that fixes it', () => {
    const note = unreadMergeCommitNote('staging', 301, sha('c'));
    expect(note).toContain('dispatch and the batch will refuse staging');
    expect(note).toContain('gh pr view 301 --json mergeCommit');
    expect(note).toContain(
      `"pr":301,"sha":"${sha('c')}","result":"merge-commit","base":"staging","mergeCommit":"<the merge commit>"`,
    );
  });

  it('for main keeps the short note: the weekly audit matches by PR', () => {
    expect(unreadMergeCommitNote('main', 301, sha('c'))).toBe(
      'Merged (the merge commit could not be read back; the weekly audit will match it by PR).',
    );
  });
});
