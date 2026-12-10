import type { ClosedFollowUp, OpenIssue } from '../lib/follow-ups.ts';
import type { JourneyEntry } from '../lib/journey-proof.ts';
import type { RawChange } from '../lib/protected.ts';
export const REVIEWERS = ['argus', 'cerberus', 'iris', 'redteam'] as const;
export type Reviewer = (typeof REVIEWERS)[number];
export type Verdict = 'pass' | 'block';
export type Tier = 'sensitive' | 'routine';

/** One verdict in Athena's local record, for one PR at one head commit and one PR text. Records are append-only. */
export interface ReviewRecord {
  pr: number;
  sha: string;
  reviewer: Reviewer;
  verdict: Verdict;
  bodyHash: string;
  summary: string;
  at: string;
  /** For runs by scripts/review.ts: which agent answered, in which Claude Code session. */
  meta?: { agent: string; sessionId: string | null; bundle?: string; verified?: boolean };
  /** Set by the gate when the record was made at an earlier head with the same change (carry.ts). */
  carriedFrom?: string;
}

/** `.github/merge-gate.json`, always read from `main`. */
export interface GateConfig {
  requiredChecks: string[];
  /** Checks required only on a PR that changes a file matching one of `paths` (#521). */
  conditionalChecks: { name: string; paths: string[] }[];
  requireTierLabel: boolean;
  requireIris: boolean;
  uiPaths: string[];
  harnessPaths: string[];
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  /** The GitHub App that created the run; required checks must come from GitHub Actions. */
  app: string | null;
  /** The run's page (`…/actions/runs/<id>/job/<id>` for an Actions job), where the gate finds its artifacts (#156). */
  url?: string | null;
  /** The commit the run is for: a proof counts only on the PR's head (#253). */
  sha?: string | null;
  /** The job's steps, as the Actions API lists them; read only for a job a Done-when box names as its proof (#264). */
  steps?: { name: string; conclusion: string | null }[];
}

export interface ClosingIssue {
  number: number;
  /** False when the PR closes an issue in another repository. */
  inRepo: boolean;
  labels: string[];
  /** Boxes in the issue's own Done-when list, which Athena wrote. */
  doneWhenBoxes: number;
  /** One entry per box of that list: the proof the gate makes (`ci:<job>`, `iris`) or null. A PR may name only these, on these boxes (#253). */
  proofs: (string | null)[];
  /** The paths and globs on the issue's **Areas:** line (#138); null when it can't be read. */
  areas: string[] | null;
}

/** Everything the gate looks at. Only check runs, `main`'s files and the local record count as proof. */
export interface Facts {
  pr: number;
  paused: string | null;
  state: string;
  isDraft: boolean;
  baseRef: string;
  /** The PR's branch: `staging` marks the batch PR into `main` (only from this repository). */
  headRef: string;
  /** True when the PR's branch lives in another repository (a fork). */
  crossRepo: boolean;
  headSha: string;
  title: string;
  mergeable: string;
  behindBy: number | null;
  body: string;
  closingIssues: ClosingIssue[];
  changedFiles: string[];
  /** The changed files with their new modes (`git diff --raw`), for ship's refusals on staging and batch PRs. */
  changes: RawChange[];
  /** For a batch: first-parent commits on staging the gate didn't merge or sync (staging.ts). */
  ungatedStaging: string[];
  /** Task issues the merge log shows were merged into staging (a batch may close only these). */
  gatedIssues: number[];
  /** Commits the Done-when evidence may name: the head, and any reviewed commit it only merged main into (#138). */
  evidenceShas: string[];
  /** The previous review round's numbered findings (`Argus F1`), which a Round section must answer (#138). */
  earlierFindingIds: string[];
  /**
   * For each feature a batch completes (a batch may close several, #265): the journey tests the `services` run on its
   * head commit reported (#156); `entries` is null when there's no report, and `unreadable` says why one can't be
   * read. Empty for any other PR, a batch with no feature, and a feature whose other tasks are still open.
   */
  journeys: {
    feature: string;
    entries: JourneyEntry[] | null;
    /** Every file under `tests/journeys/` at the head commit, so an unreported journey test is caught. */
    files: string[];
    unreadable?: string;
  }[];
  /** For each feature the batch is only a part of: its open build tasks the batch doesn't close, which the gate prints. */
  journeyParts: { feature: string; open: number[] }[];
  /** For a batch: the open issues, the batch PRs merged into main, and this PR's comments (#154, follow-ups). */
  openIssues: OpenIssue[];
  /** The open-issue list hit its limit (#170): the gate refuses rather than miss a follow-up. */
  openIssuesCutOff: boolean;
  /** For a batch: closed issues with a **Follow-up of:** line, and whether that list hit its limit (#275). */
  closedFollowUps: ClosedFollowUp[];
  closedCutOff: boolean;
  /** The comments of each earlier merged batch, with authors: Athena's `Follow-up: #N` lines there are checked (#277). */
  earlierBatchComments: { batch: number; comments: { author: string; body: string }[] }[];
  mergedBatches: number[];
  /** A batch PR's comments with their authors: only Zeus's account links a follow-up (#154). */
  prComments: { author: string; body: string }[];
  labels: string[];
  checkRuns: CheckRun[];
  statuses: { context: string; state: string }[];
  reviews: ReviewRecord[];
  sensitivePatterns: string[] | null;
  /** `.github/cerberus-paths.txt` on main: the risky areas Cerberus reviews per PR into staging. Null: every one. */
  cerberusPatterns: string[] | null;
  config: GateConfig;
}

export interface ItemResult {
  id: number;
  title: string;
  ok: boolean;
  detail: string;
}

export interface GateResult {
  ok: boolean;
  tier: Tier;
  items: ItemResult[];
}
