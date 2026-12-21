// The read routes through `inject()`, against a synthetic fixture repository.
// See specs/api/http.md § Routes, § Refs and caching, § Errors.

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { openRepo } from 'gitsheets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend } from '../src/index.js';
import { BIG, makeFixture, PHOTO, type Fixture } from './fixture.js';

const PREFIX = '/api';
const IMMUTABLE = 'public, max-age=31536000, immutable';

let fx: Fixture;
let app: FastifyInstance;

const get = (url: string, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
  app.inject({ method: 'GET', url: `${PREFIX}${url}`, headers: { host: 'localhost', ...headers } });

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);

function expectProblem(res: LightMyRequestResponse, status: number, code: string): any {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['etag']).toBeUndefined();
  const body = json(res);
  expect(body).toMatchObject({ type: `urn:gitsheets:problem:${code}`, status, code });
  expect(typeof body.title).toBe('string');
  expect(typeof body.detail).toBe('string');
  return body;
}

beforeAll(async () => {
  fx = await makeFixture({ broken: true });
  app = Fastify();
  await app.register(gitsheetsApi, { authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await fx?.cleanup();
});

describe('GET /v0/health', () => {
  it('reports the binding and the target tip', async () => {
    const res = await get('/v0/health');
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({
      status: 'ok',
      api: 'v0',
      version: expect.any(String),
      backend: 'local',
      branch: 'main',
      submodule: null,
      commit: fx.second,
    });
    expect(res.headers['gitsheets-commit']).toBe(fx.second);
  });
});

describe('GET /v0/refs/{ref}', () => {
  it('resolves a branch, a tag, a qualified ref and a short id', async () => {
    for (const [ref, commit] of [
      ['main', fx.second],
      ['v1', fx.first],
      ['refs/heads/main', fx.second],
      [fx.first.slice(0, 10), fx.first],
    ] as const) {
      const res = await get(`/v0/refs/${ref}`);
      expect(res.statusCode).toBe(200);
      expect(json(res)).toEqual({ ref, commit });
      expect(res.headers['gitsheets-commit']).toBe(commit);
    }
  });

  it('is ref_not_found for an unknown ref and for revision expressions', async () => {
    for (const ref of ['nope', 'main~1', 'main%5E', '%3A%2Ffixture', '-n']) {
      expectProblem(await get(`/v0/refs/${ref}`), 404, 'ref_not_found');
    }
  });
});

describe('refs and caching', () => {
  it('reads pinned to two refs name two commits and see two states', async () => {
    const atTag = await get('/v0/sheets/places/records?ref=v1');
    const atTip = await get('/v0/sheets/places/records');
    expect(atTag.headers['gitsheets-commit']).toBe(fx.first);
    expect(atTip.headers['gitsheets-commit']).toBe(fx.second);
    expect(json(atTag).total).toBe(3);
    expect(json(atTip).total).toBe(5);
    expect(json(atTag).commit).toBe(fx.first);
  });

  it('a read by full commit id is immutable', async () => {
    for (const url of [
      `/v0/sheets?ref=${fx.first}`,
      `/v0/sheets/places/records?ref=${fx.first}`,
      `/v0/sheets/places/records/water/w1?ref=${fx.first}`,
      `/v0/refs/${fx.first}`,
    ]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['cache-control'], url).toBe(IMMUTABLE);
      expect(res.headers['gitsheets-commit'], url).toBe(fx.first);
    }
  });

  it('a read by branch, tag, short id or no ref revalidates, and answers 304 when unchanged', async () => {
    for (const ref of ['', '?ref=main', '?ref=v1', `?ref=${fx.first.slice(0, 12)}`]) {
      const url = `/v0/sheets/places/records${ref}`;
      const first = await get(url);
      expect(first.headers['cache-control'], url).toBe('no-cache');
      const etag = first.headers['etag'] as string;
      expect(etag, url).toMatch(/^"[0-9a-f]+"$/);
      const again = await get(url, { 'if-none-match': etag });
      expect(again.statusCode, url).toBe(304);
      expect(again.body).toBe('');
      expect(again.headers['etag']).toBe(etag);
      expect(again.headers['cache-control']).toBe('no-cache');
      expect(again.headers['gitsheets-commit']).toBe(first.headers['gitsheets-commit']);
    }
  });

  it('the ETag follows the commit and the normalized query', async () => {
    const etag = async (url: string): Promise<string> => (await get(url)).headers['etag'] as string;
    const base = await etag('/v0/sheets/places/records?filter=kind=water&filter=rank>=2');
    expect(await etag('/v0/sheets/places/records?filter=rank>=2&filter=kind=water')).toBe(base);
    expect(await etag('/v0/sheets/places/records?filter=kind=water')).not.toBe(base);
    expect(await etag('/v0/sheets/places/records?filter=kind=water&filter=rank>=2&ref=v1')).not.toBe(base);
    expect(await etag('/v0/sheets/places/records?filter=kind=water&filter=rank>=2&format=csv')).not.toBe(base);
    // A stale validator after the branch moved is a full answer.
    const old = await get(`/v0/sheets/places/records?ref=v1`);
    const res = await get('/v0/sheets/places/records', { 'if-none-match': old.headers['etag'] as string });
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /v0/sheets', () => {
  it('lists every sheet sorted by name, with schema, contracts and policy', async () => {
    const res = await get('/v0/sheets');
    expect(res.statusCode).toBe(200);
    const body = json(res);
    expect(body.commit).toBe(fx.second);
    expect(body.sheets.map((s: { name: string }) => s.name)).toEqual(['broken', 'notes', 'odd', 'places', 'zones']);
    const places = body.sheets.find((s: { name: string }) => s.name === 'places');
    expect(places).toMatchObject({
      root: 'places',
      path: '${{ kind }}/${{ slug }}',
      format: 'toml',
      implements: [],
      // The library's effective geometry; the leftover [gitsheet.geometry] table naming `rank` is ignored.
      geometry: { form: 'pair', latitude: 'lat', longitude: 'lng' },
    });
    expect(places.policy).toEqual({
      submissions: { mode: 'submission', allow: ['create', 'update'] },
      attachments: { maxSize: 1_048_576, types: ['image/jpeg', 'image/png'], maxCount: 3, metadata: 'strip' },
    });
    expect(places.schema.properties.rank).toEqual({ type: 'integer' });
    expect(places.error).toBeUndefined();
    const zones = body.sheets.find((s: { name: string }) => s.name === 'zones');
    expect(zones.geometry).toEqual({ form: 'field', field: 'area', format: 'geometry-polygon' });
  });

  it('a leftover [gitsheet.geometry] table is ignored, not an error', async () => {
    const body = json(await get('/v0/sheets'));
    const notes = body.sheets.find((s: { name: string }) => s.name === 'notes');
    // Its table is malformed by the old rules (no longitude); it is simply not read.
    expect(notes).toEqual({
      name: 'notes',
      root: 'notes',
      path: '${{ id }}',
      format: 'toml',
      schema: null,
      implements: [],
      geometry: null,
      policy: { submissions: null, attachments: null },
    });
  });

  it('a config that fails to open is listed with its error in place of schema and policy', async () => {
    const body = json(await get('/v0/sheets'));
    const broken = body.sheets.find((s: { name: string }) => s.name === 'broken');
    expect(broken.error.code).toBe('config_invalid');
    expect(broken.error.message).toMatch(/propertees/);
    expect(broken).not.toHaveProperty('schema');
    expect(broken).not.toHaveProperty('policy');
    expect(broken).not.toHaveProperty('geometry');
    expect(broken).toMatchObject({ root: 'broken', path: '${{ id }}' });
  });

  it('a malformed policy table is reported on its sheet, and the sheet still reads', async () => {
    const body = json(await get('/v0/sheets'));
    const odd = body.sheets.find((s: { name: string }) => s.name === 'odd');
    expect(odd.error.code).toBe('config_invalid');
    expect(odd.error.message).toMatch(/gitsheet\.submissions\.mode/);
    expect(odd).not.toHaveProperty('policy');
    expect(odd.schema).toMatchObject({ type: 'object' });
    expect(odd.geometry).toEqual({ form: 'pair', latitude: 'y', longitude: 'x' });
    const records = await get('/v0/sheets/odd/records');
    expect(records.statusCode).toBe(200);
    expect(json(records).records).toEqual([{ path: 'o1', record: { id: 'o1' } }]);
    // Geometry is the library's, so a malformed policy table does not affect GeoJSON.
    const geo = await get('/v0/sheets/odd/records?format=geojson');
    expect(geo.statusCode).toBe(200);
    expect(json(geo).features).toEqual([{ type: 'Feature', id: 'o1', geometry: null, properties: { id: 'o1' } }]);
  });

  it('geojson on a sheet whose config does not open is config_invalid', async () => {
    expectProblem(await get('/v0/sheets/broken/records?format=geojson'), 500, 'config_invalid');
  });

  it('a malformed [gitsheet.attachments] fails the sheet open, as any config that fails to open', async () => {
    // The library's attachment policy: a malformed table is config_invalid
    // naming the key, raised when the sheet opens (reads included).
    const cfg = await fx.repo.readBlob(fx.second, '.gitsheets/places.toml');
    const text = (await cfg.read()).toString('utf8').replace("types = ['image/jpeg', 'image/png']", "types = ['image/gif']");
    const bad = await fx.repo.transact({ message: 'bad attachment policy', parent: fx.second, branch: 'bad-attachments' }, async (tx) => {
      tx.writeFile('.gitsheets/places.toml', text);
    });
    const ref = bad.commitHash!;
    const body = json(await get(`/v0/sheets?ref=${ref}`));
    const places = body.sheets.find((s: { name: string }) => s.name === 'places');
    expect(places.error.code).toBe('config_invalid');
    expect(places.error.message).toMatch(/attachments\.types/);
    expect(places).not.toHaveProperty('schema');
    expect(places).not.toHaveProperty('geometry');
    expect(places).not.toHaveProperty('policy');
    expect(places).toMatchObject({ root: 'places' });
    // The other sheets still list.
    expect(body.sheets.find((s: { name: string }) => s.name === 'zones').schema).toBeTruthy();
    expectProblem(await get(`/v0/sheets/places/records?ref=${ref}`), 500, 'config_invalid');
  });
});

describe('GET /v0/sheets/{sheet}/records', () => {
  it('answers the JSON envelope in record-path order', async () => {
    const res = await get('/v0/sheets/places/records');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['gitsheets-total-count']).toBe('5');
    const body = json(res);
    expect(body).toMatchObject({ commit: fx.second, sheet: 'places', page: 1, perPage: 100, total: 5 });
    expect(body.records.map((r: { path: string }) => r.path)).toEqual(['bathroom/b1', 'food/f1', 'food/f2', 'water/w1', 'water/w2']);
    expect(body.records[3].record).toEqual({
      slug: 'w1',
      kind: 'water',
      name: 'Fountain A (fixed)',
      rank: 2,
      open: true,
      lat: 39.95,
      lng: -75.16,
      tags: ['a'],
    });
  });

  it('serializes datetimes as ISO 8601 in UTC', async () => {
    const body = json(await get('/v0/sheets/notes/records'));
    expect(body.records[0].record.at).toBe('2026-01-02T03:04:05.000Z');
  });

  it('is sheet_not_found for an unknown sheet', async () => {
    expectProblem(await get('/v0/sheets/nope/records'), 404, 'sheet_not_found');
    expectProblem(await get(`/v0/sheets/nope/records?ref=${fx.first}`), 404, 'sheet_not_found');
  });

  it('is ref_not_found for a ref that does not resolve', async () => {
    expectProblem(await get('/v0/sheets/places/records?ref=nope'), 404, 'ref_not_found');
  });

  describe('filters', () => {
    const paths = async (query: string): Promise<string[]> => {
      const res = await get(`/v0/sheets/places/records?${query}`);
      expect(res.statusCode, query).toBe(200);
      return json(res).records.map((r: { path: string }) => r.path);
    };

    it('equality, typed by the schema', async () => {
      expect(await paths('filter=kind=water')).toEqual(['water/w1', 'water/w2']);
      expect(await paths('filter=rank=2')).toEqual(['water/w1']);
      expect(await paths('filter=open=true')).toEqual(['water/w1', 'water/w2']);
      expect(await paths('filter=lat=40')).toEqual(['food/f2']);
    });

    it('ranges and repeated clauses, ANDed', async () => {
      expect(await paths('filter=rank>=3')).toEqual(['food/f1', 'food/f2', 'water/w2']);
      expect(await paths('filter=rank>3')).toEqual(['food/f1', 'food/f2']);
      expect(await paths('filter=rank<3')).toEqual(['bathroom/b1', 'water/w1']);
      expect(await paths('filter=rank<=3&filter=rank>1')).toEqual(['water/w1', 'water/w2']);
      expect(await paths('filter=kind=food&filter=rank<6')).toEqual(['food/f2']);
      expect(await paths(`filter=${encodeURIComponent('name>=S')}`)).toEqual(['water/w2']);
    });

    it('a filter or sort on a field the sheet does not have is filter_unknown', async () => {
      const body = expectProblem(await get('/v0/sheets/places/records?filter=colour=red'), 400, 'filter_unknown');
      expect(body.detail).toMatch(/colour/);
      expectProblem(await get('/v0/sheets/places/records?sort=-colour'), 400, 'filter_unknown');
    });

    it('a sheet with no schema accepts every field', async () => {
      const res = await get('/v0/sheets/notes/records?filter=anything=1');
      expect(res.statusCode).toBe(200);
      expect(json(res).total).toBe(0);
      expect(json(await get('/v0/sheets/notes/records?filter=id=n1')).total).toBe(1);
    });

    it('a clause that does not parse, or a value of the wrong type, is request_invalid', async () => {
      for (const q of ['filter=rank', 'filter==2', 'filter=rank=two', 'filter=open=yes', 'filter=lat=north', 'filter=rank=1&filter=rank=2']) {
        expectProblem(await get(`/v0/sheets/places/records?${q}`), 400, 'request_invalid');
      }
    });
  });

  describe('sort and paging', () => {
    const paths = async (query: string): Promise<string[]> =>
      json(await get(`/v0/sheets/places/records?${query}`)).records.map((r: { path: string }) => r.path);

    it('sorts ascending and descending, ties by path, missing values last either way', async () => {
      expect(await paths('sort=rank')).toEqual(['bathroom/b1', 'water/w1', 'water/w2', 'food/f2', 'food/f1']);
      expect(await paths('sort=-rank')).toEqual(['food/f1', 'food/f2', 'water/w2', 'water/w1', 'bathroom/b1']);
      expect(await paths('sort=open')).toEqual(['food/f1', 'water/w1', 'water/w2', 'bathroom/b1', 'food/f2']);
      expect(await paths('sort=-open')).toEqual(['water/w1', 'water/w2', 'food/f1', 'bathroom/b1', 'food/f2']);
    });

    it('pages, reports the total, and answers an empty page past the end', async () => {
      const res = await get('/v0/sheets/places/records?sort=rank&page=2&perPage=2');
      const body = json(res);
      expect(body).toMatchObject({ page: 2, perPage: 2, total: 5 });
      expect(body.records.map((r: { path: string }) => r.path)).toEqual(['water/w2', 'food/f2']);
      expect(res.headers['gitsheets-total-count']).toBe('5');
      const past = json(await get('/v0/sheets/places/records?page=9&perPage=2'));
      expect(past).toMatchObject({ page: 9, total: 5, records: [] });
    });

    it('refuses out-of-range and non-integer paging, and an unknown format', async () => {
      for (const q of ['page=0', 'perPage=0', 'perPage=1001', 'page=1.5', 'perPage=x', 'page=-1', 'format=xml', 'ref=a&ref=b']) {
        expectProblem(await get(`/v0/sheets/places/records?${q}`), 400, 'request_invalid');
      }
      expect((await get('/v0/sheets/places/records?perPage=1000')).statusCode).toBe(200);
    });
  });

  describe('formats', () => {
    it('ndjson: one verbatim record per line, every match without paging', async () => {
      const res = await get('/v0/sheets/places/records?format=ndjson&filter=kind=water');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/x-ndjson');
      expect(res.headers['gitsheets-total-count']).toBe('2');
      const lines = res.body.split('\n');
      expect(lines.pop()).toBe('');
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        { slug: 'w1', kind: 'water', name: 'Fountain A (fixed)', rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] },
        { slug: 'w2', kind: 'water', name: 'Spring A', rank: 3, open: true, lat: 91, lng: -75.1 },
      ]);
      const paged = await get('/v0/sheets/places/records?format=ndjson&perPage=2&page=3');
      expect(paged.body.trim().split('\n')).toHaveLength(1);
    });

    it('csv: a header of the sorted union of fields, nested values JSON-encoded', async () => {
      const res = await get('/v0/sheets/places/records?format=csv&sort=rank&perPage=2');
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8; header=present');
      expect(res.body).toBe(
        'kind,lat,lng,name,open,rank,slug,tags\r\n' +
          'bathroom,,,Restroom A,,1,b1,\r\n' +
          'water,39.95,-75.16,Fountain A (fixed),true,2,w1,"[""a""]"\r\n',
      );
      const notes = await get('/v0/sheets/notes/records?format=csv');
      expect(notes.body).toBe('at,id,nested,text\r\n2026-01-02T03:04:05.000Z,n1,"{""a"":[1,2]}","hello, ""world"""\r\n');
    });

    it('geojson: a FeatureCollection, null geometry without a usable coordinate', async () => {
      const res = await get('/v0/sheets/places/records?format=geojson');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/geo+json');
      const body = json(res);
      expect(body.type).toBe('FeatureCollection');
      expect(body.features).toHaveLength(5);
      const byId = Object.fromEntries(body.features.map((f: { id: string }) => [f.id, f]));
      expect(byId['food/f1']).toEqual({
        type: 'Feature',
        id: 'food/f1',
        geometry: { type: 'Point', coordinates: [-75.2, 39.96] },
        properties: { slug: 'f1', kind: 'food', name: 'Pantry A', rank: 10, open: false, lat: 39.96, lng: -75.2 },
      });
      expect(byId['bathroom/b1'].geometry).toBeNull(); // no coordinates
      expect(byId['water/w2'].geometry).toBeNull(); // latitude 91
    });

    it('geojson is the library encoder\'s text, one feature per line, ending in a newline', async () => {
      const res = await get('/v0/sheets/places/records?format=geojson');
      const lines = res.body.split('\n');
      expect(lines[0]).toBe('{"type":"FeatureCollection","features":[');
      expect(lines.slice(-2)).toEqual([']}', '']);
      expect(lines).toHaveLength(5 + 3);
      // The same features as the library's own sheet.queryGeoJSON() at the commit.
      const repo = await openRepo({ gitDir: fx.gitDir });
      const sheet = (await repo.openSheets({ ref: fx.second }))['places']!;
      let text = '';
      for await (const chunk of sheet.queryGeoJSON()) text += chunk;
      const byId = (fc: { features: Array<{ id: string }> }) =>
        Object.fromEntries(fc.features.map((f) => [f.id, f]));
      expect(byId(json(res))).toEqual(byId(JSON.parse(text)));
      // In record-path order, which is the route's default sort.
      expect(json(res).features.map((f: { id: string }) => f.id)).toEqual([
        'bathroom/b1',
        'food/f1',
        'food/f2',
        'water/w1',
        'water/w2',
      ]);
    });

    it('geojson follows the route\'s filter, sort and paging', async () => {
      const res = await get('/v0/sheets/places/records?format=geojson&filter=rank>=2&sort=-rank&perPage=2');
      expect(res.headers['gitsheets-total-count']).toBe('4');
      expect(json(res).features.map((f: { id: string }) => f.id)).toEqual(['food/f1', 'food/f2']);
      const empty = await get('/v0/sheets/places/records?format=geojson&filter=kind=none');
      expect(empty.body).toBe('{"type":"FeatureCollection","features":[]}\n');
    });

    it('geojson, field form: the geometry field leaves properties; a big integer is exact', async () => {
      const res = await get('/v0/sheets/zones/records?format=geojson');
      expect(res.statusCode).toBe(200);
      const features = json(res).features;
      expect(features.map((f: { id: string }) => f.id)).toEqual(['z1', 'z2', 'z3']);
      expect(features[0].geometry).toEqual({
        type: 'Polygon',
        coordinates: [[[-75.2, 39.9], [-75.1, 39.9], [-75.1, 40], [-75.2, 39.9]]],
      });
      expect(Object.keys(features[0].properties).sort()).toEqual(['id', 'population']);
      expect(res.body).toContain(`"population":${BIG}`);
      expect(features[1]).toEqual({ type: 'Feature', id: 'z2', geometry: null, properties: { id: 'z2' } }); // not a GeoJSON type
      expect(features[2]).toEqual({ type: 'Feature', id: 'z3', geometry: null, properties: { id: 'z3' } });
    });

    it('geojson on a sheet that marks no geometry is the library\'s geometry_undeclared', async () => {
      const body = expectProblem(await get('/v0/sheets/notes/records?format=geojson'), 400, 'geometry_undeclared');
      expect(body.detail).toMatch(/marks no geometry/);
    });
  });
});

