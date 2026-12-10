import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parsePatternList } from '../lib/paths.ts';
import { parseConfig } from './collect.ts';
import {
  bodyHash,
  doneWhenBoxes,
  doneWhenMarks,
  evaluate,
  scopedJobRan,
  stagingReviewers,
} from './evaluate.ts';
import type { Facts, ReviewRecord } from './types.ts';

const SHA = 'a'.repeat(40);
const BODY =
  'Closes #42\n\n**Done when**\n- [x] it works at `aaaaaaa`\n- [x] tests pass\n\nAgent: Daedalus';

function review(
  reviewer: ReviewRecord['reviewer'],
  over: Partial<ReviewRecord> = {},
): ReviewRecord {
  return {
    pr: 7,
    sha: SHA,
    reviewer,
    verdict: 'pass',
    bodyHash: bodyHash(BODY),
    summary: 'ok',
    at: '2026-11-07T00:00:00Z',
    ...(reviewer === 'redteam'
      ? {}
      : { meta: { agent: `${reviewer}-agent`, sessionId: 's-1', verified: true } }),
    ...over,
  };
}

function facts(over: Partial<Facts> = {}): Facts {
  return {
    pr: 7,
    paused: 'false',
    state: 'OPEN',
    isDraft: false,
    baseRef: 'main',
    headRef: '42-something',
    crossRepo: false,
    headSha: SHA,
    title: '[H0] Something',
    mergeable: 'MERGEABLE',
    behindBy: 0,
    body: BODY,
    closingIssues: [
      {
        number: 42,
        inRepo: true,
        labels: ['build-task'],
        doneWhenBoxes: 2,
        proofs: [],
        areas: ['**'],
      },
    ],
    changedFiles: ['packages/ui/src/button.ts'],
    changes: [{ mode: '100644', path: 'packages/ui/src/button.ts' }],
    ungatedStaging: [],
    gatedIssues: [42, 43],
    evidenceShas: [SHA],
    earlierFindingIds: [],
    journeys: [],
    journeyParts: [],
    openIssues: [],
    openIssuesCutOff: false,
    closedFollowUps: [],
    closedCutOff: false,
    earlierBatchComments: [],
    mergedBatches: [],
    prComments: [],
    labels: ['routine'],
    checkRuns: [
      { name: 'ci', status: 'completed', conclusion: 'success', app: 'github-actions' },
      { name: 'risk-gate', status: 'completed', conclusion: 'success', app: 'github-actions' },
    ],
    statuses: [],
    reviews: [review('argus')],
    sensitivePatterns: ['packages/auth/**', 'scripts/**', '.github/**', '**/CLAUDE.md'],
    cerberusPatterns: ['packages/auth/**', 'packages/db/**'],
    config: {
      requiredChecks: ['ci', 'risk-gate'],
      conditionalChecks: [],
      requireTierLabel: true,
      requireIris: false,
      uiPaths: ['apps/web/**', 'packages/ui/**'],
      harnessPaths: ['.github/**', '.claude/**', 'scripts/**', 'CLAUDE.md', '**/CLAUDE.md'],
    },
    ...over,
  };
}

function failedIds(f: Facts): number[] {
  return evaluate(f)
    .items.filter((item) => !item.ok)
    .map((item) => item.id);
}

