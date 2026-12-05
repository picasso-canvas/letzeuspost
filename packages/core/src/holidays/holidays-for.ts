// The days on a brand's calendar for a period (§01 J4, §04 Calendar): the global list, the curated list for the brand's
// country, the public holidays the caller got for that country, and the brand's own dates, less the days the agency
// switched off in the kit's Holidays tab (§06). The switches live in the kit (`holidays.switches`), so they are saved
// with the kit like every other field. A day is on until the brand switches it off; the last switch for a day wins.
import type { BrandKit } from '../brand/kit.ts';
import { CURATED_LISTS, curatedDays, loadCuratedList } from './curated.ts';
import { checkPeriod, datesIn } from './dates.ts';
import type { Holiday, Period } from './holiday.ts';

export interface HolidaysForOptions {
  /** The brand country's public holidays for the period's years, from a `PublicHolidaySource`. */
  publicHolidays?: readonly Holiday[];
}

/** The days that are on for the brand in the period (both ends included), in date order. */
export function holidaysFor(
  brand: Pick<BrandKit, 'holidays'>,
  period: Period,
  options: HolidaysForOptions = {},
): Holiday[] {
  checkPeriod(period);
  const { country, switches = [], custom = [] } = brand.holidays;

  const lists = CURATED_LISTS.map(loadCuratedList).filter(
    (list) => list.country === null || list.country === country?.value,
  );
  const own = custom.flatMap(({ value, ref }, index) =>
    datesIn({ monthDay: value.monthDay }, period).map((date): Holiday => ({
      id: `custom:${String(index)}`,
      date,
      name: value.name,
      kind: 'custom',
      sources: ref === null ? [] : [ref],
    })),
  );
  const days = [
    ...lists.flatMap((list) => curatedDays(list, period)),
    ...(options.publicHolidays ?? []).filter(
      (day) => day.date >= period.from && day.date <= period.to,
    ),
    ...own,
  ];

  const isOn = new Map(switches.map(({ value }) => [value.holiday, value.on]));
  return days
    .filter((day) => isOn.get(day.id) !== false)
    .sort((a, b) => compare(a.date, b.date) || compare(a.id, b.id));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
