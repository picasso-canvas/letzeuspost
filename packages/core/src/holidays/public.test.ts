import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nagerDateSource, NAGER_DATE_SOURCE } from './public.ts';

/** Nager.Date's answer for the US in 2026, kept on disk: the tests never reach the network. */
const recordedUs2026: unknown = JSON.parse(
  readFileSync(new URL('./recorded/nager-us-2026.json', import.meta.url), 'utf8'),
);

/** A transport that answers one address with the recorded data and remembers what it was asked. */
function recorded(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const getJson = (url: string): Promise<unknown> => {
    asked.push(url);
    return url in answers
      ? Promise.resolve(answers[url])
      : Promise.reject(new Error(`no recording for ${url}`));
  };
  return { asked, getJson };
}

const US_2026 = 'https://date.nager.at/api/v3/PublicHolidays/2026/US';

describe('nagerDateSource', () => {
  it('returns the nationwide public holidays of a country and year', async () => {
    const { getJson } = recorded({ [US_2026]: recordedUs2026 });
    const days = await nagerDateSource(getJson).publicHolidays('US', 2026);

    expect(days.map((day) => [day.date, day.id])).toEqual([
      ['2026-01-01', 'public:US:new-year-s-day'],
      ['2026-01-19', 'public:US:martin-luther-king-jr-day'],
      ['2026-02-16', 'public:US:washington-s-birthday'],
      ['2026-05-25', 'public:US:memorial-day'],
      ['2026-06-19', 'public:US:juneteenth-national-independence-day'],
      ['2026-07-03', 'public:US:independence-day'],
      ['2026-09-07', 'public:US:labour-day'],
      ['2026-11-11', 'public:US:veterans-day'],
      ['2026-11-26', 'public:US:thanksgiving-day'],
      ['2026-12-25', 'public:US:christmas-day'],
    ]);
  });

  it('leaves out a holiday kept only in some regions (Columbus Day)', async () => {
    const { getJson } = recorded({ [US_2026]: recordedUs2026 });
    const days = await nagerDateSource(getJson).publicHolidays('US', 2026);
    expect(days.find((day) => day.name === 'Columbus Day')).toBeUndefined();
  });

  it('marks each day public and credits the source', async () => {
    const { getJson } = recorded({ [US_2026]: recordedUs2026 });
    const [newYear] = await nagerDateSource(getJson).publicHolidays('US', 2026);
    expect(newYear).toEqual({
      id: 'public:US:new-year-s-day',
      date: '2026-01-01',
      name: "New Year's Day",
      kind: 'public',
      sources: [NAGER_DATE_SOURCE],
    });
  });

  it('keeps the same id for a holiday from one year to the next, so a switch holds', async () => {
    const next = (recordedUs2026 as { date: string }[]).map((row) => ({
      ...row,
      date: row.date.replace('2026', '2027'),
    }));
    const { getJson } = recorded({
      [US_2026]: recordedUs2026,
      'https://date.nager.at/api/v3/PublicHolidays/2027/US': next,
    });
    const source = nagerDateSource(getJson);
    const ids = async (year: number) =>
      (await source.publicHolidays('US', year)).map((day) => day.id);
    expect(await ids(2027)).toEqual(await ids(2026));
  });

  it('drops rows for another country, another year, or a type that is not a day off', async () => {
    const row = (over: object) => ({
      date: '2026-03-26',
      localName: 'স্বাধীনতা দিবস',
      name: 'Independence Day',
      countryCode: 'BD',
      global: true,
      counties: null,
      types: ['Public'],
      ...over,
    });
    const { getJson } = recorded({
      'https://date.nager.at/api/v3/PublicHolidays/2026/BD': [
        row({}),
        row({ countryCode: 'IN', name: 'Other country' }),
        row({ date: '2027-03-26', name: 'Other year' }),
        row({ types: ['Observance'], name: 'Not a day off' }),
        row({ types: ['Bank'], name: 'Bank Holiday', date: '2026-07-01' }),
      ],
    });
    const days = await nagerDateSource(getJson).publicHolidays('BD', 2026);
    expect(days.map((day) => day.name)).toEqual(['Independence Day', 'Bank Holiday']);
  });

  it('refuses a country or year it cannot ask for, before asking', async () => {
    const { asked, getJson } = recorded({});
    const source = nagerDateSource(getJson);
    await expect(source.publicHolidays('bd', 2026)).rejects.toThrow(RangeError);
    await expect(source.publicHolidays('BGD', 2026)).rejects.toThrow(RangeError);
    await expect(source.publicHolidays('../BD', 2026)).rejects.toThrow(RangeError);
    await expect(source.publicHolidays('BD', 2026.5)).rejects.toThrow(RangeError);
    await expect(source.publicHolidays('BD', 1899)).rejects.toThrow(RangeError);
    expect(asked).toEqual([]);
  });

  it('fails loudly on an answer of the wrong shape', async () => {
    const { getJson } = recorded({
      [US_2026]: [{ date: 'soon', name: 'Broken', countryCode: 'US', global: true, types: [] }],
    });
    await expect(nagerDateSource(getJson).publicHolidays('US', 2026)).rejects.toThrow(
      /Nager\.Date/,
    );
  });
});
