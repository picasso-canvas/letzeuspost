import { describe, expect, it } from 'vitest';
import type { BrandKit } from '../brand/kit.ts';
import { BrandKitSchema } from '../brand/kit.ts';
import { emptyKit, item } from '../brand/test-fixtures.ts';
import type { Holiday } from './holiday.ts';
import { holidaysFor } from './holidays-for.ts';

/** A Bangladeshi brand's kit, with its Holidays tab as given. */
function bdBrand(holidays: Partial<BrandKit['holidays']> = {}): BrandKit {
  return { ...emptyKit(), holidays: { country: item('BD'), ...holidays } };
}

const off = (holiday: string) => item({ holiday, on: false });
const on = (holiday: string) => item({ holiday, on: true });

const listed = (days: readonly Holiday[]) => days.map((day) => `${day.date} ${day.id}`);

describe('holidaysFor, for a Bangladeshi brand', () => {
  it('returns the Bangladesh and global days across a month boundary, in date order', () => {
    expect(listed(holidaysFor(bdBrand(), { from: '2026-02-10', to: '2026-03-10' }))).toEqual([
      '2026-02-11 global:women-and-girls-in-science',
      '2026-02-14 bd:pohela-falgun',
      '2026-02-14 bd:valentines-day',
      '2026-02-20 global:world-day-of-social-justice',
      '2026-02-21 bd:shaheed-dibosh',
      '2026-02-21 global:international-mother-language-day',
      '2026-03-08 global:international-womens-day',
    ]);
  });

  it('returns the days across a year boundary', () => {
    expect(listed(holidaysFor(bdBrand(), { from: '2026-12-10', to: '2027-01-31' }))).toEqual([
      '2026-12-10 global:human-rights-day',
      '2026-12-14 bd:martyred-intellectuals-day',
      '2026-12-16 bd:victory-day',
      '2026-12-25 bd:christmas',
      '2027-01-01 bd:english-new-year',
      '2027-01-24 global:international-day-of-education',
    ]);
  });

  it('leaves out a day the brand switched off, and keeps the others', () => {
    const brand = bdBrand({ switches: [off('bd:victory-day'), off('global:human-rights-day')] });
    expect(listed(holidaysFor(brand, { from: '2026-12-10', to: '2026-12-20' }))).toEqual([
      '2026-12-14 bd:martyred-intellectuals-day',
    ]);
  });

  it('keeps a day switched off in every year of the period', () => {
    const brand = bdBrand({ switches: [off('bd:victory-day')] });
    const days = holidaysFor(brand, { from: '2026-01-01', to: '2028-12-31' });
    expect(days.filter((day) => day.id === 'bd:victory-day')).toEqual([]);
  });

  it('shows every day until the brand switches it off, and a later switch wins', () => {
    const period = { from: '2026-12-16', to: '2026-12-16' };
    expect(listed(holidaysFor(bdBrand({ switches: [on('bd:victory-day')] }), period))).toEqual([
      '2026-12-16 bd:victory-day',
    ]);
    const flipped = bdBrand({ switches: [on('bd:victory-day'), off('bd:victory-day')] });
    expect(holidaysFor(flipped, period)).toEqual([]);
    const back = bdBrand({ switches: [off('bd:victory-day'), on('bd:victory-day')] });
    expect(listed(holidaysFor(back, period))).toEqual(['2026-12-16 bd:victory-day']);
  });

  it('gives each day its Bangla name and its sources', () => {
    const [victory] = holidaysFor(bdBrand(), { from: '2026-12-16', to: '2026-12-16' });
    expect(victory?.nameBn).toBe('বিজয় দিবস');
    expect(victory?.sources.length).toBeGreaterThan(0);
  });

  it('takes switches the brand kit saves (they pass BrandKitSchema)', () => {
    const brand = BrandKitSchema.parse(bdBrand({ switches: [off('bd:victory-day')] }));
    expect(holidaysFor(brand, { from: '2026-12-16', to: '2026-12-16' })).toEqual([]);
  });
});

