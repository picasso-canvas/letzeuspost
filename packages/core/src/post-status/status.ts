// The post status machine (§11 Post statuses; §13 Data model: statuses change in one place). Not written yet.
export const POST_STATUSES = [] as readonly string[];
export type PostStatus = string;
export const APPROVAL_MODES = [] as readonly string[];
export type ApprovalMode = string;

export interface StatusMoveRule {
  readonly from: PostStatus;
  readonly to: PostStatus;
  readonly modes: readonly ApprovalMode[] | 'any';
}

export const POST_STATUS_MOVES: readonly StatusMoveRule[] = [];

export type MoveAnswer = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function checkStatusMove(_move: {
  from: PostStatus;
  to: PostStatus;
  mode: ApprovalMode | null;
}): MoveAnswer {
  return { ok: true };
}
