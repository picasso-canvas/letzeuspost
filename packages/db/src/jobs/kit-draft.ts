// The kit draft's rows (#407, §06 Every way to start a kit; Zeus's decisions 1 and 2 on #407): apps/worker's
// `kit-draft` job loads what a brand's draft is made from (its current kit, its answers to §06's 8 questions and its
// ready files) and writes the draft, one row per brand. Every step runs through the job's `db.forWorkspace` handle, so
// a job sees only its workspace's rows, and finds a brand only by its id.
//
// Nothing unchecked is written: the answers go through the schema the app passes (@lzp/ai's `AnswersSchema`, which
// this package doesn't depend on) and a draft's kit through the kit's (@lzp/core's `BrandKitSchema`), as `brandKits`
// takes it. A draft is upserted on its brand's key, so saving again (a rerun, a retry) replaces the one row and never
// adds a second. The agency's Save, which makes the kit version, stays `brandKits(…).saveKit`'s.
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkedId, type Scoped } from '../db.ts';
import { asset } from '../schema/assets.ts';
import { brand, brandKitDraft, brandKitVersion } from '../schema/brands.ts';

/** What checks a value: a zod schema is one. */
export interface Checker<T> {
  parse: (value: unknown) => T;
}

/** A ready picture of the brand's library: the logo or a post screenshot. */
export interface DraftPicture {
  readonly id: string;
  readonly createdAt: Date;
}

/** A ready document of the brand's library, with the text read from it (a PDF's, §06). */
export interface DraftDocument extends DraftPicture {
  readonly text: string;
}

/** What a brand's draft is made from. */
export interface KitDraftInputs<Kit, Answers> {
  readonly brand: { readonly id: string; readonly nameEn: string };
  /** The brand's current kit version's kit; null before its first Save. */
  readonly kit: Kit | null;
  /** The agency's answers, and the day they were given; null until the agency answers. */
  readonly answers: Answers | null;
  readonly answersOn: string | null;
  /** The newest ready logo, or none. */
  readonly logo: DraftPicture | null;
  /** The newest ready post screenshots (asset kind `example`), newest first, at most `limits.screenshots`. */
  readonly screenshots: readonly DraftPicture[];
  /** The newest ready documents with text, newest first, at most `limits.documents`. */
  readonly documents: readonly DraftDocument[];
}

/** A draft as the job writes it. */
export interface DraftToSave {
  readonly kit: unknown;
  readonly needsYou: readonly string[];
  readonly failed: readonly string[];
  readonly temporaryWordmark: boolean;
  readonly lookFonts: unknown;
}

/** A draft as it is stored. */
export interface SavedDraft<Kit> {
  readonly kit: Kit;
  readonly needsYou: readonly string[];
  readonly failed: readonly string[];
  readonly temporaryWordmark: boolean;
  readonly lookFonts: unknown;
  readonly draftedAt: Date;
}

export interface KitDrafts<Kit, Answers> {
  /** What the brand's draft is made from; null for a brand this workspace doesn't have. */
  load: (brandId: string) => Promise<KitDraftInputs<Kit, Answers> | null>;
  /**
   * Checks the draft's kit, then writes it as the brand's one draft, replacing any it had, in one statement. A brand
   * this workspace doesn't have is refused.
   */
  save: (brandId: string, draft: DraftToSave) => Promise<void>;
  /** Checks the answers and their day, then writes them on the brand. A brand this workspace doesn't have is refused. */
  saveAnswers: (brandId: string, answers: unknown, answersOn: string) => Promise<void>;
  /** The brand's draft; none for a brand this workspace doesn't have, or one not drafted yet. */
  draft: (brandId: string) => Promise<SavedDraft<Kit> | null>;
}

/** How many files a draft reads: §06's 3–10 recent posts, and a model call per document. */
export interface DraftLimits {
  readonly screenshots: number;
  readonly documents: number;
}

export const DRAFT_LIMITS: DraftLimits = { screenshots: 10, documents: 10 };

const day = z.iso.date();
const paths = z.array(z.string().min(1).max(200)).max(200);

/** A ready, processed picture or document of the brand that isn't a duplicate of another file. */
const ready = (brandId: string) =>
  and(eq(asset.brandId, brandId), eq(asset.status, 'ready'), isNull(asset.duplicateOf));

