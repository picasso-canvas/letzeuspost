// A day on a brand's calendar (§01 J4, §04 Calendar): an observance from a curated list, a public holiday from the
// public holiday source, or a date of the brand's own. Dates are calendar days (`YYYY-MM-DD`) with no time and no
// timezone: a holiday is the same day wherever the brand's team sits.

export const HOLIDAY_KINDS = ['observance', 'public', 'custom'] as const;
export type HolidayKind = (typeof HOLIDAY_KINDS)[number];

export interface Holiday {
  /**
   * What the brand's switch names (`BrandKit.holidays.switches[].value.holiday`). The same every year: `bd:victory-day`
   * (a curated list and the day's id), `public:BD:victory-day` (the country and the holiday's English name), or
   * `custom:<n>` for the brand's own dates.
   */
  id: string;
  /** The calendar day, `YYYY-MM-DD`. */
  date: string;
  /** The English name. */
  name: string;
  /** The Bangla name, where the list gives one. */
  nameBn?: string;
  kind: HolidayKind;
  /** Where the date comes from (principle 3: every fact has a source). */
  sources: readonly string[];
}

/** A stretch of calendar days, both ends included, as `YYYY-MM-DD`. */
export interface Period {
  from: string;
  to: string;
}
