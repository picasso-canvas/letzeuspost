// What the cost caps read before each AI call (#431, §22 Controls 8): the workspace's plan, the ceiling Zeus raised it
// to (none until he has), and what its calls cost since a time (the start of the month), added up from its `ai_usage`
// rows; and every workspace's spend today, as one number from 0017's `ai_spend_today()`. Both read through
// `db.forWorkspace`, so row-level security keeps every row read to the workspace's own calls. The
// rule itself (which ceiling, the warning, the pause) is @lzp/ai's `checkAiCaps`, with the amounts from
// config/plans.ts.
import { and, eq, gte, sql } from 'drizzle-orm';
import { checkedId, type Db, type WorkspaceCtx } from './db.ts';
import { workspace } from './schema/accounts.ts';
import { aiUsage } from './schema/ai-usage.ts';

export interface WorkspaceAiSpend {
  /** Set by billing (§02); null until it has. */
  readonly plan: string | null;
  /** Zeus's raise, in micro-dollars; null when the plan's ceiling applies. */
  readonly aiCeilingMicroUsd: number | null;
  /** What the workspace's calls since `since` cost, in micro-dollars. */
  readonly spentMicroUsd: number;
}

/** A time a query can compare `timestamptz` with: an actual date, not `Invalid Date`. */
export function checkedTime(name: string, value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`${name}: expected a date and time`);
  }
  return value;
}

/** The workspace's plan, raised ceiling and AI spend since `since`. */
export async function workspaceAiSpend(
  db: Db,
  ctx: WorkspaceCtx,
  since: Date,
): Promise<WorkspaceAiSpend> {
  const workspaceId = checkedId('workspace', ctx.workspaceId);
  const from = checkedTime('workspaceAiSpend: since', since);
  return db.forWorkspace(ctx).transaction(async (tx) => {
    const [space] = await tx
      .select({ plan: workspace.plan, aiCeilingMicroUsd: workspace.aiCeilingMicroUsd })
      .from(workspace)
      .where(eq(workspace.id, workspaceId));
    if (space === undefined) throw new Error('workspaceAiSpend: the workspace is not there');
    // A sum of bigints is a numeric in Postgres; as text, so no count is rounded on its way to a number.
    const [spent] = await tx
      .select({ total: sql<string>`coalesce(sum(${aiUsage.costMicroUsd}), 0)::text` })
      .from(aiUsage)
      .where(and(eq(aiUsage.workspaceId, workspaceId), gte(aiUsage.createdAt, from)));
    const spentMicroUsd = Number(spent?.total ?? '0');
    if (!Number.isSafeInteger(spentMicroUsd)) {
      throw new Error('workspaceAiSpend: the spend is too large to count exactly');
    }
    return { ...space, spentMicroUsd };
  });
}

/**
 * What every workspace's AI calls have cost today (the UTC day, by the database's clock), in micro-dollars, for the
 * global daily cap: 0017's `ai_spend_today()`, the owner role's function that gives the app role this one number and
 * no row. Called in the transaction of the workspace whose call is being checked, as every app-role read is.
 */
export async function globalAiSpendToday(db: Db, ctx: WorkspaceCtx): Promise<number> {
  checkedId('workspace', ctx.workspaceId);
  const result = await db
    .forWorkspace(ctx)
    .transaction((tx) =>
      tx.execute<{ total: string }>(sql`select ai_spend_today()::text as total`),
    );
  const total = Number(result.rows[0]?.total);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error("globalAiSpendToday: today's spend did not come back as a count");
  }
  return total;
}