describe('GET /v0/sheets/{sheet}/records/{path}', () => {
  it('answers the record and its attachments, sorted by name', async () => {
    const res = await get('/v0/sheets/places/records/water/w1');
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({
      commit: fx.second,
      sheet: 'places',
      path: 'water/w1',
      record: { slug: 'w1', kind: 'water', name: 'Fountain A (fixed)', rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] },
      attachments: [
        { name: 'photo.jpg', mimeType: 'image/jpeg', hash: expect.stringMatching(/^[0-9a-f]{40}$/), size: PHOTO.length },
        { name: 'readme.txt', mimeType: 'text/plain', hash: expect.stringMatching(/^[0-9a-f]{40}$/), size: 13 },
      ],
    });
    expect(json(await get('/v0/sheets/places/records/food/f1')).attachments).toEqual([]);
  });

  it('decodes percent-encoded segments', async () => {
    expect((await get('/v0/sheets/places/records/w%61ter/w1')).statusCode).toBe(200);
  });

  it('reads at a ref', async () => {
    const body = json(await get('/v0/sheets/places/records/water/w1?ref=v1'));
    expect(body.record.name).toBe('Fountain A');
    expect(body.attachments).toEqual([]);
    expect(body.commit).toBe(fx.first);
  });

  it('is record_not_found for no record, and for a path that names nothing', async () => {
    for (const path of ['water/zz', 'water', 'water/w1/extra', 'water/..%2Fw1', 'water%2Fw1']) {
      const r = await get(`/v0/sheets/places/records/${path}`);
      expect(r.statusCode, path).toBe(404);
      expectProblem(r, 404, 'record_not_found');
    }
    expectProblem(await get('/v0/sheets/places/records/water/w2?ref=v1'), 404, 'record_not_found');
  });

  it('is sheet_not_found for an unknown sheet', async () => {
    expectProblem(await get('/v0/sheets/nope/records/water/w1'), 404, 'sheet_not_found');
  });
});

