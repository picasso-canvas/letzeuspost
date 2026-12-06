import { z } from 'zod';

// Stub so the first test run fails on its assertions, not on a missing import; the schema follows in the next commit.
export const PostContentSchema = z.unknown();
export type PostContent = { slides: { alt: string }[]; imageRequests: unknown[] };