describe('evaluate', () => {
  it('passes a routine PR with every item met', () => {
    const result = evaluate(facts());
    expect(result.ok).toBe(true);
    expect(result.tier).toBe('routine');
    expect(result.items).toHaveLength(7);
  });

  it('refuses when frozen or when the freeze switch cannot be read', () => {
    expect(failedIds(facts({ paused: 'true' }))).toEqual([1]);
    expect(failedIds(facts({ paused: 'TRUE ' }))).toEqual([1]);
    expect(failedIds(facts({ paused: null }))).toEqual([1]);
    expect(failedIds(facts({ paused: '' }))).toEqual([1]);
  });

  it('refuses drafts, conflicts, stale branches, other bases and unlinked code PRs', () => {
    expect(failedIds(facts({ isDraft: true }))).toEqual([2]);
    expect(failedIds(facts({ state: 'CLOSED' }))).toEqual([2]);
    expect(failedIds(facts({ mergeable: 'CONFLICTING' }))).toEqual([2]);
    expect(failedIds(facts({ mergeable: 'UNKNOWN' }))).toEqual([2]);
    expect(failedIds(facts({ behindBy: 1 }))).toEqual([2]);
    expect(failedIds(facts({ behindBy: null }))).toEqual([2]);
    expect(failedIds(facts({ baseRef: 'dev' }))).toEqual([2]);
    expect(failedIds(facts({ closingIssues: [] }))).toEqual([2]);
    expect(
      failedIds(
        facts({
          closingIssues: [
            {
              number: 3,
              inRepo: true,
              labels: ['partner-feedback'],
              doneWhenBoxes: 0,
              proofs: [],
              areas: ['**'],
            },
          ],
        }),
      ),
    ).toEqual([2]);
  });

  it('accepts a PR closing a section issue, or changing only plain Markdown', () => {
    expect(
      failedIds(
        facts({
          closingIssues: [
            {
              number: 5,
              inRepo: true,
              labels: ['section'],
              doneWhenBoxes: 0,
              proofs: [],
              areas: ['**'],
            },
          ],
        }),
      ),
    ).toEqual([]);
    const f = facts({ closingIssues: [], changedFiles: ['README.md', 'docs/notes.md'] });
    expect(failedIds(f)).toEqual([]);
  });

  it('does not count harness Markdown (agents, skills, CLAUDE.md) as plain Markdown', () => {
    const agent = facts({
      closingIssues: [],
      changedFiles: ['.claude/agents/daedalus-builder.md'],
    });
    expect(failedIds(agent)).toContain(2);
    const claude = facts({ closingIssues: [], changedFiles: ['packages/db/CLAUDE.md'] });
    expect(failedIds(claude)).toContain(2);
  });

  it('refuses red, pending, skipped or missing required checks, and failing statuses', () => {
    const run = (conclusion: string | null, status = 'completed') => ({
      name: 'ci',
      status,
      conclusion,
      app: 'github-actions',
    });
    const rg = {
      name: 'risk-gate',
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
    };
    expect(failedIds(facts({ checkRuns: [run('failure'), rg] }))).toEqual([3]);
    expect(failedIds(facts({ checkRuns: [run(null, 'in_progress'), rg] }))).toEqual([3]);
    expect(failedIds(facts({ checkRuns: [run('skipped'), rg] }))).toEqual([3]);
    expect(failedIds(facts({ checkRuns: [run('neutral'), rg] }))).toEqual([3]);
    expect(failedIds(facts({ checkRuns: [rg] }))).toEqual([3]);
    expect(failedIds(facts({ statuses: [{ context: 'x', state: 'pending' }] }))).toEqual([3]);
    const extra = { name: 'other', status: 'completed', conclusion: 'failure', app: 'x' };
    expect(failedIds(facts({ checkRuns: [run('success'), rg, extra] }))).toEqual([3]);
  });

  it('refuses when no required check is configured', () => {
    const f = facts();
    expect(failedIds({ ...f, config: { ...f.config, requiredChecks: [] } })).toEqual([3]);
  });

  it('works the tier out from the paths and refuses a label that disagrees', () => {
    const auth = { changedFiles: ['packages/auth/src/session.ts'] };
    expect(failedIds(facts({ ...auth, labels: ['routine'] }))).toContain(4);
    expect(failedIds(facts({ labels: ['sensitive'] }))).toEqual([4]);
    expect(failedIds(facts({ labels: [] }))).toEqual([4]);
    expect(failedIds(facts({ labels: ['routine', 'sensitive'] }))).toEqual([4]);
  });

  it('treats every PR as sensitive while main has no sensitive-paths list', () => {
    const f = facts({ sensitivePatterns: null, labels: ['sensitive'] });
    expect(evaluate(f).tier).toBe('sensitive');
    expect(failedIds(f)).toEqual([5]); // Cerberus now required
    expect(failedIds({ ...f, reviews: [review('argus'), review('cerberus')] })).toEqual([]);
  });

  it('counts renamed-away paths: moving a file out of a sensitive folder is sensitive', () => {
    const f = facts({ changedFiles: ['packages/auth/old.ts', 'packages/ui/old.ts'] });
    expect(evaluate(f).tier).toBe('sensitive');
  });

  it('needs Argus, plus Cerberus on sensitive PRs, for this head commit and this PR text', () => {
    const sens = {
      changedFiles: ['packages/auth/src/x.ts'],
      labels: ['sensitive'],
    };
    expect(failedIds(facts({ reviews: [] }))).toEqual([5]);
    expect(failedIds(facts({ ...sens }))).toEqual([5]);
    expect(failedIds(facts({ ...sens, reviews: [review('argus'), review('cerberus')] }))).toEqual(
      [],
    );
    // a later push makes the reviews stale
    expect(failedIds(facts({ reviews: [review('argus', { sha: 'b'.repeat(40) })] }))).toEqual([5]);
    // an edited PR text makes the reviews stale
    expect(failedIds(facts({ reviews: [review('argus', { bodyHash: 'x' })] }))).toEqual([5]);
    // any blocking verdict on this commit refuses, even next to a pass
    const blocked = [review('argus'), review('cerberus', { verdict: 'block' })];
    expect(failedIds(facts({ reviews: blocked }))).toEqual([5]);
  });

  it('needs Iris for UI paths once enabled', () => {
    const f = facts();
    const withIris = { ...f, config: { ...f.config, requireIris: true } };
    expect(failedIds(withIris)).toEqual([5]);
    expect(failedIds({ ...withIris, reviews: [review('argus'), review('iris')] })).toEqual([]);
    expect(failedIds({ ...withIris, changedFiles: ['packages/core/src/a.ts'] })).toEqual([]);
  });

  it("refuses a UI PR without Iris's pass under the repo's own merge-gate.json (#68)", () => {
    const config = parseConfig(
      readFileSync(new URL('../../.github/merge-gate.json', import.meta.url), 'utf8'),
    );
    const passed = (name: string) => ({
      name,
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
    });
    const ui = facts({ config, checkRuns: config.requiredChecks.map(passed) });
    expect(failedIds(ui)).toEqual([5]);
    expect(failedIds({ ...ui, reviews: [review('argus'), review('iris')] })).toEqual([]);
  });

  it("requires the design job under the repo's own merge-gate.json (#70)", () => {
    const config = parseConfig(
      readFileSync(new URL('../../.github/merge-gate.json', import.meta.url), 'utf8'),
    );
    expect(config.requiredChecks).toEqual(['ci', 'risk-gate', 'design', 'services', 'evals']);
    const withoutDesign = facts({
      config,
      reviews: [review('argus'), review('iris')],
    });
    expect(failedIds(withoutDesign)).toEqual([3]);
  });

  it("requires the evals job under the repo's own merge-gate.json (#519)", () => {
    const config = parseConfig(
      readFileSync(new URL('../../.github/merge-gate.json', import.meta.url), 'utf8'),
    );
    expect(config.requiredChecks).toContain('evals');
    const passed = (name: string) => ({
      name,
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
    });
    const others = config.requiredChecks.filter((name) => name !== 'evals').map(passed);
    // Every other required check is green: a PR with no `evals` run is refused on item 3, and the run clears it.
    expect(failedIds(facts({ config, checkRuns: others }))).toContain(3);
    expect(failedIds(facts({ config, checkRuns: [...others, passed('evals')] }))).not.toContain(3);
  });

  describe('a check that is required only when certain paths change (#521)', () => {
    const run = (name: string, over: Record<string, unknown> = {}) => ({
      name,
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
      ...over,
    });
    const live = { name: 'evals-live', paths: ['packages/ai/**', 'config/models.ts'] };
    const withLive = (changedFiles: string[], checkRuns = facts().checkRuns) =>
      facts({
        changedFiles,
        config: { ...facts().config, conditionalChecks: [live] },
        checkRuns,
      });
    const detail = (f: Facts) => evaluate(f).items.find((i) => i.id === 3)?.detail ?? '';

    it('is not asked for when no changed file matches its paths', () => {
      expect(failedIds(withLive(['packages/ui/src/button.ts']))).toEqual([]);
    });

    it('is refused as missing when a changed file matches, and says which path made it required', () => {
      const f = withLive(['packages/ui/src/button.ts', 'packages/ai/src/plan.ts']);
      expect(failedIds(f)).toEqual([3]);
      expect(detail(f)).toMatch(/"evals-live" missing/);
      expect(detail(f)).toMatch(/packages\/ai\/src\/plan\.ts/);
      expect(detail(f)).toMatch(/packages\/ai\/\*\*/);
    });

    it('does not name the files that did not make it required', () => {
      expect(
        detail(withLive(['packages/ui/src/button.ts', 'packages/ai/src/plan.ts'])),
      ).not.toMatch(/button\.ts/);
    });

    it('matches a file by the second path too', () => {
      expect(failedIds(withLive(['config/models.ts']))).toEqual([3]);
    });

    it('is satisfied by a green run from GitHub Actions', () => {
      const runs = [...facts().checkRuns, run('evals-live')];
      expect(failedIds(withLive(['packages/ai/src/plan.ts'], runs))).toEqual([]);
    });

    it('is refused when the run did not come from GitHub Actions', () => {
      const runs = [...facts().checkRuns, run('evals-live', { app: 'some-app' })];
      expect(detail(withLive(['packages/ai/src/plan.ts'], runs))).toMatch(
        /"evals-live" didn't come from GitHub Actions/,
      );
    });

    it('is refused when the run is red, even if another run of it is green', () => {
      const runs = [
        ...facts().checkRuns,
        run('evals-live'),
        run('evals-live', { conclusion: 'failure' }),
      ];
      expect(failedIds(withLive(['packages/ai/src/plan.ts'], runs))).toEqual([3]);
    });

    it('is refused as pending while it runs', () => {
      const runs = [
        ...facts().checkRuns,
        run('evals-live', { status: 'in_progress', conclusion: null }),
      ];
      expect(detail(withLive(['packages/ai/src/plan.ts'], runs))).toMatch(
        /"evals-live" is in_progress/,
      );
    });

    it('does not let a green run on another commit count', () => {
      const runs = [...facts().checkRuns, run('evals-live', { sha: 'b'.repeat(40) })];
      expect(failedIds(withLive(['packages/ai/src/plan.ts'], runs))).toEqual([3]);
    });

    it('counts a moved file under its old path (changedFiles lists both)', () => {
      expect(failedIds(withLive(['packages/ai/src/plan.ts', 'packages/core/plan.ts']))).toEqual([
        3,
      ]);
    });

    it('requires nothing when the PR changes no files that match, even with a run missing', () => {
      expect(failedIds(withLive([]))).not.toContain(3);
    });
  });

  it("requires the services job under the repo's own merge-gate.json (#67)", () => {
    const config = parseConfig(
      readFileSync(new URL('../../.github/merge-gate.json', import.meta.url), 'utf8'),
    );
    expect(config.requiredChecks).toContain('services');
    const passed = (name: string) => ({
      name,
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
    });
    const allButServices = facts({
      config,
      checkRuns: config.requiredChecks.filter((name) => name !== 'services').map(passed),
      reviews: [review('argus'), review('iris')],
    });
    expect(failedIds(allButServices)).toEqual([3]);
  });

  it('refuses an unticked or missing Done-when list', () => {
    const unticked = BODY.replace('- [x] tests pass', '- [ ] tests pass');
    const noList = 'Closes #42\n\nAgent: Daedalus';
    const ok = (body: string) => [review('argus', { bodyHash: bodyHash(body) })];
    expect(failedIds(facts({ body: unticked, reviews: ok(unticked) }))).toEqual([6]);
    expect(failedIds(facts({ body: noList, reviews: ok(noList) }))).toEqual([6]);
  });

  it('needs a red-team record when a harness path changes', () => {
    const harness = {
      changedFiles: ['scripts/merge-gate.ts'],
      labels: ['sensitive'],
      reviews: [review('argus'), review('cerberus')],
    };
    expect(failedIds(facts(harness))).toEqual([7]);
    const withRedTeam = { ...harness, reviews: [...harness.reviews, review('redteam')] };
    expect(failedIds(facts(withRedTeam))).toEqual([]);
    expect(failedIds(facts({ ...harness, changedFiles: ['packages/db/CLAUDE.md'] }))).toEqual([7]);
  });

  it('sees dot folders: a hidden folder inside a sensitive or harness path still counts', () => {
    const auth = facts({ changedFiles: ['packages/auth/.internal/session.ts'], labels: [] });
    expect(evaluate(auth).tier).toBe('sensitive');
    const evil = facts({ changedFiles: ['.github/workflows/.evil.yml'], labels: [] });
    expect(failedIds(evil)).toContain(7);
    const md = facts({ closingIssues: [], changedFiles: ['apps/web/.x/CLAUDE.md'] });
    expect(failedIds(md)).toContain(2);
  });

  it('needs required checks from GitHub Actions, not another app with the same name', () => {
    const fake = { name: 'ci', status: 'completed', conclusion: 'success', app: 'some-app' };
    const rg = {
      name: 'risk-gate',
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
    };
    expect(failedIds(facts({ checkRuns: [fake, rg] }))).toEqual([3]);
  });

  it('refuses a title that would skip CI on main, and an issue in another repo', () => {
    expect(failedIds(facts({ title: 'fix [skip ci]' }))).toEqual([2]);
    const other = {
      number: 42,
      inRepo: false,
      labels: [],
      doneWhenBoxes: 0,
      proofs: [],
      areas: ['**'],
    };
    expect(failedIds(facts({ closingIssues: [other] }))).toEqual([2]);
  });

  it('needs at least as many ticked boxes as the issue lists', () => {
    const issue = {
      number: 42,
      inRepo: true,
      labels: ['build-task'],
      doneWhenBoxes: 3,
      proofs: [],
      areas: ['**'],
    };
    expect(failedIds(facts({ closingIssues: [issue] }))).toEqual([6]);
  });

  it('keeps refusing a commit once any reviewer blocked it, even after a later pass', () => {
    const reviews = [review('argus', { verdict: 'block' }), review('argus')];
    expect(failedIds(facts({ reviews }))).toEqual([5]);
  });

  it('refuses an empty change list', () => {
    expect(failedIds(facts({ changedFiles: [] }))).toEqual([2]);
  });
});