describe('GET /v0/sheets/{sheet}/records/{path}/attachments/{name}', () => {
  it('serves the bytes with the content headers', async () => {
    const res = await get('/v0/sheets/places/records/water/w1/attachments/photo.jpg');
    expect(res.statusCode).toBe(200);
    expect(new Uint8Array(res.rawPayload)).toEqual(PHOTO);
    const info = json(await get('/v0/sheets/places/records/water/w1')).attachments[0];
    expect(res.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'content-length': String(PHOTO.length),
      etag: `"${info.hash}"`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition': 'inline',
      'gitsheets-commit': fx.second,
      'cache-control': 'no-cache',
    });
    const text = await get('/v0/sheets/places/records/water/w1/attachments/readme.txt');
    expect(text.body).toBe('not an image\n');
    expect(text.headers['content-disposition']).toBe('attachment');
    expect(text.headers['content-type']).toMatch(/^text\/plain/);
  });

  it('answers 304 to its blob hash whatever the ref, and is immutable by commit id', async () => {
    const res = await get('/v0/sheets/places/records/water/w1/attachments/photo.jpg');
    const etag = res.headers['etag'] as string;
    for (const ref of ['', '?ref=main', `?ref=${fx.second}`]) {
      const again = await get(`/v0/sheets/places/records/water/w1/attachments/photo.jpg${ref}`, { 'if-none-match': etag });
      expect(again.statusCode).toBe(304);
      expect(again.body).toBe('');
      expect(again.headers['etag']).toBe(etag);
    }
    const pinned = await get(`/v0/sheets/places/records/water/w1/attachments/photo.jpg?ref=${fx.second}`);
    expect(pinned.headers['cache-control']).toBe(IMMUTABLE);
  });

  it('is record_not_found for a missing attachment or record', async () => {
    expectProblem(await get('/v0/sheets/places/records/water/w1/attachments/nope.png'), 404, 'record_not_found');
    expectProblem(await get('/v0/sheets/places/records/water/zz/attachments/photo.jpg'), 404, 'record_not_found');
    expectProblem(await get('/v0/sheets/places/records/water/w1/attachments/photo.jpg?ref=v1'), 404, 'record_not_found');
    // `water` is a directory of records, not a record: its files are not its attachments.
    expectProblem(await get('/v0/sheets/places/records/water/attachments/w1.toml'), 404, 'record_not_found');
  });
});

