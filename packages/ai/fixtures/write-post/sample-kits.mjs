// The sample brands' kits as the write-post recordings use them (§17 Test data). A Bangla post needs the brand's
// Bangla name (#426, Zeus decided 2026-12-07), and the seed gives one only to Golpo Café, so these tests give
// Ironline Studio and Brightwell Dental one too. They do it here, in the fixtures alone: the seed's kits stay as they
// are.
import { sampleBrands } from '../../../db/src/seed/sample-brands.ts';

/** The Bangla name each sample brand the seed gives none gets in these tests. */
const NAMES_BN = {
  'Ironline Studio': 'আয়রনলাইন স্টুডিও',
  'Brightwell Dental': 'ব্রাইটওয়েল ডেন্টাল',
};

/** A fresh copy of the seed's kit for `brand`, without the Bangla name these tests add. */
export function seedKit(brand) {
  const sample = sampleBrands().find(({ nameEn }) => nameEn === brand);
  if (sample === undefined) throw new Error(`no sample brand ${String(brand)}`);
  return sample.kit;
}

/** A fresh copy of `brand`'s kit, with a Bangla name: the seed's, or the one these tests give it. */
export function sampleKit(brand) {
  const kit = seedKit(brand);
  const nameBn = NAMES_BN[brand];
  if (nameBn !== undefined) kit.identity.nameBn = { ...kit.identity.name, value: nameBn };
  return kit;
}
