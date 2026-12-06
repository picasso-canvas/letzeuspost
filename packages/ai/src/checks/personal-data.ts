// Personal data (§22 control 3): an email or a phone number in a post must be one the kit has (its contacts).
// Bangla digits (০–৯) are read as 0–9, so ০১৭১২৩৪৫৬৭৮ and a number that mixes both are the same number.

const BANGLA_ZERO = 0x09e6;

const asciiDigits = (text: string): string =>
  text.replace(/[০-৯]/gu, (digit) =>
    String.fromCharCode(48 + (digit.codePointAt(0) ?? BANGLA_ZERO) - BANGLA_ZERO),
  );

// An email starts only where no email character comes before it, so each stretch is read once.
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

// A run of digits with the usual separators between them: space, hyphen, brackets, a leading +. `matchAll` takes each
// run once, so it is linear in the text.
const NUMBER_RUN = /\+?\(?\d[\d ()-]*/gu;

const MIN_PHONE_DIGITS = 7;
const YEAR = /^(?:19|20)\d\d$/u;
const DATE = /^\d{1,4}-\d{1,2}-\d{1,4}$/u;

/** The emails in `text`, lowercase. */
export const findEmails = (text: string): string[] =>
  Array.from(text.matchAll(EMAIL), ([email]) => email.toLowerCase());

/**
 * The phone numbers in `text`, as their digits: runs of 7 or more digits. Not taken for phone numbers: a date
 * (2026-12-14), years (2024-2026, 2019 2020), and a list of small numbers (38 40 42 44), each of which has no group
 * of 3 digits or more.
 */
export function findPhones(text: string): string[] {
  const phones: string[] = [];
  for (const [run] of asciiDigits(text).matchAll(NUMBER_RUN)) {
    const groups = run.split(/[^\d]+/u).filter((group) => group !== '');
    const digits = groups.join('');
    if (
      digits.length < MIN_PHONE_DIGITS ||
      DATE.test(run.trim()) ||
      groups.every((group) => YEAR.test(group)) ||
      groups.every((group) => group.length <= 2)
    ) {
      continue;
    }
    phones.push(digits);
  }
  return phones;
}

/** True when two numbers are the same, one perhaps with a country code (01712345678 and 8801712345678). */
export const samePhone = (a: string, b: string): boolean =>
  a.length >= MIN_PHONE_DIGITS && b.length >= MIN_PHONE_DIGITS && (a.endsWith(b) || b.endsWith(a));
