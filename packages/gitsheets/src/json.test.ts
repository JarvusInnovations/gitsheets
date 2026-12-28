// stringifyJson — specs/api/conventions.md "JSON output". The marker-collision
// and nesting cases are covered in gitsheets-api's json-writer.test.ts, whose
// `toJson` is this function.

import { describe, expect, it } from 'vitest';

import { stringifyJson } from './index.js';

describe('stringifyJson', () => {
  it('writes a bigint as an exact JSON number, compact or indented', () => {
    const value = { a: [2n ** 63n - 1n, { b: -(2n ** 63n) }], s: '1', d: new Date(0) };
    expect(stringifyJson(value)).toBe(
      '{"a":[9223372036854775807,{"b":-9223372036854775808}],"s":"1","d":"1970-01-01T00:00:00.000Z"}',
    );
    expect(stringifyJson({ a: 9_007_199_254_740_993n }, 2)).toBe('{\n  "a": 9007199254740993\n}');
  });

  it('is JSON.stringify when there is none', () => {
    const value = { a: 1.5, b: ['x', null], c: 'quote " \u0000' };
    expect(stringifyJson(value, 2)).toBe(JSON.stringify(value, null, 2));
  });
});
