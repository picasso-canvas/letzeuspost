import { z } from 'zod';
import { PostSchema } from '../post/post.ts';
import { text } from '../post/text.ts';

// What `writePost` returns (§09): a post's slides (each with its alt text), a caption per network, its sources, and an
// image request per slide for `pickImages`. The slides and captions are the post.json v2 schemas themselves
// (`PostSchema`, §07), so the AI tasks, the render engine and the editor share one shape and cannot drift apart.

/** What a slide's picture should show, in words, for `pickImages` to match against the library (§09, §10). */
const ImageRequestSchema = z.strictObject({ description: text.max(500) });

export const PostContentSchema = z
  .strictObject({
    slides: PostSchema.shape.slides,
    captions: PostSchema.shape.captions,
    /** Where each fact came from; empty when the post states none. */
    sources: z.array(text),
    /** One per slide, in order; `null` for a slide that is type only. */
    imageRequests: z.array(ImageRequestSchema.nullable()),
  })
  .refine(({ slides, imageRequests }) => slides.length === imageRequests.length, {
    path: ['imageRequests'],
    message: 'One image request per slide, `null` for a slide with no picture',
  });

export type PostContent = z.infer<typeof PostContentSchema>;
