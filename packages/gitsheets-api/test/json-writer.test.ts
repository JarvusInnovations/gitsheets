// toJson writes BigInt integers as exact JSON numbers without JSON.rawJSON,
// which Node 20 lacks (specs/api/http.md § Requests and responses). Every
// test here runs with JSON.rawJSON removed, as on Node 20.

import { Readable } from 'node:stream';

import Fastify from 'fastify';
import { ValidationError } from 'gitsheets';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { toJson } from '../src/errors.js';
import { geojson, ndjson } from '../src/formats/index.js';
import { gitsheetsApi, localAuthorize, localBackend } from '../src/index.js';
import { sendProblem } from '../src/plugin.js';
import { BIG, makeFixture, type Fixture } from './fixture.js';

const json = JSON as unknown as { rawJSON?: unknown };
const saved = json.rawJSON;

beforeAll(() => {
  delete json.rawJSON;
});

afterAll(() => {
  if (saved !== undefined) json.rawJSON = saved;
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function text(stream: Readable): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk.toString();
  return out;
}

describe('toJson without JSON.rawJSON', () => {
  it('really runs without it', () => {
    expect('rawJSON' in JSON).toBe(false);
  });

  it('writes BigInts as bare numbers, nested in objects and arrays, negative and huge', () => {
    const value = {
      a: 2n ** 63n - 1n,
      b: [-(2n ** 70n), 1, { c: 9_007_199_254_740_993n }],
      d: 'text',
      e: { f: [[-1n]] },
      g: new Date('2026-01-02T03:04:05Z'),
      h: undefined,
    };
    expect(toJson(value)).toBe(
      '{"a":9223372036854775807,"b":[-1180591620717411303424,1,{"c":9007199254740993}],"d":"text","e":{"f":[[-1]]},"g":"2026-01-02T03:04:05.000Z"}',
    );
    expect(toJson(BIG)).toBe('9007199254740993');
    expect(toJson([0n])).toBe('[0]');
  });

  it('is plain JSON.stringify when there is no BigInt', () => {
    const value = { a: 1, b: ['x', null, { c: true }], d: 'quote " and \\u0000' };
    expect(toJson(value)).toBe(JSON.stringify(value));
  });

  it('a string that looks like a placeholder stays a string, even one equal to the marker in use', () => {
    // Force the first marker, and put exactly that placeholder text in a value and a key.
    const random = vi.spyOn(Math, 'random');
    random.mockReturnValueOnce(0.5).mockReturnValueOnce(0.5);
    const first = `\u0000gitsheets-bigint-${(0.5).toString(36).slice(2)}${(0.5).toString(36).slice(2)}:`;
    const value = { n: 12n, s: `${first}12`, [`${first}34`]: 'k', t: '\u0000gitsheets-bigint-x:5' };
    const out = toJson(value);
    expect(JSON.parse(out, (_k, v) => v)).toEqual({ n: 12, s: `${first}12`, [`${first}34`]: 'k', t: '\u0000gitsheets-bigint-x:5' });
    expect(out.startsWith('{"n":12,')).toBe(true);
    expect(random.mock.calls.length).toBeGreaterThan(2); // the colliding marker was dropped and a fresh one drawn
  });
});

describe('the paths that use it, without JSON.rawJSON', () => {
  it('ndjson', async () => {
    const out = await text(ndjson([{ path: 'a', record: { id: 'a', n: BIG, list: [-BIG] } }]));
    expect(out).toBe(`{"id":"a","n":${BIG},"list":[-${BIG}]}\n`);
  });

  it('geojson', async () => {
    const out = await text(
      geojson([{ path: 'p', record: { lat: 1, lng: 2, n: BIG } }], { form: 'pair', latitude: 'lat', longitude: 'lng' }),
    );
    expect(out).toBe(
      `{"type":"FeatureCollection","features":[\n{"type":"Feature","id":"p","geometry":{"type":"Point","coordinates":[2,1]},"properties":{"lat":1,"lng":2,"n":${BIG}}}\n]}\n`,
    );
  });

  it('a problem document', async () => {
    const app = Fastify();
    app.get('/x', (request, reply) =>
      sendProblem(
        reply,
        new ValidationError('validation_failed', 'bad', {
          issues: [{ path: ['n'], message: 'too big', source: 'json-schema', value: BIG }] as never,
        }),
        request,
      ),
    );
    const res = await app.inject({ url: '/x' });
    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toContain(`"value":${BIG}`);
    await app.close();
  });

  describe('through the routes', () => {
    let fx: Fixture;
    let app: ReturnType<typeof Fastify>;

    beforeAll(async () => {
      fx = await makeFixture();
      app = Fastify();
      await app.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: fx.gitDir }) });
      await app.ready();
    });

    afterAll(async () => {
      await app?.close();
      await fx?.cleanup();
    });

    const get = (url: string) => app.inject({ url, headers: { host: 'localhost' } });

    it('json, ndjson, geojson and one record write the big integer as a number', async () => {
      for (const url of [
        '/v0/sheets/zones/records',
        '/v0/sheets/zones/records?format=ndjson',
        '/v0/sheets/zones/records?format=geojson',
        '/v0/sheets/zones/records/z1',
      ]) {
        const res = await get(url);
        expect(res.statusCode, url).toBe(200);
        expect(res.body, url).toContain(`"population":${BIG}`);
        expect(res.body, url).not.toContain(`"population":"`);
      }
    });
  });
});
