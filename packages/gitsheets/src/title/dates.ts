// Date buckets: the UTC calendar date a field falls on, and its segments.
// specs/behaviors/path-templates.md "Date-bucket references", as
// rust/gitsheets-core/src/path_template.rs reads dates (through chrono).

import { isDate } from './record.js';
import { SPACE } from './text.js';

export type BucketUnit = 'year' | 'month' | 'day' | 'isoYear' | 'isoWeek';

/** The closed set of formats. */
export const BUCKET_FORMATS: ReadonlyMap<string, readonly BucketUnit[]> = new Map([
  ['YYYY', ['year']],
  ['YYYY/MM', ['year', 'month']],
  ['YYYY/MM/DD', ['year', 'month', 'day']],
  ['YYYY/WW', ['isoYear', 'isoWeek']],
]);

const DAY_MS = 86_400_000;

const RFC_3339 = /^(\d{4})-(\d\d)-(\d\d)[Tt ](\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:[Zz]|([+\-\u2212])(\d\d):([0-5]\d))$/;
// Without an offset the reader is lenient: blanks around numbers, one-digit
// months, signed years of any length.
const S = `${SPACE}*`;
const DATE = `^${S}([+-]\\d+|\\d{1,4})${S}-${S}(\\d{1,2})${S}-${S}(\\d{1,2})${S}`;
const LOCAL = new RegExp(`${DATE}(?:T${S}(\\d{1,2})${S}:${S}(\\d{1,2})${S}:${S}(\\d{1,2})(?:\\.\\d+)?${S})?$`);

/**
 * Midnight UTC, in epoch milliseconds, of the date `value` falls on;
 * `undefined` when it is no date.
 */
export function bucketDay(value: unknown): number | undefined {
  if (isDate(value)) return startOfDay(value.getTime());
  if (typeof value !== 'string') return undefined;
  const full = RFC_3339.exec(value);
  if (full) {
    const [, y, mo, d, h, mi, s, sign, oh, om] = full;
    const time = timeOf(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s));
    if (time !== undefined && Number(oh ?? 0) < 24) {
      const offset = (Number(oh ?? 0) * 60 + Number(om ?? 0)) * 60_000;
      return startOfDay(sign === undefined || sign === '+' ? time - offset : time + offset);
    }
  }
  const local = LOCAL.exec(value);
  if (!local) return undefined;
  const [, y, mo, d, h, mi, s] = local;
  const time = timeOf(Number(y), Number(mo), Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
  return time === undefined ? undefined : startOfDay(time);
}

const startOfDay = (time: number): number => Math.floor(time / DAY_MS) * DAY_MS;

/** A date and time at UTC; `undefined` when there is no such one. */
function timeOf(y: number, mo: number, d: number, h: number, mi: number, s: number): number | undefined {
  // The years the core's date type holds. A 60th second is a leap second.
  if (y < -262_143 || y > 262_142 || h > 23 || mi > 59 || s > 60) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return undefined;
  return date.getTime() + ((h * 60 + mi) * 60 + Math.min(s, 59)) * 1000;
}

/** One segment of the bucket `day` (from {@link bucketDay}) falls in. */
export function bucketSegment(day: number, unit: BucketUnit): string {
  const date = new Date(day);
  switch (unit) {
    case 'year':
      return pad(date.getUTCFullYear(), 4);
    case 'month':
      return pad(date.getUTCMonth() + 1, 2);
    case 'day':
      return pad(date.getUTCDate(), 2);
    default: {
      // An ISO week belongs to the year its Thursday is in.
      const thursday = new Date(day + (3 - ((date.getUTCDay() + 6) % 7)) * DAY_MS);
      const year = thursday.getUTCFullYear();
      if (unit === 'isoYear') return pad(year, 4);
      const first = new Date(0).setUTCFullYear(year, 0, 1);
      return pad(Math.floor((thursday.getTime() - first) / DAY_MS / 7) + 1, 2);
    }
  }
}

/** Zero-padded to `width`, the sign included. */
const pad = (n: number, width: number): string =>
  n < 0 ? `-${String(-n).padStart(width - 1, '0')}` : String(n).padStart(width, '0');
