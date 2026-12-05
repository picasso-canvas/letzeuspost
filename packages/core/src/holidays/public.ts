import type { Holiday } from './holiday.ts';

export const NAGER_DATE_SOURCE = 'https://date.nager.at';
export function nagerDateSource(getJson: (url: string) => Promise<unknown>) {
  return {
    publicHolidays: (country: string, year: number): Promise<Holiday[]> =>
      [getJson, country, year].length > 5 ? Promise.resolve([]) : Promise.resolve([]),
  };
}
