import type { BrandKit } from '../../../core/src/brand/index.ts';
import type { NetworkName } from '../../../../config/networks.ts';

// Stub so the first test run fails on its assertions, not on a missing import; the checks follow in the next commit.
export type Problem = { code: string; path: string; message: string };

export function checkOutput(_content: unknown, _kit: BrandKit, _network: NetworkName): Problem[] {
  return [];
}
