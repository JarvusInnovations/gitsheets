// gitsheets-api/client: a typed client for the read routes. Hand-written,
// browser-safe (fetch only, no Node imports), generic over the record type.
// See specs/api/http.md § Exports.

import type {
  HealthBody,
  Problem,
  RecordBody,
  RecordsBody,
  RefBody,
  SheetsBody,
} from './wire.js';

export type * from './wire.js';

export interface ClientOptions {
  /** The API's base URL, prefix included (`/api/gitsheets`, `http://127.0.0.1:8484`). */
  baseUrl: string;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Headers sent with every request (credentials for the host's `authorize`). */
  headers?: Record<string, string>;
}

/** A problem response, thrown by every method. Switch on `code`. */
export class GitsheetsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.detail || problem.title || problem.code);
    this.name = 'GitsheetsApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.problem = problem;
  }
}

export interface ReadOptions {
  /** A branch, tag or commit id; default the target. */
  ref?: string;
  signal?: AbortSignal;
}

export interface RecordsOptions extends ReadOptions {
  /** Clauses ANDed: `field=value`, `field>=value`, `field<=value`, `field>value`, `field<value`. */
  filter?: string[];
  /** `field` ascending, `-field` descending. */
  sort?: string;
  page?: number;
  perPage?: number;
}

export interface FeatureCollection<R = Record<string, unknown>> {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    id: string;
    geometry: { type: 'Point'; coordinates: [number, number] } | null;
    properties: R;
  }>;
}

/** What an export format returns besides its body. */
export interface ExportMeta {
  commit: string;
  total: number;
}

export interface AttachmentBody {
  commit: string;
  hash: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface Client {
  health(opts?: { signal?: AbortSignal }): Promise<HealthBody>;
  openapi(opts?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  ref(ref: string, opts?: { signal?: AbortSignal }): Promise<RefBody>;
  sheets(opts?: ReadOptions): Promise<SheetsBody>;
  records<R = Record<string, unknown>>(sheet: string, opts?: RecordsOptions): Promise<RecordsBody<R>>;
  /** `format=ndjson`: the verbatim records. Every match unless `page` or `perPage` is given. */
  recordsNdjson<R = Record<string, unknown>>(sheet: string, opts?: RecordsOptions): Promise<ExportMeta & { records: R[] }>;
  /** `format=csv`: the CSV text. */
  recordsCsv(sheet: string, opts?: RecordsOptions): Promise<ExportMeta & { csv: string }>;
  /** `format=geojson`: the FeatureCollection. */
  recordsGeojson<R = Record<string, unknown>>(sheet: string, opts?: RecordsOptions): Promise<ExportMeta & FeatureCollection<R>>;
  record<R = Record<string, unknown>>(sheet: string, path: string, opts?: ReadOptions): Promise<RecordBody<R>>;
  attachment(sheet: string, path: string, name: string, opts?: ReadOptions): Promise<AttachmentBody>;
}

/** Percent-encode each `/`-separated segment, keeping the separators literal. */
function pathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function query(params: Record<string, string | number | string[] | undefined>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) search.append(k, item);
    else search.append(k, String(v));
  }
  const s = search.toString();
  return s === '' ? '' : `?${s}`;
}

export function createClient(opts: ClientOptions): Client {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);

  const request = async (path: string, signal: AbortSignal | undefined): Promise<Response> => {
    const init: RequestInit = { method: 'GET', headers: { ...opts.headers } };
    if (signal !== undefined) init.signal = signal;
    const res = await doFetch(`${base}${path}`, init);
    if (res.ok) return res;
    const text = await res.text();
    let body: Problem;
    try {
      body = JSON.parse(text) as Problem;
      if (typeof body !== 'object' || body === null || typeof body.code !== 'string') throw new Error('not a problem');
    } catch {
      body = {
        type: 'about:blank',
        title: res.statusText,
        status: res.status,
        code: 'http_error',
        detail: text.slice(0, 500),
      };
    }
    throw new GitsheetsApiError(body);
  };

  const json = async <T>(path: string, signal?: AbortSignal): Promise<T> => (await request(path, signal)).json() as Promise<T>;

  const recordsQuery = (o: RecordsOptions | undefined, format: string): string =>
    query({
      ref: o?.ref,
      format: format === 'json' ? undefined : format,
      filter: o?.filter,
      sort: o?.sort,
      page: o?.page,
      perPage: o?.perPage,
    });

  const exported = async (sheet: string, o: RecordsOptions | undefined, format: string): Promise<{ res: Response; meta: ExportMeta }> => {
    const res = await request(`/v0/sheets/${encodeURIComponent(sheet)}/records${recordsQuery(o, format)}`, o?.signal);
    return {
      res,
      meta: { commit: res.headers.get('gitsheets-commit') ?? '', total: Number(res.headers.get('gitsheets-total-count') ?? '0') },
    };
  };

  return {
    health: (o) => json(`/v0/health`, o?.signal),
    openapi: (o) => json(`/v0/openapi.json`, o?.signal),
    ref: (ref, o) => json(`/v0/refs/${pathSegments(ref)}`, o?.signal),
    sheets: (o) => json(`/v0/sheets${query({ ref: o?.ref })}`, o?.signal),
    records: (sheet, o) => json(`/v0/sheets/${encodeURIComponent(sheet)}/records${recordsQuery(o, 'json')}`, o?.signal),
    async recordsNdjson(sheet, o) {
      const { res, meta } = await exported(sheet, o, 'ndjson');
      const text = await res.text();
      const records = text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as never);
      return { ...meta, records };
    },
    async recordsCsv(sheet, o) {
      const { res, meta } = await exported(sheet, o, 'csv');
      return { ...meta, csv: await res.text() };
    },
    async recordsGeojson(sheet, o) {
      const { res, meta } = await exported(sheet, o, 'geojson');
      return { ...meta, ...((await res.json()) as FeatureCollection<never>) };
    },
    record: (sheet, path, o) =>
      json(`/v0/sheets/${encodeURIComponent(sheet)}/records/${pathSegments(path)}${query({ ref: o?.ref })}`, o?.signal),
    async attachment(sheet, path, name, o) {
      const res = await request(
        `/v0/sheets/${encodeURIComponent(sheet)}/records/${pathSegments(path)}/attachments/${encodeURIComponent(name)}${query({ ref: o?.ref })}`,
        o?.signal,
      );
      const etag = res.headers.get('etag') ?? '';
      return {
        commit: res.headers.get('gitsheets-commit') ?? '',
        hash: etag.replace(/^W\//, '').replace(/"/g, ''),
        mimeType: (res.headers.get('content-type') ?? '').split(';')[0]!.trim(),
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    },
  };
}
