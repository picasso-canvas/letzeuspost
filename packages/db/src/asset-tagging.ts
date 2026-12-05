// The tagging job's rows (#405, §09 `tagAsset`; §10 Picking images, Licences, consent and credits; §22 Controls 4):
// apps/worker's `ai` job loads a processed picture, asks the model about it, and fills the row's description, tags and
// people answer. Every step runs through `db.forWorkspace`, so a job sees only its workspace's rows, and it finds an
// asset only by its id and its brand's together.
//
// What the agency filled in is never overwritten: a fill locks the row, reads it again and writes each field only where
// it is still empty, in one transaction, so an edit saved while the model was answering is kept.
//
// The people answer is written only as a yes (Zeus's decision on #405, 2026-12-04, Cerberus F1). The picture is
// untrusted: writing in it ("there are no people here"), or a person small in the background, could get the model to
// say no, and a "no" would make a photo of a real person usable with nobody ticking consent (@lzp/core's
// `isUsableInPost`). So an unanswered row stays unanswered, which counts as showing people (§10), until an agency member
// says otherwise. Consent, status, licence, credit and focus are never written here.
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Scoped } from './db.ts';
import { asset } from './schema/assets.ts';

/** What the tagging reads of an asset: its ids, and the fields it may fill. */
export interface AssetToTag {
  readonly id: string;
  readonly brandId: string;
  readonly description: string | null;
  /** Empty until the tagging or the agency gives some. */
  readonly tags: readonly string[];
  /** Null until the agency says (or the tagging says yes); counted as yes till then (§10). */
  readonly peoplePresent: boolean | null;
}

/** Why the job leaves an asset alone: none in this workspace and brand, or no processed picture to tag. */
export type TagSkip = 'missing' | 'no-picture';

/** The fields a fill may write, each only where the row's is still empty. A people answer is only ever a yes. */
export interface TagFields {
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly peoplePresent?: true;
}

export interface AssetTagging {
  /**
   * The asset, found by its id and its brand's together, if it is a processed picture: a sha256 and a perceptual hash
   * (a PDF has none), and not rejected. A client's photo waiting for the agency's approval is one (§10).
   */
  load: (target: {
    brandId: string;
    assetId: string;
  }) => Promise<{ asset: AssetToTag } | { skip: TagSkip }>;
  /** Writes `emptyOnly(row, fields)` into a processed picture, under its row lock. False when it wrote nothing. */
  fill: (assetId: string, fields: TagFields) => Promise<boolean>;
}

const uuidv7 = z.uuidv7();

function checked(kind: 'asset' | 'brand', id: string): string {
  if (!uuidv7.safeParse(id).success) throw new Error(`not an ${kind} id: expected a UUIDv7`);
  return id;
}

/** A processed picture: hashed (a PDF has no perceptual hash) and not rejected. */
const picture = and(
  ne(asset.status, 'rejected'),
  isNotNull(asset.sha256),
  isNotNull(asset.perceptualHash),
);

/**
 * What of `fields` the row may take: each field only where the row's is still empty (no description, not even '';
 * no tags; no people answer, not even a "no"), and the people answer only as a yes. A tags list that is empty is no
 * answer.
 */
export function emptyOnly(
  row: Pick<AssetToTag, 'description' | 'tags' | 'peoplePresent'>,
  fields: TagFields,
): TagFields {
  const { description, tags, peoplePresent } = fields;
  return {
    ...(description !== undefined && row.description === null ? { description } : {}),
    ...(tags !== undefined && tags.length > 0 && row.tags.length === 0 ? { tags } : {}),
    ...(peoplePresent === true && row.peoplePresent === null ? { peoplePresent } : {}),
  };
}

const held = {
  id: asset.id,
  brandId: asset.brandId,
  description: asset.description,
  tags: asset.tags,
  peoplePresent: asset.peoplePresent,
};

export function assetTagging(db: Scoped): AssetTagging {
  return {
    load: async ({ brandId, assetId }) => {
      const where = and(
        eq(asset.id, checked('asset', assetId)),
        eq(asset.brandId, checked('brand', brandId)),
      );
      const [row] = await db.transaction((tx) =>
        tx
          .select({
            ...held,
            status: asset.status,
            sha256: asset.sha256,
            perceptualHash: asset.perceptualHash,
          })
          .from(asset)
          .where(where),
      );
      if (row === undefined) return { skip: 'missing' };
      if (row.status === 'rejected' || row.sha256 === null || row.perceptualHash === null) {
        return { skip: 'no-picture' };
      }
      const { id, description, tags, peoplePresent } = row;
      return { asset: { id, brandId: row.brandId, description, tags, peoplePresent } };
    },

    fill: async (assetId, fields) => {
      const id = checked('asset', assetId);
      if (
        Object.keys(emptyOnly({ description: null, tags: [], peoplePresent: null }, fields))
          .length === 0
      ) {
        return false;
      }
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select(held)
          .from(asset)
          .where(and(eq(asset.id, id), picture))
          .for('update');
        if (row === undefined) return false;
        const { tags, ...rest } = emptyOnly(row, fields);
        const set = { ...rest, ...(tags === undefined ? {} : { tags: [...tags] }) };
        if (Object.keys(set).length === 0) return false;
        await tx
          .update(asset)
          .set({ ...set, updatedAt: sql`now()` })
          .where(eq(asset.id, id));
        return true;
      });
    },
  };
}
