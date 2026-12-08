// What the cost caps read about a workspace (#431). Not written yet: the failing tests come first.
import type { Db, WorkspaceCtx } from './db.ts';

export interface WorkspaceAiSpend {
  readonly plan: string | null;
  readonly aiCeilingMicroUsd: number | null;
  readonly spentMicroUsd: number;
}

export function workspaceAiSpend(
  db: Db,
  ctx: WorkspaceCtx,
  _since: Date,
): Promise<WorkspaceAiSpend> {
  return db
    .forWorkspace(ctx)
    .transaction(() => Promise.resolve({ plan: null, aiCeilingMicroUsd: null, spentMicroUsd: 0 }));
}
