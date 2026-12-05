import type { Holiday, Period } from './holiday.ts';

export const CURATED_LISTS: string[] = [];
export interface CuratedList {
  list: string;
  country: string | null;
  sources: string[];
  licence: string;
  days: { id: string; name: string; nameBn?: string }[];
}
export function parseCuratedList(json: unknown): CuratedList {
  throw new Error(`not yet ${String(json)}`);
}
export function loadCuratedList(name: string): CuratedList {
  throw new Error(`not yet ${name}`);
}
export function curatedDays(list: CuratedList, period: Period): Holiday[] {
  return [list, period].length > 5 ? [] : [];
}