describe('doneWhenBoxes', () => {
  it('is not fooled by fences, comments, indented bold or other list markers', () => {
    const body = [
      '**Done when**',
      '- [x] one',
      '  **Evidence:** output below',
      '```',
      '# not a heading',
      '- [x] fake box in a fence',
      '```',
      '<!-- - [x] fake box in a comment -->',
      '+ [ ] plus marker',
      '1. [ ] numbered',
      '> - [ ] quoted',
      '- [X] two',
    ].join('\n');
    expect(doneWhenBoxes(body)).toEqual({ ticked: 2, unticked: 3 });
  });

  it('reads boxes under a bold or heading "Done when" until the next heading', () => {
    const body = '## Done when\n- [x] a\n* [X] b\n- [ ] c\n\n## Notes\n- [ ] not counted';
    expect(doneWhenBoxes(body)).toEqual({ ticked: 2, unticked: 1 });
    expect(doneWhenBoxes('**Done when**\n- [x] a\n**Predicted tier:** x\n- [ ] no')).toEqual({
      ticked: 1,
      unticked: 0,
    });
    expect(doneWhenBoxes('nothing here')).toEqual({ ticked: 0, unticked: 0 });
  });
});

describe('Done-when boxes the gate proves (#253)', () => {
  const PROOF_BODY = [
    'Closes #42',
    '',
    '**Done when**',
    '- [x] it works at `aaaaaaa`',
    '- [ ] the tenancy suite passes (proof: ci:services)',
    '- [ ] Iris reviewed the screens (proof: iris)',
    '',
    'Agent: Daedalus',
  ].join('\n');
  // One entry per box of the issue's list: the proof it names, or null.
  const issue = (proofs: (string | null)[] = [null, 'ci:services', 'iris']) => ({
    number: 42,
    inRepo: true,
    labels: ['build-task'],
    doneWhenBoxes: 3,
    proofs,
    areas: ['**'],
  });
  const SCOPE = { name: 'Scope (can this PR affect the services checks?)', conclusion: 'success' };
  const RAN = { name: 'Scoped checks ran', conclusion: 'success' };
  const services = (over: Partial<Facts['checkRuns'][number]> = {}) => ({
    name: 'services',
    status: 'completed',
    conclusion: 'success',
    app: 'github-actions',
    sha: SHA,
    steps: [SCOPE, RAN],
    ...over,
  });
  const ci = (extra: Facts['checkRuns'] = []): Facts['checkRuns'] => [
    { name: 'ci', status: 'completed', conclusion: 'success', app: 'github-actions', sha: SHA },
    {
      name: 'risk-gate',
      status: 'completed',
      conclusion: 'success',
      app: 'github-actions',
      sha: SHA,
    },
    ...extra,
  ];
  const proven = (body: string, over: Partial<Facts> = {}): Facts =>
    facts({
      body,
      closingIssues: [issue()],
      checkRuns: ci([services()]),
      labels: ['routine'],
      reviews: [
        review('argus', { bodyHash: bodyHash(body) }),
        review('iris', { bodyHash: bodyHash(body) }),
      ],
      config: { ...facts().config, requireIris: false },
      ...over,
    });

  it('reads the marker at the end of each box line, ticked or not, and nowhere else', () => {
    expect(doneWhenMarks(PROOF_BODY)).toEqual([
      { proof: null, ticked: true },
      { proof: 'ci:services', ticked: false },
      { proof: 'iris', ticked: false },
    ]);
    expect(doneWhenMarks('**Done when**\n- [x] a (proof: ci: design)  ')).toEqual([
      { proof: 'ci:design', ticked: true },
    ]);
    const quoted = [
      '**Done when**',
      '- [ ] mid-line (proof: ci:services) and more',
      '- [ ] in code `(proof: iris)`',
      '- [ ] in code at the end (`(proof: ci:services)`)',
      '- [ ] on the next line',
      '  (proof: ci:services)',
      '- [ ] no parentheses proof: iris',
    ].join('\n');
    expect(doneWhenMarks(quoted).map((box) => box.proof)).toEqual([null, null, null, null, null]);
    expect(doneWhenMarks('(proof: iris)\n- [ ] outside any list')).toEqual([]);
  });

  it('counts a box as ticked when its CI job succeeded on the head commit', () => {
    expect(failedIds(proven(PROOF_BODY))).toEqual([]);
  });

  it('refuses when the named job failed, is pending or is missing', () => {
    expect(
      failedIds(proven(PROOF_BODY, { checkRuns: ci([services({ conclusion: 'failure' })]) })),
    ).toEqual([3, 6]);
    expect(
      failedIds(
        proven(PROOF_BODY, {
          checkRuns: ci([services({ status: 'in_progress', conclusion: null })]),
        }),
      ),
    ).toEqual([3, 6]);
    expect(failedIds(proven(PROOF_BODY, { checkRuns: ci() }))).toEqual([6]);
  });

  it('refuses a job that ran on an older commit, or that did not come from GitHub Actions', () => {
    const older = services({ sha: 'b'.repeat(40) });
    expect(failedIds(proven(PROOF_BODY, { checkRuns: ci([older]) }))).toEqual([6]);
    expect(
      failedIds(proven(PROOF_BODY, { checkRuns: ci([services({ app: 'someone-else' })]) })),
    ).toEqual([6]);
    // A green run on the old commit beside a failing one on the head doesn't rescue it.
    expect(
      failedIds(
        proven(PROOF_BODY, { checkRuns: ci([older, services({ conclusion: 'failure' })]) }),
      ),
    ).toEqual([3, 6]);
  });

  it('still checks the job when the builder ticked the box itself', () => {
    const ticked = PROOF_BODY.replace('- [ ] the tenancy', '- [x] the tenancy');
    expect(failedIds(proven(ticked, { checkRuns: ci() }))).toEqual([6]);
    expect(failedIds(proven(ticked))).toEqual([]);
  });

  it("accepts a marker only on the box where the issue's own list carries it", () => {
    const unnamed = proven(PROOF_BODY, { closingIssues: [issue([null, null, 'iris'])] });
    expect(failedIds(unnamed)).toEqual([6]);
    expect(evaluate(unnamed).items.find((i) => i.id === 6)?.detail).toMatch(/ci:services.*box 2/);
    // The marker copied onto a second box the builder couldn't finish.
    const copied = PROOF_BODY.replace(
      'Iris reviewed the screens (proof: iris)',
      'Iris reviewed (proof: ci:services)',
    );
    const once = issue([null, 'ci:services', null]);
    expect(failedIds(proven(copied, { closingIssues: [once] }))).toEqual([6]);
    // The marker moved to another box, or dropped from the box the issue marked.
    const moved = '**Done when**\n- [ ] a (proof: ci:services)\n- [x] b\n- [x] c';
    expect(failedIds(proven(`Closes #42\n\n${moved}`, { closingIssues: [once] }))).toEqual([6]);
    const dropped = PROOF_BODY.replace(' (proof: ci:services)', '').replace(
      '- [ ] the tenancy',
      '- [x] the tenancy',
    );
    const lost = proven(dropped, { closingIssues: [issue([null, 'ci:services', 'iris'])] });
    expect(failedIds(lost)).toEqual([6]);
    expect(evaluate(lost).items.find((i) => i.id === 6)?.detail).toMatch(/box 2.*ci:services/);
  });

  it('refuses a scoped job that passed without running its checks, and accepts one that ran (#264)', () => {
    const run = (steps: Facts['checkRuns'][number]['steps']) =>
      proven(PROOF_BODY, { checkRuns: ci([services({ steps })]) });
    expect(failedIds(run([SCOPE, RAN]))).toEqual([]);
    // The scope step said run=false: the job is green, and the closing step never ran.
    const skipped = run([SCOPE, { name: 'Scoped checks ran', conclusion: 'skipped' }]);
    expect(failedIds(skipped)).toEqual([6]);
    expect(evaluate(skipped).items.find((i) => i.id === 6)?.detail).toMatch(
      /services.*without running its checks/,
    );
    // No closing step at all (an older head, or a workflow that dropped it).
    expect(failedIds(run([SCOPE]))).toEqual([6]);
    // A job with no scope step has nothing to skip.
    expect(failedIds(run([{ name: 'Build', conclusion: 'success' }]))).toEqual([]);
    // Steps the gate couldn't read prove nothing.
    expect(
      failedIds(proven(PROOF_BODY, { checkRuns: ci([services({ steps: undefined })]) })),
    ).toEqual([6]);
  });

  it('works out whether a scoped job ran from its steps (#264)', () => {
    expect(scopedJobRan([])).toBeNull();
    expect(scopedJobRan([SCOPE])).toBe(false);
    expect(scopedJobRan([SCOPE, RAN])).toBe(true);
    expect(scopedJobRan([SCOPE, { ...RAN, conclusion: 'failure' }])).toBe(false);
    expect(scopedJobRan([{ name: 'Scope: other', conclusion: 'success' }])).toBeNull();
  });

  it('does not count a marker quoted in inline code as a proof', () => {
    const quoted = PROOF_BODY.replace('(proof: iris)', '(`(proof: iris)`)');
    expect(failedIds(proven(quoted))).toEqual([6]);
  });

  it('names no proofs in a batch PR, which ticks one box per task', () => {
    const batch = facts({
      baseRef: 'main',
      headRef: 'staging',
      body: PROOF_BODY,
      reviews: [],
    });
    expect(evaluate(batch).items.find((i) => i.id === 6)?.detail ?? '').toMatch(/batch/);
  });

  it("checks Iris's recorded pass for the head and this PR text", () => {
    const noIris = proven(PROOF_BODY, {
      reviews: [review('argus', { bodyHash: bodyHash(PROOF_BODY) })],
    });
    expect(failedIds(noIris)).toEqual([6]);
    const old = review('iris', { bodyHash: bodyHash(PROOF_BODY), sha: 'b'.repeat(40) });
    expect(
      failedIds(
        proven(PROOF_BODY, { reviews: [review('argus', { bodyHash: bodyHash(PROOF_BODY) }), old] }),
      ),
    ).toEqual([6]);
    const stale = review('iris'); // bodyHash of another text
    expect(
      failedIds(
        proven(PROOF_BODY, {
          reviews: [review('argus', { bodyHash: bodyHash(PROOF_BODY) }), stale],
        }),
      ),
    ).toEqual([6]);
    const hand = review('iris', { bodyHash: bodyHash(PROOF_BODY), meta: undefined });
    expect(
      failedIds(
        proven(PROOF_BODY, {
          reviews: [review('argus', { bodyHash: bodyHash(PROOF_BODY) }), hand],
        }),
      ),
    ).toEqual([6]);
    const blocked = review('iris', { bodyHash: bodyHash(PROOF_BODY), verdict: 'block' });
    expect(
      failedIds(
        proven(PROOF_BODY, {
          reviews: [review('argus', { bodyHash: bodyHash(PROOF_BODY) }), blocked],
        }),
      ),
    ).toEqual([5, 6]);
  });

  it('keeps the unticked and issue-length rules for boxes with no marker', () => {
    const plain = PROOF_BODY.replace('- [x] it works', '- [ ] it works');
    expect(failedIds(proven(plain))).toEqual([6]);
    const short = '**Done when**\n- [x] a\n- [ ] b (proof: ci:services)';
    expect(failedIds(proven(`Closes #42\n\n${short}`))).toEqual([6]);
  });
});

