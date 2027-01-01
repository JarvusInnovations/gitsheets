// A record as the core sees it, from a value an application holds: the
// marshalling rules of a write (specs/behaviors/normalization.md "Null /
// undefined handling"), which rust/gitsheets-napi applies in Node.

import { PathTemplateError } from '../errors.js';

/** A record's fields after marshalling: no nulls, no functions, only own keys. */
export type Fields = { readonly [name: string]: unknown };

/** Whether `value` is a `Date`, of this realm or another. */
export function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
}

/** @throws PathTemplateError when `record` holds a value no record can. */
export function toFields(record: unknown): Fields {
  try {
    return marshal(record, []) as Fields;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw unrenderable('it nests too deeply, or holds itself');
  }
}

function unrenderable(why: string): PathTemplateError {
  return new PathTemplateError('path_render_failed', `cannot title the record: ${why}`);
}

function marshal(value: unknown, at: readonly (string | number)[]): unknown {
  const reject = (what: string): PathTemplateError =>
    unrenderable(`${at.join('.') || 'it'} holds a value no record can (${what})`);
  switch (typeof value) {
    case 'string':
      // Half a surrogate pair has no UTF-8 form.
      return value.replace(/\p{Surrogate}/gu, '\ufffd');
    case 'boolean':
    case 'number':
      return value;
    case 'bigint':
      if (BigInt.asIntN(64, value) !== value) throw reject('an integer beyond 64 bits');
      return value;
    case 'object': {
      if (value === null) throw reject('null');
      if (isDate(value)) {
        const year = value.getUTCFullYear();
        if (!(year >= 0 && year <= 9999)) throw reject('an invalid date, or one outside the years 0 to 9999');
        return new Date(value.getTime());
      }
      if (Array.isArray(value)) return Array.from(value, (item, i) => marshal(item, [...at, i]));
      const entries: [string, unknown][] = [];
      for (const name in value) {
        const field = (value as Fields)[name];
        if (field !== null && field !== undefined) entries.push([name, marshal(field, [...at, name])]);
      }
      return Object.fromEntries(entries);
    }
    default:
      throw reject(typeof value);
  }
}

/** `value` as an expression sees it: the engine has one kind of number. */
export function toEngine(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(toEngine);
  if (typeof value !== 'object' || value === null || isDate(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, toEngine(field)]));
}