describe('holidaysFor, other brands', () => {
  it('gives a brand with no country only the global days', () => {
    const days = holidaysFor(emptyKit(), { from: '2026-12-10', to: '2026-12-31' });
    expect(listed(days)).toEqual(['2026-12-10 global:human-rights-day']);
  });

  it('gives a country with no curated list the global days', () => {
    const brand: BrandKit = { ...emptyKit(), holidays: { country: item('NP') } };
    expect(listed(holidaysFor(brand, { from: '2026-12-10', to: '2026-12-16' }))).toEqual([
      '2026-12-10 global:human-rights-day',
    ]);
  });

  it('uses the UK list for GB', () => {
    const brand: BrandKit = { ...emptyKit(), holidays: { country: item('GB') } };
    expect(listed(holidaysFor(brand, { from: '2026-11-30', to: '2026-12-02' }))).toEqual([
      '2026-11-30 gb:st-andrews-day',
      '2026-12-01 global:world-aids-day',
    ]);
  });
});

describe('holidaysFor, public and custom days', () => {
  const victoryPublic: Holiday = {
    id: 'public:BD:victory-day',
    date: '2026-12-16',
    name: 'Victory Day',
    kind: 'public',
    sources: ['https://date.nager.at'],
  };
  const newYearPublic: Holiday = { ...victoryPublic, id: 'public:BD:x', date: '2027-01-01' };

  it('adds the public holidays it is given that fall in the period', () => {
    const days = holidaysFor(
      bdBrand(),
      { from: '2026-12-16', to: '2026-12-16' },
      { publicHolidays: [victoryPublic, newYearPublic] },
    );
    expect(listed(days)).toEqual(['2026-12-16 bd:victory-day', '2026-12-16 public:BD:victory-day']);
  });

  it('leaves out a public holiday the brand switched off', () => {
    const brand = bdBrand({ switches: [off('public:BD:victory-day')] });
    const days = holidaysFor(
      brand,
      { from: '2026-12-16', to: '2026-12-16' },
      { publicHolidays: [victoryPublic] },
    );
    expect(listed(days)).toEqual(['2026-12-16 bd:victory-day']);
  });

  it('adds the brand’s own dates every year, named as the agency wrote them', () => {
    const brand = bdBrand({
      custom: [item({ name: 'গল্প ক্যাফের জন্মদিন', monthDay: '12-20' })],
    });
    const days = holidaysFor(brand, { from: '2026-12-17', to: '2027-12-24' });
    const custom = days.filter((day) => day.kind === 'custom');
    expect(custom.map((day) => [day.date, day.name])).toEqual([
      ['2026-12-20', 'গল্প ক্যাফের জন্মদিন'],
      ['2027-12-20', 'গল্প ক্যাফের জন্মদিন'],
    ]);
  });

  it('puts a 29 February anniversary on the 28th in a year without one', () => {
    const brand = bdBrand({ custom: [item({ name: 'Leap launch', monthDay: '02-29' })] });
    const days = holidaysFor(brand, { from: '2027-01-01', to: '2028-12-31' });
    expect(days.filter((day) => day.kind === 'custom').map((day) => day.date)).toEqual([
      '2027-02-28',
      '2028-02-29',
    ]);
  });
});

describe('holidaysFor, the period', () => {
  it('refuses a period that ends before it starts', () => {
    expect(() => holidaysFor(bdBrand(), { from: '2026-12-31', to: '2026-12-01' })).toThrow(
      RangeError,
    );
  });

  it('refuses a date that does not exist or is not YYYY-MM-DD', () => {
    expect(() => holidaysFor(bdBrand(), { from: '2026-02-30', to: '2026-03-01' })).toThrow(
      RangeError,
    );
    expect(() => holidaysFor(bdBrand(), { from: '2026-2-1', to: '2026-03-01' })).toThrow(
      RangeError,
    );
    expect(() =>
      holidaysFor(bdBrand(), { from: '2026-02-01T00:00:00Z', to: '2026-03-01' }),
    ).toThrow(RangeError);
  });
});