describe('bodyHash', () => {
  it('ignores line-ending differences only', () => {
    expect(bodyHash('a\r\nb')).toBe(bodyHash('a\nb'));
    expect(bodyHash('a\nb')).not.toBe(bodyHash('a\nc'));
  });
});

describe('evaluate: reviews must come from the runner', () => {
  it('ignores an argus or cerberus pass without a Claude Code session (hand-written)', () => {
    const handWritten = review('argus', { meta: undefined });
    expect(evaluate({ ...facts(), reviews: [handWritten] }).items.find((i) => i.id === 5)?.ok).toBe(
      false,
    );
    const noSession = review('argus', { meta: { agent: 'argus-reviewer', sessionId: null } });
    expect(evaluate({ ...facts(), reviews: [noSession] }).items.find((i) => i.id === 5)?.ok).toBe(
      false,
    );
  });

  it('still counts a hand-written block (blocks always count)', () => {
    const blocks = [
      review('argus'),
      review('cerberus'),
      review('cerberus', { verdict: 'block', meta: undefined }),
    ];
    expect(
      evaluate({
        ...facts(),
        labels: ['sensitive'],
        changedFiles: ['packages/auth/x.ts'],
        reviews: blocks,
      }).items.find((i) => i.id === 5)?.ok,
    ).toBe(false);
  });
});

