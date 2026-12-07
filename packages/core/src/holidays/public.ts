// Public holidays for any country (§01 J4: "from a free data source"), behind one small interface so the source can
// change. The first source is Nager.Date (https://date.nager.at, MIT licence, no key). Core never fetches: the caller
// hands in the transport, and per §13 rule 4 that is the fetcher's safe-fetch. Tests answer from recorded files.
import { z } from 'zod';
import type { Holiday } from './holiday.ts';

export interface PublicHolidaySource {
  /** A country's nationwide public holidays in a year, in date order. `country` is an ISO 3166-1 code like `BD`. */
  publicHolidays(country: string, year: number): Promise<Holiday[]>;
}

/** Credited on every day Nager.Date gives. */
export const NAGER_DATE_SOURCE = 'https://date.nager.at';

/** The fields we use from Nager.Date's `PublicHolidays` answer; it sends more, which are ignored. */
const NagerAnswerSchema = z
  .array(
    z.object({
      date: z.iso.date(),
      name: z.string().trim().min(1).max(200),
      countryCode: z.string(),
      /** False for a holiday kept only in some regions (`counties`): a brand's kit has a country, not a region. */
      global: z.boolean(),
      types: z.array(z.string()),
    }),
  )
  .max(1000);

/** Nager.Date's types for a day off; `Observance`, `School`, `Optional` and `Authorities` are not. */
const DAY_OFF_TYPES = new Set(['Public', 'Bank']);

/** The id part from an English name, the same every year: "New Year's Day" is `new-year-s-day`. */
function slug(name: string, date: string): string {
  const words = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return words === '' ? `day-${date.slice(5)}` : words.slice(0, 64);
}

/**
 * Public holidays from Nager.Date. `getJson` fetches an address and returns its parsed JSON body (rejecting on a
 * network error or a status that isn't 200).
 */
export function nagerDateSource(getJson: (url: string) => Promise<unknown>): PublicHolidaySource {
  return {
    async publicHolidays(country, year) {
      if (!/^[A-Z]{2}$/.test(country)) {
        throw new RangeError(`A country is a two-letter ISO code like BD, not "${country}"`);
      }
      if (!Number.isInteger(year) || year < 1900 || year > 2200) {
        throw new RangeError(`No public holidays for the year ${String(year)}`);
      }
      const url = `https://date.nager.at/api/v3/PublicHolidays/${String(year)}/${country}`;
      const answer = NagerAnswerSchema.safeParse(await getJson(url));
      if (!answer.success) {
        throw new Error(
          `Nager.Date sent an answer of the wrong shape for ${country} ${String(year)}`,
        );
      }
      const seen = new Set<string>();
      const days: Holiday[] = [];
      for (const row of answer.data) {
        if (row.countryCode !== country || !row.global) continue;
        if (!row.date.startsWith(`${String(year)}-`)) continue;
        if (!row.types.some((type) => DAY_OFF_TYPES.has(type))) continue;
        const id = `public:${country}:${slug(row.name, row.date)}`;
        if (seen.has(`${id} ${row.date}`)) continue;
        seen.add(`${id} ${row.date}`);
        days.push({
          id,
          date: row.date,
          name: row.name,
          kind: 'public',
          sources: [NAGER_DATE_SOURCE],
        });
      }
      return days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    },
  };
}
