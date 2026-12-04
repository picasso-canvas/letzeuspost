import { describe, expect, it } from 'vitest';
import { z } from 'zod';

describe('zod in @lzp/ai', () => {
  it('resolves from this package, so a task can define its own output schema', () => {
    const schema = z.strictObject({ description: z.string() });
    expect(schema.safeParse({ description: 'a logo' }).success).toBe(true);
    expect(schema.safeParse({ description: 'a logo', extra: 1 }).success).toBe(false);
  });
});