describe('evaluate: only verified sessions count', () => {
  it('ignores a pass whose transcript did not check out', () => {
    const unverified = review('argus', {
      meta: { agent: 'argus-reviewer', sessionId: 's-x', verified: false },
    });
    expect(evaluate(facts({ reviews: [unverified] })).items.find((i) => i.id === 5)?.ok).toBe(
      false,
    );
  });
});

describe('evaluate: a builder PR into staging (Zeus, 2026-11-07)', () => {
  const toStaging = (over: Partial<Facts> = {}) =>
    facts({ baseRef: 'staging', reviews: [], ...over });

  it('merges on the automatic checks alone: no Argus', () => {
    expect(failedIds(toStaging())).toEqual([]);
  });

  it('still needs Cerberus when the PR touches a risky area', () => {
    const risky = toStaging({
      changedFiles: ['packages/db/src/schema.ts'],
      sensitivePatterns: ['packages/db/**'],
      labels: ['sensitive'],
    });
    expect(failedIds(risky)).toEqual([5]);
    expect(failedIds({ ...risky, reviews: [review('cerberus')] })).toEqual([]);
    // Without the risky-area list on main, every staging PR needs Cerberus (fail safe).
    expect(failedIds(toStaging({ cerberusPatterns: null }))).toEqual([5]);
  });

  it('refuses harness paths (they go straight to main) and a branch behind staging', () => {
    const harness = toStaging({
      changedFiles: ['scripts/x.ts'],
      labels: ['sensitive'],
      reviews: [review('cerberus')],
    });
    expect(failedIds(harness)).toContain(7);
    expect(evaluate(toStaging({ behindBy: 2 })).items.find((i) => i.id === 2)?.detail).toMatch(
      /behind staging/,
    );
  });
});