describe('routing', () => {
  it('an unknown path under the prefix is route_not_found', async () => {
    expectProblem(await get('/v0/nope'), 404, 'route_not_found');
    expectProblem(await get('/nope'), 404, 'route_not_found');
  });

  it('a known path with another method is 405 with Allow', async () => {
    const res = await app.inject({ method: 'DELETE', url: `${PREFIX}/v0/sheets/places/records/water/w1`, headers: { host: 'localhost' } });
    const body = expectProblem(res, 405, 'method_not_allowed');
    expect(res.headers['allow']).toBe('GET, HEAD');
    expect(body.detail).toMatch(/DELETE/);
  });

  it('an unknown method on a write route is 405 with Allow', async () => {
    const res = await app.inject({ method: 'PUT', url: `${PREFIX}/v0/records`, headers: { host: 'localhost' } });
    expectProblem(res, 405, 'method_not_allowed');
    expect(res.headers['allow']).toBe('POST');
  });

  it('HEAD answers a GET route with headers and no body', async () => {
    const res = await app.inject({ method: 'HEAD', url: `${PREFIX}/v0/sheets/places/records`, headers: { host: 'localhost' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(res.headers['gitsheets-commit']).toBe(fx.second);
  });
});

describe('GET /v0/openapi.json', () => {
  it('lists every route, relative to the prefix the servers entry names', async () => {
    const res = await get('/v0/openapi.json');
    expect(res.statusCode).toBe(200);
    const doc = json(res);
    expect(doc.openapi).toMatch(/^3\./);
    expect(doc.servers).toEqual([{ url: PREFIX }]);
    expect(Object.keys(doc.paths).sort()).toEqual(
      [
        '/v0/health',
        '/v0/openapi.json',
        '/v0/refs/{ref}',
        '/v0/sheets',
        '/v0/sheets/{sheet}/records',
        '/v0/sheets/{sheet}/records/{path}',
        '/v0/sheets/{sheet}/records/{path}/attachments/{name}',
        '/v0/records',
        '/v0/submissions',
        '/v0/submissions/{id}',
        '/v0/submissions/{id}/accept',
        '/v0/submissions/{id}/reject',
      ].sort(),
    );
    const list = doc.paths['/v0/sheets/{sheet}/records'].get;
    const params = list.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`);
    expect(params).toEqual(expect.arrayContaining(['path:sheet', 'query:ref', 'query:format', 'query:filter', 'query:sort', 'query:page', 'query:perPage']));
    expect(doc.paths['/v0/refs/{ref}'].get.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'ref', in: 'path', required: true })]),
    );
  });

  it('describes a problem\'s issues and conflicts with their members', async () => {
    const doc = json(await get('/v0/openapi.json'));
    const problem = doc.paths['/v0/records'].post.responses['4XX'].content['application/json'].schema;
    const issue = problem.properties.issues.items;
    expect(issue.required).toEqual(['path', 'message', 'source']);
    expect(issue.properties.path).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(issue.properties.change).toMatchObject({ type: 'integer' });
    expect(Object.keys(issue.properties)).toEqual(
      expect.arrayContaining(['schemaPath', 'code', 'contract', 'sheet', 'record', 'target', 'value']),
    );
    expect(problem.properties.conflicts.items.required).toEqual(['path', 'kind']);
    const detail = doc.paths['/v0/submissions/{id}'].get.responses['200'].content['application/json'].schema;
    expect(JSON.stringify(detail)).toContain('"change"');
  });
});
