// Calendar-day arithmetic for the holiday rules. Days are `YYYY-MM-DD` strings, worked out in UTC so no local
// timezone or daylight-saving change can move one; as strings they sort and compare in date order.
import type { Period } from './holiday.ts';

/** In `Date.getUTCDay()` order: Sunday is 0. */
export const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** When a day comes each year: a fixed `MM-DD`, or the nth weekday of a month, plus some days after it. */
export type DayRule =
  | { monthDay: string }
  | { month: number; weekday: Weekday; nth: number; daysAfter?: number | undefined };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The day for a year, month and day of the month; a day past the month's end runs on into the next month. */
function day(year: number, month: number, date: number): string {
  return new Date(Date.UTC(year, month - 1, date)).toISOString().slice(0, 10);
}

/** Whether a string is a day that exists, as `YYYY-MM-DD` (not `2026-02-30`, not `2026-2-1`). */
export function isDay(value: string): boolean {
  const match = DAY.exec(value);
  if (match === null) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year >= 1000 && day(year, month, date) === value;
}

/** Whether `MM-DD` is a day some year has (29 February included). */
export function isMonthDay(value: string): boolean {
  return /^\d{2}-\d{2}$/.test(value) && isDay(`2024-${value}`); // 2024 is a leap year
}

/** Checks a period's ends are days, the first not after the last. */
export function checkPeriod(period: Period): void {
  for (const end of [period.from, period.to]) {
    if (!isDay(end)) throw new RangeError(`A period's ends are days as YYYY-MM-DD, not "${end}"`);
  }
  if (period.from > period.to) {
    throw new RangeError(`A period can't end (${period.to}) before it starts (${period.from})`);
  }
}

function dayInYear(rule: DayRule, year: number): string {
  if ('monthDay' in rule) {
    const fixed = `${String(year)}-${rule.monthDay}`;
    // An anniversary on 29 February falls on the 28th in a year without one.
    return isDay(fixed) ? fixed : `${String(year)}-02-28`;
  }
  const firstWeekday = new Date(Date.UTC(year, rule.month - 1, 1)).getUTCDay();
  const first = 1 + ((WEEKDAYS.indexOf(rule.weekday) - firstWeekday + 7) % 7);
  return day(year, rule.month, first + (rule.nth - 1) * 7 + (rule.daysAfter ?? 0));
}

/** Every date a rule gives inside a period (checked first), in date order. */
export function datesIn(rule: DayRule, period: Period): string[] {
  checkPeriod(period);
  const fromYear = Number(period.from.slice(0, 4));
  const toYear = Number(period.to.slice(0, 4));
  const dates: string[] = [];
  // From the year before: days after a late-December weekday would land in the period's first year.
  for (let year = fromYear - 1; year <= toYear; year++) {
    const date = dayInYear(rule, year);
    if (date >= period.from && date <= period.to) dates.push(date);
  }
  return dates;
}