describe('evaluate: the batch PR from staging into main', () => {
  const batchBody =
    'Closes #42\nCloses #43\n\n**Done when**\n- [x] #42 (PR #50): merged into staging through the gate\n- [x] #43 (PR #51): merged into staging through the gate';
  const batch = (over: Partial<Facts> = {}) =>
    facts({
      headRef: 'staging',
      body: batchBody,
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 6,
          proofs: [],
          areas: ['**'],
        },
        {
          number: 43,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 4,
          proofs: [],
          areas: ['**'],
        },
      ],
      reviews: [review('argus', { bodyHash: bodyHash(batchBody) })],
      ...over,
    });

  it('gets the full review, with one ticked box per task', () => {
    expect(failedIds(batch())).toEqual([]);
    expect(failedIds(batch({ reviews: [] }))).toEqual([5]);
  });

  it("refuses a feature's batch unless CI's journey report shows its journey ran and passed (#156)", () => {
    const passed = {
      file: 'tests/journeys/data.int.test.ts',
      name: 'two workspaces stay apart',
      state: 'passed',
      fails: false,
      mode: 'run',
    };
    expect(
      failedIds(
        batch({ journeys: [{ feature: 'data', entries: [passed], files: [passed.file] }] }),
      ),
    ).toEqual([]);
    // A journey file no runner reported holds the batch too (Argus F1 in round 2 on #171).
    const unreported = batch({
      journeys: [
        {
          feature: 'data',
          entries: [passed],
          files: [passed.file, 'tests/journeys/data.spec.ts'],
        },
      ],
    });
    expect(failedIds(unreported)).toEqual([3]);
    const none = batch({ journeys: [{ feature: 'data', entries: null, files: [] }] });
    expect(failedIds(none)).toEqual([3]);
    expect(evaluate(none).items[2]?.detail).toContain('left no journey report');
    expect(
      failedIds(
        batch({
          journeys: [{ feature: 'data', entries: [{ ...passed, fails: true }], files: [] }],
        }),
      ),
    ).toEqual([3]);
    const unreadable = batch({
      journeys: [
        { feature: 'data', entries: null, files: [], unreadable: "vitest.json isn't JSON" },
      ],
    });
    expect(failedIds(unreadable)).toEqual([3]);
    expect(evaluate(unreadable).items[2]?.detail).toBe(
      "the journey report of the services run on this commit can't be read: vitest.json isn't JSON",
    );
    // Only a batch is held by its journey: a PR into staging isn't.
    expect(
      evaluate(facts({ journeys: [{ feature: 'data', entries: null, files: [] }] })).items[2]
        ?.detail,
    ).not.toContain('journey');
  });

  it('holds a batch of several complete features until every one of their journeys passed (#265)', () => {
    const entry = (feature: string, state = 'passed') => ({
      file: `tests/journeys/${feature}.int.test.ts`,
      name: `${feature} works`,
      state,
      fails: false,
      mode: 'run',
    });
    const journey = (feature: string, state?: string) => ({
      feature,
      entries: [entry(feature, state)],
      files: [`tests/journeys/${feature}.int.test.ts`],
    });
    expect(failedIds(batch({ journeys: [journey('workspaces'), journey('sign-in')] }))).toEqual([]);
    const oneFails = batch({ journeys: [journey('workspaces'), journey('sign-in', 'failed')] });
    expect(failedIds(oneFails)).toEqual([3]);
    expect(evaluate(oneFails).items[2]?.detail).toContain('tests/journeys/sign-in.int.test.ts');
    expect(evaluate(oneFails).items[2]?.detail).not.toContain('tests/journeys/workspaces');
    // One feature with no journey test of its own isn't carried by the other's.
    const noOwn = batch({
      journeys: [journey('workspaces'), { ...journey('workspaces'), feature: 'sign-in' }],
    });
    expect(evaluate(noOwn).items[2]?.detail).toContain('no journey test of feature "sign-in"');
    // An unreadable report is one fact: said once, not once per feature.
    const unreadable = batch({
      journeys: ['workspaces', 'sign-in'].map((feature) => ({
        feature,
        entries: null,
        files: [],
        unreadable: "vitest.json isn't JSON",
      })),
    });
    const said = evaluate(unreadable).items[2]?.detail.match(/can't be read/g) ?? [];
    expect(said).toHaveLength(1);
  });

  it('refuses a batch while a follow-up of an earlier batch is open, and checks its follow-up links (#154)', () => {
    const open = {
      number: 148,
      labels: ['build-task', 'follow-up'],
      body: '**Follow-up of:** #130',
      comments: [],
    };
    const refused = batch({ openIssues: [open], mergedBatches: [130] });
    expect(failedIds(refused)).toEqual([2]);
    expect(evaluate(refused).items[1]?.detail).toContain(
      '#148, a follow-up of batch #130, is still open',
    );
    expect(
      failedIds(batch({ prComments: [{ author: 'picasso-canvas', body: 'Follow-up: #999' }] })),
    ).toEqual([2]);
    // A follow-up is a batch's business: a PR into staging or a harness PR isn't held by one.
    expect(
      evaluate(facts({ openIssues: [open], mergedBatches: [130] })).items[1]?.detail,
    ).not.toContain('follow-up');
  });

  it('refuses a batch while a follow-up of an earlier batch was closed without landing (#275)', () => {
    const closed = {
      number: 151,
      labels: ['follow-up'],
      body: '**Follow-up of:** #130',
      stateReason: 'NOT_PLANNED',
      mergedClosers: 0,
      comments: [],
    };
    const refused = batch({ closedFollowUps: [closed], mergedBatches: [130] });
    expect(failedIds(refused)).toEqual([2]);
    expect(evaluate(refused).items[1]?.detail).toContain(
      '#151, a follow-up of batch #130, was closed without landing',
    );
    // One a merged PR closed has landed, and a cut-off list is one fact the gate can't see past.
    expect(
      failedIds(
        batch({
          closedFollowUps: [{ ...closed, stateReason: 'COMPLETED', mergedClosers: 1 }],
          mergedBatches: [130],
        }),
      ),
    ).toEqual([]);
    expect(failedIds(batch({ closedCutOff: true, mergedBatches: [130] }))).toEqual([2]);
  });

  it('refuses a batch while a follow-up an earlier batch linked sits unlanded, though its line was edited out (#277)', () => {
    const edited = {
      number: 300,
      labels: ['follow-up'],
      body: 'no line any more',
      stateReason: 'NOT_PLANNED',
      mergedClosers: 0,
      comments: [],
    };
    const linked = [
      { batch: 130, comments: [{ author: 'picasso-canvas', body: 'Follow-up: #300' }] },
    ];
    const refused = batch({
      closedFollowUps: [edited],
      earlierBatchComments: linked,
      mergedBatches: [130],
    });
    expect(failedIds(refused)).toEqual([2]);
    expect(evaluate(refused).items[1]?.detail).toContain('#300');
    expect(
      failedIds(
        batch({
          closedFollowUps: [{ ...edited, stateReason: 'COMPLETED', mergedClosers: 1 }],
          earlierBatchComments: linked,
          mergedBatches: [130],
        }),
      ),
    ).toEqual([]);
  });

  it('refuses a batch that carries a harness path, or misses a task box', () => {
    expect(
      failedIds(
        batch({
          changedFiles: ['packages/ui/src/button.ts', 'scripts/x.ts'],
          labels: ['sensitive'],
          reviews: [
            review('argus', { bodyHash: bodyHash(batchBody) }),
            review('cerberus', { bodyHash: bodyHash(batchBody) }),
            review('redteam', { bodyHash: bodyHash(batchBody) }),
          ],
        }),
      ),
    ).toEqual([7]);
    const oneBox = 'Closes #42\nCloses #43\n\n**Done when**\n- [x] #42 (PR #50): merged';
    expect(
      failedIds(
        batch({ body: oneBox, reviews: [review('argus', { bodyHash: bodyHash(oneBox) })] }),
      ),
    ).toEqual([6]);
  });
});

