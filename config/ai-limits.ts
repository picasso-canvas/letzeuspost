// The AI cost caps' limits (#431, §22 Controls 8, §02 Running out and limits). Sensitive file (§13). The cap amounts
// themselves are §02's and live with the plans in ./plans.ts (each plan's `aiCeiling`, `globalDailyAiCap`); this file
// holds how the caps act on them. The other bounds §22 names are where they're enforced: the most output a call may
// use in packages/ai/src/anthropic-provider.ts, a schema failure retried once in packages/ai/src/runner.ts, `fitFix`'s
// 2 tries in packages/ai/src/tasks/fit-fix.ts, and at most 4 posts at a time per workspace in the `ai` queue's group
// concurrency (packages/db/src/jobs/queues.ts, §13).
import { z } from 'zod';

export const aiLimitsSchema = z.strictObject({
  /** From this share of a cap (a workspace's month, or the day across every workspace), each call warns (§22). */
  warnAtPercent: z.int().min(1).max(99),
});

export const aiLimits = {
  warnAtPercent: 80,
} as const satisfies z.input<typeof aiLimitsSchema>;

aiLimitsSchema.parse(aiLimits);
