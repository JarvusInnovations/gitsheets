// Unit tests: the filter grammar, sorting, policy tables, schema bundling and
// contract composition, problem mapping.

import { ConfigError, NotFoundError, ValidationError } from 'gitsheets';
import { describe, expect, it } from 'vitest';

import { ApiError, toJson, toProblem } from '../src/errors.js';
import { readPolicy } from '../src/policy.js';
import { compareValues, parseFilters, parseSort, sortEntries, type KnownFields } from '../src/query.js';
import { bundleSchema, composeSchema, schemaFields } from '../src/schema.js';
import { isRefName } from '../src/backend/local.js';

const known: KnownFields = {
  declared: new Map([
    ['name', 'string'],
    ['rank', 'integer'],
    ['score', 'number'],
    ['open', 'boolean'],
    ['at', null],
  ]),
  template: ['slug'],
};
const open: KnownFields = { declared: null, template: [] };

describe('parseFilters', () => {
  it('reads the CLI grammar, operators longest-first, the field before the first operator', () => {
    expect(parseFilters(['name=a=b', 'rank>=2', 'rank<9', 'score>1.5', 'slug=x'], known)).toEqual({
      name: 'a=b',
      rank: { $gte: 2, $lt: 9 },
      score: { $gt: 1.5 },
      slug: 'x',
    });
    expect(parseFilters(['name<=m', 'open=false', 'at>=2026-01-01'], known)).toEqual({
      name: { $lte: 'm' },
      open: false,
      at: { $gte: '2026-01-01' },
    });
    expect(parseFilters(['name='], known)).toEqual({ name: '' });
    expect(parseFilters(['url=https://x.example/?a=b>c'], open)).toEqual({ url: 'https://x.example/?a=b>c' });
  });

  it('refuses unknown fields with filter_unknown, before reading the value', () => {
    expect(() => parseFilters(['nope=1'], known)).toThrow(expect.objectContaining({ code: 'filter_unknown' }));
    expect(() => parseFilters(['nope=1'], open)).not.toThrow();
  });

  it('refuses clauses that do not parse, mistyped values, and contradictory clauses', () => {
    for (const clause of [['rank'], ['=1'], ['>=1'], ['rank=1.5'], ['score=abc'], ['open=1'], ['rank=1', 'rank=2'], ['rank=1', 'rank>0'], ['rank>0', 'rank>=1']]) {
      expect(() => parseFilters(clause, known), clause.join(' ')).toThrow(expect.objectContaining({ code: 'request_invalid' }));
    }
  });
});

describe('sorting', () => {
  it('orders by kind, then within the kind', () => {
    const values = ['b', 2, true, new Date('2026-01-01'), 'a', 10, false, { x: 1 }, new Date('2025-01-01')];
    expect([...values].sort(compareValues)).toEqual([false, true, 2, 10, 'a', 'b', new Date('2025-01-01'), new Date('2026-01-01'), { x: 1 }]);
  });

  it('puts missing values last in both directions and breaks ties by path', () => {
    const entries = [
      { path: 'c', record: { n: 1 } },
      { path: 'a', record: {} },
      { path: 'b', record: { n: 1 } },
      { path: 'd', record: { n: 2 } },
    ];
    expect(sortEntries([...entries], parseSort('n', open)).map((e) => e.path)).toEqual(['b', 'c', 'd', 'a']);
    expect(sortEntries([...entries], parseSort('-n', open)).map((e) => e.path)).toEqual(['d', 'b', 'c', 'a']);
    expect(sortEntries([...entries], null).map((e) => e.path)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('refuses an empty sort and an unknown sort field', () => {
    expect(() => parseSort('-', known)).toThrow(expect.objectContaining({ code: 'request_invalid' }));
    expect(() => parseSort('nope', known)).toThrow(expect.objectContaining({ code: 'filter_unknown' }));
  });
});

describe('readPolicy', () => {
  it('reads [gitsheet.submissions] with the allow default, and takes the attachment policy as the library parsed it', () => {
    expect(
      readPolicy(
        '.gitsheets/x.toml',
        // The raw table is not read for attachments: the library's parse is.
        { submissions: { mode: 'direct' }, attachments: 'ignored here' },
        { maxSize: 10, types: ['image/webp'], maxCount: 1, metadata: 'keep' },
      ),
    ).toEqual({
      submissions: { mode: 'direct', allow: ['create', 'update'] },
      attachments: { maxSize: 10, types: ['image/webp'], maxCount: 1, metadata: 'keep' },
    });
    expect(readPolicy('.gitsheets/x.toml', {}, undefined)).toEqual({ submissions: null, attachments: null });
  });

  it('ignores a leftover [gitsheet.geometry] table, well-formed or not', () => {
    for (const geometry of [{ point: { latitude: 'y', longitude: 'x' } }, { point: { latitude: 'y' } }, 'nonsense']) {
      expect(readPolicy('.gitsheets/x.toml', { geometry }, undefined)).toEqual({ submissions: null, attachments: null });
    }
  });

  it('refuses a malformed [gitsheet.submissions] with config_invalid naming the key', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ submissions: { mode: 'open' } }, /submissions\.mode/],
      [{ submissions: { mode: 'direct', allow: ['create', 'publish'] } }, /submissions\.allow/],
      [{ submissions: { mode: 'direct', extra: 1 } }, /submissions\.extra/],
      [{ submissions: 'direct' }, /gitsheet\.submissions/],
    ];
    for (const [table, key] of cases) {
      let err: unknown;
      try {
        readPolicy('.gitsheets/x.toml', table, undefined);
      } catch (e) {
        err = e;
      }
      expect(err, JSON.stringify(table)).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('config_invalid');
      expect((err as Error).message).toMatch(key);
    }
  });
});