describe('evaluate: targets', () => {
  it('refuses any base but main and staging', () => {
    expect(failedIds(facts({ baseRef: 'release' }))).toContain(2);
  });
});

describe('evaluate: round 2 of the #63 review', () => {
  it("refuses a batch while staging holds a commit the gate didn't merge or sync", () => {
    const batchBody =
      'Closes #42\n\n**Done when**\n- [x] #42 (PR #50): merged into staging through the gate';
    const batch = facts({
      headRef: 'staging',
      body: batchBody,
      reviews: [review('argus', { bodyHash: bodyHash(batchBody) })],
      ungatedStaging: ['d'.repeat(40)],
    });
    expect(evaluate(batch).items.find((i) => i.id === 2)?.detail).toMatch(
      /didn't come through the gate: ddddddd/,
    );
    expect(failedIds({ ...batch, ungatedStaging: [] })).toEqual([]);
  });

  it('refuses a builder-protected path or a symlink into staging, not only harness paths', () => {
    const toStaging = (path: string, mode = '100644') =>
      facts({ baseRef: 'staging', reviews: [], changedFiles: [path], changes: [{ mode, path }] });
    expect(failedIds(toStaging('packages/web/tsconfig.json'))).toEqual([7]);
    expect(failedIds(toStaging('apps/web/src/link', '120000'))).toEqual([7]);
    expect(failedIds(toStaging('apps/web/src/page.tsx'))).toEqual([]);
  });

  it('never treats a PR from another repository as the batch', () => {
    expect(failedIds(facts({ headRef: 'staging', crossRepo: true }))).toContain(2);
  });
});

