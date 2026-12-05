// The hand-curated observance lists (§01 J4: Bangladesh, India, the US, the UK and global days; §01 Decisions: the
// partners' countries first, worldwide lists later). Each list is a data file in `data/holidays/` with its sources and a
// licence note; this loader checks it and turns its rules into dates.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { datesIn, isMonthDay, WEEKDAYS } from './dates.ts';
import type { Holiday, Period } from './holiday.ts';

/** One file per list in `data/holidays/`, named `<list>.json`; `gb` is the UK (its ISO 3166-1 code). */
export const CURATED_LISTS = ['bd', 'in', 'us', 'gb', 'global'] as const;
export type CuratedListName = (typeof CURATED_LISTS)[number];

const name = z.string().trim().min(1).max(200);

const rule = z.union([
  z.strictObject({ monthDay: z.string().refine(isMonthDay, 'a day of the year as MM-DD') }),
  z.strictObject({
    month: z.int().min(1).max(12),
    weekday: z.enum(WEEKDAYS),
    /** Every month has at least four of each weekday. */
    nth: z.int().min(1).max(4),
    /** Black Friday is the day after the fourth Thursday of November. */
    daysAfter: z.int().min(1).max(6).optional(),
  }),
]);

const day = z.strictObject({
  /** Lower-case words joined by hyphens: the brand's switch names it as `<list>:<id>`. */
  id: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lower-case words joined by hyphens'),
  name,
  nameBn: name.optional(),
  on: rule,
});

export const CuratedListSchema = z
  .strictObject({
    list: z.enum(CURATED_LISTS),
    /** The ISO 3166-1 code of the country the list is for; none for the global list. */
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable(),
    title: name,
    /** Where the days were taken from (principle 3: every fact has a source). */
    sources: z.array(z.url({ protocol: /^https$/ })).min(1),
    /** What was taken from the sources and on what terms. */
    licence: z.string().trim().min(1).max(2000),
    days: z.array(day).min(1).max(200),
  })
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    for (const { id } of list.days) {
      if (seen.has(id)) ctx.addIssue({ code: 'custom', message: `two days have the id ${id}` });
      seen.add(id);
    }
  });

export type CuratedList = z.infer<typeof CuratedListSchema>;

/** Checks a list file's contents; throws on anything that isn't a well-formed list. */
export function parseCuratedList(json: unknown): CuratedList {
  return CuratedListSchema.parse(json);
}

const loaded = new Map<CuratedListName, CuratedList>();

/** Reads and checks one list from `data/holidays/` (once: the files ship with the code and never change at runtime). */
export function loadCuratedList(list: CuratedListName): CuratedList {
  const cached = loaded.get(list);
  if (cached !== undefined) return cached;
  if (!CURATED_LISTS.includes(list)) throw new RangeError(`No curated holiday list "${list}"`);
  const file = new URL(`../../../../data/holidays/${list}.json`, import.meta.url);
  const parsed = parseCuratedList(JSON.parse(readFileSync(file, 'utf8')));
  if (parsed.list !== list)
    throw new Error(`data/holidays/${list}.json says it is "${parsed.list}"`);
  loaded.set(list, parsed);
  return parsed;
}

/** The list's days inside a period, each as often as its rule gives it. */
export function curatedDays(list: CuratedList, period: Period): Holiday[] {
  return list.days.flatMap((entry) =>
    datesIn(entry.on, period).map((date): Holiday => ({
      id: `${list.list}:${entry.id}`,
      date,
      name: entry.name,
      ...(entry.nameBn === undefined ? {} : { nameBn: entry.nameBn }),
      kind: 'observance',
      sources: list.sources,
    })),
  );
}
