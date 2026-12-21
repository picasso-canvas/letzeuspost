// The post status machine (§11 Post statuses; §13 Data model: "Statuses change in one place: packages/core holds the
// post status machine. Every change goes through it, writes an audit_event, and is refused if the move isn't
// allowed"). It answers whether a post may go from one status to another in its brand's approval mode; packages/db's
// `movePostStatus` asks it before every change and writes the change with its audit_event, and Postgres checks the
// same list again (packages/db's migration 0014, the second wall).
//
// The moves are the ones §11 (and §04, §08, §09 for the Needs a fix, Failed and Retry ones) name, nothing more: a move
// the plan doesn't name (regenerating an approved post, editing an exported one) is refused until the plan adds it.

/** §11: `Generating` → `Needs a fix` → `In review` → `With client` → `Changes requested` → `Approved` → `Exported`, plus `Failed`. */
export const POST_STATUSES = [
  'generating',
  'needs-fix',
  'in-review',
  'with-client',
  'changes-requested',
  'approved',
  'exported',
  'failed',
] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

/** §11: a brand's posts are approved by nobody, by the agency, or by the agency and then the client. */
export const APPROVAL_MODES = ['none', 'agency', 'agency-then-client'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** One allowed move, and the approval modes it belongs to (`any`: every brand's posts, whatever its mode). */
export interface StatusMoveRule {
  readonly from: PostStatus;
  readonly to: PostStatus;
  readonly modes: readonly ApprovalMode[] | 'any';
}

const ANY = 'any';
const CLIENT = ['agency-then-client'] as const;

/** Every move a post's status may make (§11). */
export const POST_STATUS_MOVES: readonly StatusMoveRule[] = [
  // The pipeline (§09): fit or QC failed; a crash or a final refusal (§08, §22).
  { from: 'generating', to: 'needs-fix', modes: ANY },
  { from: 'generating', to: 'failed', modes: ANY },
  // QC passes: §11's table, one path per mode.
  { from: 'generating', to: 'approved', modes: ['none'] },
  { from: 'generating', to: 'in-review', modes: ['agency', 'agency-then-client'] },
  // Agency: an editor approves.
  { from: 'in-review', to: 'approved', modes: ['agency'] },
  // Agency then client: sent; approved by the client (or on their behalf), or changes asked for and resent.
  { from: 'in-review', to: 'with-client', modes: CLIENT },
  { from: 'with-client', to: 'approved', modes: CLIENT },
  { from: 'with-client', to: 'changes-requested', modes: CLIENT },
  { from: 'changes-requested', to: 'with-client', modes: CLIENT },
  // Only an approved post is exported (§13).
  { from: 'approved', to: 'exported', modes: ANY },
  // An edit bigger than a small fix goes back to whoever approved it (§11 Editing after approval).
  { from: 'approved', to: 'in-review', modes: ['agency'] },
  { from: 'approved', to: 'with-client', modes: CLIENT },
  // Retry (§04: "a post fails → reason + Retry"; the Inbox's Needs a fix: open, retry).
  { from: 'needs-fix', to: 'generating', modes: ANY },
  { from: 'failed', to: 'generating', modes: ANY },
];

/** The words the app shows for each status (§05 Status colors). */
const LABELS: Record<PostStatus, string> = {
  generating: 'Generating',
  'needs-fix': 'Needs a fix',
  'in-review': 'In review',
  'with-client': 'With client',
  'changes-requested': 'Changes requested',
  approved: 'Approved',
  exported: 'Exported',
  failed: 'Failed',
};

const MODE_LABELS: Record<ApprovalMode, string> = {
  none: 'None',
  agency: 'Agency',
  'agency-then-client': 'Agency then client',
};

/** A move asked for: the post's status now, the one wanted, and its brand's approval mode (none chosen yet: null). */
export interface StatusMove {
  readonly from: PostStatus;
  readonly to: PostStatus;
  readonly mode: ApprovalMode | null;
}

export type MoveAnswer = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const isStatus = (value: string): value is PostStatus => Object.hasOwn(LABELS, value);
const isMode = (value: string): value is ApprovalMode => Object.hasOwn(MODE_LABELS, value);
const refused = (reason: string): MoveAnswer => ({ ok: false, reason });

/**
 * Whether a post may go from `from` to `to` in its brand's approval mode, and, if not, why, in words the app can show.
 * The values may come from a database row, so a status or mode the machine doesn't know is refused, not trusted.
 */
export function checkStatusMove({ from, to, mode }: StatusMove): MoveAnswer {
  for (const status of [from, to]) {
    if (!isStatus(status)) return refused(`Not a post status: ${String(status)}`);
  }
  if (mode !== null && !isMode(mode)) return refused(`Not an approval mode: ${String(mode)}`);
  if (from === to) return refused(`The post is already ${LABELS[to]}`);
  if (to === 'exported' && from !== 'approved') {
    return refused('Only an approved post can be exported');
  }
  const rule = POST_STATUS_MOVES.find((each) => each.from === from && each.to === to);
  if (rule === undefined) {
    return refused(`A post can't go from ${LABELS[from]} to ${LABELS[to]}`);
  }
  if (rule.modes === ANY || (mode !== null && rule.modes.includes(mode))) return { ok: true };
  const modes = rule.modes.map((each) => MODE_LABELS[each]).join(' or ');
  return refused(
    `A post can go from ${LABELS[from]} to ${LABELS[to]} only in approval mode ${modes}`,
  );
}