export function kitDrafts<Kit, Answers>(
  db: Scoped,
  schemas: { kit: Checker<Kit>; answers: Checker<Answers> },
  limits: DraftLimits = DRAFT_LIMITS,
): KitDrafts<Kit, Answers> {
  return {
    load: async (brandId) => {
      const id = checkedId('brand', brandId);
      const found = await db.transaction(async (tx) => {
        const [row] = await tx
          .select({
            id: brand.id,
            nameEn: brand.nameEn,
            answers: brand.answers,
            answersOn: brand.answersOn,
            kit: brandKitVersion.kit,
          })
          .from(brand)
          .leftJoin(
            brandKitVersion,
            and(
              eq(brandKitVersion.brandId, brand.id),
              eq(brandKitVersion.version, brand.currentKitVersion),
            ),
          )
          .where(eq(brand.id, id));
        if (row === undefined) return null;
        const pictures = (kind: 'logo' | 'example', limit: number) =>
          tx
            .select({ id: asset.id, createdAt: asset.createdAt })
            .from(asset)
            .where(
              and(
                ready(id),
                eq(asset.kind, kind),
                isNotNull(asset.sha256),
                isNotNull(asset.perceptualHash),
              ),
            )
            .orderBy(desc(asset.createdAt), desc(asset.id))
            .limit(limit);
        const [logo] = await pictures('logo', 1);
        const screenshots = await pictures('example', limits.screenshots);
        const documents = await tx
          .select({ id: asset.id, createdAt: asset.createdAt, text: asset.extractedText })
          .from(asset)
          .where(
            and(
              ready(id),
              eq(asset.kind, 'document'),
              isNotNull(asset.extractedText),
              sql`btrim(${asset.extractedText}) <> ''`,
            ),
          )
          .orderBy(desc(asset.createdAt), desc(asset.id))
          .limit(limits.documents);
        return { row, logo: logo ?? null, screenshots, documents };
      });
      if (found === null) return null;
      const { row, logo, screenshots, documents } = found;
      return {
        brand: { id: row.id, nameEn: row.nameEn },
        kit: row.kit === null ? null : schemas.kit.parse(row.kit),
        answers: row.answers === null ? null : schemas.answers.parse(row.answers),
        answersOn: row.answersOn,
        logo,
        screenshots,
        documents: documents.map((document) => ({ ...document, text: document.text ?? '' })),
      };
    },

    save: async (brandId, draft) => {
      const id = checkedId('brand', brandId);
      const values = {
        kit: schemas.kit.parse(draft.kit),
        needsYou: paths.parse(draft.needsYou),
        failed: paths.parse(draft.failed),
        temporaryWordmark: z.boolean().parse(draft.temporaryWordmark),
        lookFonts: draft.lookFonts ?? null,
      };
      await db.transaction(async (tx) => {
        const [found] = await tx
          .select({ workspaceId: brand.workspaceId })
          .from(brand)
          .where(eq(brand.id, id));
        if (found === undefined) throw new Error('no such brand in this workspace');
        await tx
          .insert(brandKitDraft)
          .values({ workspaceId: found.workspaceId, brandId: id, ...values })
          .onConflictDoUpdate({
            target: brandKitDraft.brandId,
            set: { ...values, draftedAt: sql`now()` },
          });
      });
    },

    saveAnswers: async (brandId, answers, answersOn) => {
      const id = checkedId('brand', brandId);
      const checked = schemas.answers.parse(answers);
      const on = day.parse(answersOn);
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(brand)
          .set({ answers: checked, answersOn: on, updatedAt: sql`now()` })
          .where(eq(brand.id, id))
          .returning({ id: brand.id });
        if (updated.length === 0) throw new Error('no such brand in this workspace');
      });
    },

    draft: async (brandId) => {
      const id = checkedId('brand', brandId);
      const [row] = await db.transaction((tx) =>
        tx
          .select({
            kit: brandKitDraft.kit,
            needsYou: brandKitDraft.needsYou,
            failed: brandKitDraft.failed,
            temporaryWordmark: brandKitDraft.temporaryWordmark,
            lookFonts: brandKitDraft.lookFonts,
            draftedAt: brandKitDraft.draftedAt,
          })
          .from(brandKitDraft)
          .where(eq(brandKitDraft.brandId, id)),
      );
      return row === undefined ? null : { ...row, kit: schemas.kit.parse(row.kit) };
    },
  };
}
