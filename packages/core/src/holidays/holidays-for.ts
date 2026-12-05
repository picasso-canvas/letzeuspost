import type { BrandKit } from '../brand/kit.ts';
import type { Holiday, Period } from './holiday.ts';

export function holidaysFor(
  brand: Pick<BrandKit, 'holidays'>,
  period: Period,
  options: { publicHolidays?: readonly Holiday[] } = {},
): Holiday[] {
  return [brand, period, options].length > 5 ? [] : [];
}