describe('schemas', () => {
  it('bundles schema files into one document', async () => {
    const files: Record<string, string> = {
      '.gitsheets/schemas/item.json': JSON.stringify({ type: 'object', properties: { size: { $ref: 'defs.json#/definitions/n' } } }),
      '.gitsheets/schemas/defs.json': JSON.stringify({ definitions: { n: { type: 'integer' } } }),
    };
    const bundled = (await bundleSchema({ $ref: './schemas/item.json' }, '.gitsheets/x.toml', async (p) => files[p] ?? null)) as any;
    expect(bundled.$ref).toBe('#/definitions/gitsheets:.gitsheets~1schemas~1item.json');
    expect(Object.keys(bundled.definitions).sort()).toEqual(['gitsheets:.gitsheets/schemas/defs.json', 'gitsheets:.gitsheets/schemas/item.json']);
    expect(schemaFields(bundled)).toEqual(new Map([['size', 'integer']]));
  });

  it('composes declared contracts with the sheet schema, and reads fields through allOf', () => {
    const contract = {
      $id: 'https://example.org/things/v1',
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      definitions: { pt: { type: 'number' } },
      properties: { lat: { $ref: '#/definitions/pt' }, kind: { type: 'string' }, tags: { type: 'array' } },
    };
    const own = { type: 'object', properties: { kind: {}, extra: { type: 'boolean' } } };
    const composed = composeSchema(own, [{ name: 'example.org/things/v1', doc: contract }]) as any;
    expect(composed.allOf).toEqual([{ $ref: '#/definitions/gitsheets:contract:example.org~1things~1v1' }]);
    const embedded = composed.definitions['gitsheets:contract:example.org/things/v1'];
    expect(embedded.$id).toBeUndefined();
    expect(embedded.properties.lat.$ref).toBe('#/definitions/gitsheets:contract:example.org~1things~1v1/definitions/pt');
    expect(schemaFields(composed)).toEqual(
      new Map<string, string | null>([
        ['kind', 'string'],
        ['extra', 'boolean'],
        ['lat', 'number'],
        ['tags', null],
      ]),
    );
    // A contract's record checks are no JSON Schema keyword: the published schema leaves them out.
    const checked = { ...contract, checks: [{ name: 'c', expr: 'true' }] };
    expect(composeSchema(own, [{ name: 'example.org/things/v1', doc: checked }])).toEqual(composed);
    const onlyContract = composeSchema(null, [{ name: 'example.org/things/v1', doc: contract }]) as any;
    expect([...schemaFields(onlyContract)!.keys()].sort()).toEqual(['kind', 'lat', 'tags']);
    expect(composeSchema(null, [])).toBeNull();
    expect(composeSchema(own, [])).toBe(own);
    const viaRef = composeSchema({ $ref: '#/definitions/x', definitions: { x: { properties: { y: { type: 'string' } } } } }, [
      { name: 'c', doc: { properties: { z: { type: 'integer' } } } },
    ]);
    expect(schemaFields(viaRef)).toEqual(new Map([['z', 'integer'], ['y', 'string']]));
  });
});

describe('problems', () => {
  it('keeps library codes and statuses, with issues', () => {
    const v = toProblem(new ValidationError('validation_failed', 'bad', { issues: [{ path: ['a'], message: 'm', source: 'json-schema' }] }));
    expect(v.status).toBe(422);
    expect(v.body).toMatchObject({ type: 'urn:gitsheets:problem:validation_failed', code: 'validation_failed', status: 422, issues: [{ path: ['a'] }] });
    expect(toProblem(new NotFoundError('record_not_found', 'x')).status).toBe(404);
    expect(toProblem(new ConfigError('config_invalid', 'x')).body.code).toBe('config_invalid');
  });

  it('maps Fastify validation errors to request_invalid and hides anything unexpected', () => {
    expect(toProblem(Object.assign(new Error('querystring/page must be >= 1'), { validation: [{}], validationContext: 'querystring' })).body.code).toBe('request_invalid');
    expect(toProblem(Object.assign(new Error('too big'), { code: 'FST_ERR_CTP_BODY_TOO_LARGE', statusCode: 413 }))).toMatchObject({ status: 413, body: { code: 'request_too_large' } });
    const hidden = toProblem(new Error('/home/someone/secret/path exploded'));
    expect(hidden).toMatchObject({ status: 500, unexpected: true, body: { code: 'internal_error' } });
    expect(hidden.body.detail).not.toMatch(/home/);
    expect(toProblem(new ApiError('sheet_not_found', 'x')).status).toBe(404);
  });

  it('writes big integers as JSON numbers', () => {
    expect(toJson({ n: 2n ** 63n - 1n })).toBe('{"n":9223372036854775807}');
  });
});

describe('isRefName', () => {
  it('accepts names and ids, and nothing git would read as an expression or an option', () => {
    for (const ref of ['main', 'refs/heads/main', 'v1.2.0', 'gitsheets/submissions/main/3f9c', 'HEAD', 'abc123', 'feature/x-y_z']) {
      expect(isRefName(ref), ref).toBe(true);
    }
    for (const ref of ['', '-n', 'main~1', 'main^', 'HEAD^{tree}', ':/msg', 'main@{1}', '@', 'a..b', 'a b', 'a\tb', '/main', 'main/', 'a//b', '.hidden', 'x.lock', 'a:b', 'a*', 'a?', 'a[', 'a\\b']) {
      expect(isRefName(ref), JSON.stringify(ref)).toBe(false);
    }
  });
});