describe('evaluate: round 3 of the #63 review', () => {
  it('refuses a batch that closes an issue no gated staging merge was for', () => {
    const body =
      'Closes #42\nCloses #99\n\n**Done when**\n- [x] #42 (PR #50): merged\n- [x] #99 (PR #51): merged';
    const batch = facts({
      headRef: 'staging',
      body,
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: ['**'],
        },
        {
          number: 99,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: ['**'],
        },
      ],
      reviews: [review('argus', { bodyHash: bodyHash(body) })],
    });
    expect(evaluate(batch).items.find((i) => i.id === 2)?.detail).toMatch(
      /#99 wasn't merged into staging/,
    );
  });
});

describe("evaluate: Athena's own PRs get ship's hand-over checks (#138)", () => {
  it('refuses Done-when evidence that names no commit the reviews hold for', () => {
    const body = 'Closes #42\n\n**Done when**\n- [x] it works at `a767b3d`\n- [x] tests pass\n';
    const f = facts({ body, reviews: [review('argus', { bodyHash: bodyHash(body) })] });
    expect(failedIds(f)).toEqual([6]);
    expect(evaluate(f).items[5]?.detail).toContain("doesn't name the head commit aaaaaaa");
    expect(failedIds({ ...f, evidenceShas: [SHA, 'a767b3d'.padEnd(40, '0')] })).toEqual([]);
  });

  it("refuses a changed file outside the closing issue's Areas, and an issue whose Areas can't be read", () => {
    const outside = facts({
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: ['scripts/**'],
        },
      ],
    });
    expect(failedIds(outside)).toEqual([2]);
    expect(evaluate(outside).items[1]?.detail).toContain(
      "packages/ui/src/button.ts is outside the task's Areas",
    );
    const unread = facts({
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: null,
        },
      ],
    });
    expect(evaluate(unread).items[1]?.detail).toContain("#42's Areas can't be read");
  });

  it("needs a Round section answering the previous round's numbered findings", () => {
    const f = facts({ earlierFindingIds: ['Argus F1'] });
    expect(failedIds(f)).toEqual([6]);
    const body = `${BODY}\n\n**Round 2**\n- Argus F1 [blocking]: fixed.`;
    expect(
      failedIds({
        ...f,
        body,
        reviews: [review('argus', { bodyHash: bodyHash(body) })],
      }),
    ).toEqual([]);
  });

  it('leaves builder PRs into staging to ship, and batches alone', () => {
    const staging = facts({
      baseRef: 'staging',
      body: BODY.replace(' at `aaaaaaa`', ''),
      reviews: [],
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: null,
        },
      ],
    });
    expect(evaluate(staging).items[5]?.detail).not.toContain('head commit');
    expect(evaluate(staging).items[1]?.detail).not.toContain('Areas');
  });
});

describe("evaluate: Areas are a build task's (#138, Argus F2 on #152)", () => {
  it('leaves a section issue, which has no Areas, alone; a build task with none is still refused', () => {
    const section = facts({
      closingIssues: [
        { number: 5, inRepo: true, labels: ['section'], doneWhenBoxes: 2, proofs: [], areas: null },
      ],
    });
    expect(evaluate(section).items[1]?.detail).not.toContain('Areas');
    const task = facts({
      closingIssues: [
        {
          number: 42,
          inRepo: true,
          labels: ['build-task'],
          doneWhenBoxes: 2,
          proofs: [],
          areas: null,
        },
      ],
    });
    expect(evaluate(task).items[1]?.detail).toContain("#42's Areas can't be read");
  });
});

describe('stagingReviewers on the real risky-areas list', () => {
  const list = parsePatternList(
    readFileSync(new URL('../../.github/cerberus-paths.txt', import.meta.url), 'utf8'),
  );

  it('sends the cost caps and their limits to Cerberus (Cerberus F1 on #510)', () => {
    expect(stagingReviewers(['config/ai-limits.ts'], list)).toEqual(['cerberus']);
    expect(stagingReviewers(['packages/ai/src/caps/cost-cap.ts'], list)).toEqual(['cerberus']);
    expect(stagingReviewers(['packages/ai/src/index.ts'], list)).toEqual([]);
  });

  it('sends the eval suites, thresholds and runner to Cerberus (#523)', () => {
    expect(stagingReviewers(['packages/ai/evals/suites/policy.json'], list)).toEqual(['cerberus']);
    expect(stagingReviewers(['packages/ai/evals/run.ts'], list)).toEqual(['cerberus']);
    expect(stagingReviewers(['packages/ai/src/index.ts'], list)).toEqual([]);
  });
});
