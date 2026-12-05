import { describe, expect, it } from 'vitest';
import { CURATED_LISTS, curatedDays, loadCuratedList, parseCuratedList } from './curated.ts';

/** A list file as the loader reads it, small enough to break one field at a time. */
function file() {
  const days: { id: string; name: string; nameBn?: string; on: object }[] = [
    { id: 'victory-day', name: 'Victory Day', nameBn: 'বিজয় দিবস', on: { monthDay: '12-16' } },
    { id: 'mothers-day', name: "Mother's Day", on: { month: 5, weekday: 'sunday', nth: 2 } },
  ];
  return {
    list: 'bd',
    country: 'BD',
    title: 'Bangladesh observances',
    sources: ['https://cabinet.gov.bd'],
    licence: 'Names and dates only: facts.',
    days,
  };
}

const dates = (list: ReturnType<typeof loadCuratedList>, from: string, to: string, id: string) =>
  curatedDays(list, { from, to })
    .filter((day) => day.id === `${list.list}:${id}`)
    .map((day) => day.date);

describe('the curated lists', () => {
  it('has a list for Bangladesh, India, the US, the UK and global days', () => {
    expect(CURATED_LISTS).toEqual(['bd', 'in', 'us', 'gb', 'global']);
  });

  it.each(CURATED_LISTS)('loads %s with its sources, a licence note and its days', (name) => {
    const list = loadCuratedList(name);
    expect(list.list).toBe(name);
    expect(list.sources.length).toBeGreaterThan(0);
    for (const source of list.sources) expect(source).toMatch(/^https:\/\//);
    expect(list.licence.length).toBeGreaterThan(20);
    expect(list.days.length).toBeGreaterThan(10);
  });

  it('ties each country list to its country, and the global list to none', () => {
    expect(loadCuratedList('bd').country).toBe('BD');
    expect(loadCuratedList('in').country).toBe('IN');
    expect(loadCuratedList('us').country).toBe('US');
    expect(loadCuratedList('gb').country).toBe('GB');
    expect(loadCuratedList('global').country).toBeNull();
  });

  it('writes the Bangladesh days in Bangla too', () => {
    for (const day of loadCuratedList('bd').days) expect(day.nameBn).toMatch(/[ঀ-৿]/);
  });
});

describe('parseCuratedList', () => {
  it('takes a well-formed list', () => {
    expect(parseCuratedList(file()).days).toHaveLength(2);
  });

  it('refuses a list without a licence note or a source', () => {
    expect(() => parseCuratedList({ ...file(), licence: '' })).toThrow();
    expect(() => parseCuratedList({ ...file(), sources: [] })).toThrow();
  });

  it('refuses a source that is not an https address', () => {
    expect(() => parseCuratedList({ ...file(), sources: ['http://cabinet.gov.bd'] })).toThrow();
    expect(() => parseCuratedList({ ...file(), sources: ['cabinet.gov.bd'] })).toThrow();
  });

  it('refuses two days with the same id', () => {
    const list = file();
    list.days.push({ id: 'victory-day', name: 'Again', on: { monthDay: '12-17' } });
    expect(() => parseCuratedList(list)).toThrow(/victory-day/);
  });

  it('refuses a day that does not exist and an nth weekday past the fourth', () => {
    const bad = (on: unknown) =>
      parseCuratedList({ ...file(), days: [{ id: 'x', name: 'X', on }] });
    expect(() => bad({ monthDay: '02-30' })).toThrow();
    expect(() => bad({ monthDay: '13-01' })).toThrow();
    expect(() => bad({ month: 5, weekday: 'sunday', nth: 5 })).toThrow();
    expect(() => bad({ month: 5, weekday: 'funday', nth: 1 })).toThrow();
  });

  it('refuses an id the switch could not name safely', () => {
    const list = file();
    list.days[0] = { id: 'Victory Day!', name: 'Victory Day', on: { monthDay: '12-16' } };
    expect(() => parseCuratedList(list)).toThrow();
  });
});

describe('curatedDays', () => {
  const bd = loadCuratedList('bd');

  it('puts a fixed day on its date every year of the period', () => {
    expect(dates(bd, '2026-01-01', '2028-12-31', 'victory-day')).toEqual([
      '2026-12-16',
      '2027-12-16',
      '2028-12-16',
    ]);
  });

  it('works out an nth weekday for each year (Mother’s Day, the second Sunday of May)', () => {
    expect(dates(bd, '2026-01-01', '2027-12-31', 'mothers-day')).toEqual([
      '2026-05-10',
      '2027-05-09',
    ]);
  });

  it('counts days after an nth weekday (Black Friday, Grandparents Day)', () => {
    const us = loadCuratedList('us');
    expect(dates(us, '2026-01-01', '2026-12-31', 'black-friday')).toEqual(['2026-11-27']);
    expect(dates(us, '2026-01-01', '2026-12-31', 'cyber-monday')).toEqual(['2026-11-30']);
    expect(dates(us, '2026-01-01', '2026-12-31', 'grandparents-day')).toEqual(['2026-09-13']);
  });

  it('keeps the period’s edges and nothing outside them', () => {
    expect(dates(bd, '2026-12-16', '2026-12-16', 'victory-day')).toEqual(['2026-12-16']);
    expect(dates(bd, '2026-12-17', '2027-12-15', 'victory-day')).toEqual([]);
  });

  it('names each day by its list, with the list’s sources', () => {
    const [victory] = curatedDays(bd, { from: '2026-12-16', to: '2026-12-16' });
    expect(victory).toEqual({
      id: 'bd:victory-day',
      date: '2026-12-16',
      name: 'Victory Day',
      nameBn: 'বিজয় দিবস',
      kind: 'observance',
      sources: bd.sources,
    });
  });
});
