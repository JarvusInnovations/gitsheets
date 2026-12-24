// gitsheets-api/client: a typed client for every route. Hand-written,
// browser-safe (fetch only, no Node imports), generic over the record type.
// See specs/api/http.md § Exports.

import type {
  AcceptResult,
  GeoJSONGeometry,
  HealthBody,
  ProblemDocument,
  RecordBody,
  RecordsBody,
  RefBody,
  RejectResult,
  SheetsBody,
  Submission,
  SubmissionDetail,
  SubmissionsBody,
  SubmissionWithChanges,
  SubmitResult,
  WriteBody,
  WriteResult,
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

/**
 * A problem response, thrown by every method. Switch on `code`; a `422`
 * carries `problem.issues` (`ValidationIssue[]`). A response that is not a
 * problem document has `code` `http_error`.
 */
export class GitsheetsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem: ProblemDocument;

  constructor(problem: ProblemDocument) {
    super(problem.detail || problem.title || problem.code);
    this.name = 'GitsheetsApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.problem = problem;
  }
}

/** What every method takes for one call. */
export interface CallOptions {
  signal?: AbortSignal;
  /** Headers for this call only, over the client's `headers`. */
  headers?: Record<string, string>;
}

export interface ReadOptions extends CallOptions {
  /** A branch, tag or commit id; default the target. */
  ref?: string;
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
    geometry: GeoJSONGeometry | null;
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
  health(opts?: CallOptions): Promise<HealthBody>;
  openapi(opts?: CallOptions): Promise<Record<string, unknown>>;
  ref(ref: string, opts?: CallOptions): Promise<RefBody>;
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

  /** `POST /v0/records`: one commit on the target. `commit` is `null` when nothing changed. */
  write(body: WriteBody, opts?: WriteOptions): Promise<WriteResult>;
  /** `POST /v0/submissions`: a submission branch. `submission` is `null` when nothing changed. */
  submit(body: WriteBody, opts?: SubmitOptions): Promise<SubmitResult & { created: boolean }>;
  /**
   * `GET /v0/submissions`: the open submissions, newest first. With
   * `include: ['changes']`, each also carries the records it changes.
   */
  submissions<const I extends readonly 'changes'[] = []>(
    opts?: SubmissionsOptions<I>,
  ): Promise<SubmissionsBody<'changes' extends I[number] ? SubmissionWithChanges : Submission>>;
  /** `GET /v0/submissions/{id}`: one submission with its changes and the accept check. */
  submission<R = Record<string, unknown>>(id: string, opts?: CallOptions): Promise<SubmissionDetail<R>>;
  accept(id: string, opts?: CallOptions & { message?: string }): Promise<AcceptResult>;
  /**
   * `POST /v0/submissions/{id}/reject`: delete the submission's branch.
   * `reason` is passed to the server's backend; the local backend does not
   * store it, so keep your own record when you need one.
   */
  reject(id: string, opts?: CallOptions & { reason?: string }): Promise<RejectResult>;
}

export interface SubmissionsOptions<I extends readonly 'changes'[] = readonly 'changes'[]> extends CallOptions {
  page?: number;
  perPage?: number;
  /** What each submission also carries: `changes`, the records it changes as `{ sheet, path, status }`. */
  include?: I;
}

/** A file for a write: a `Blob` (its `type` is the part's Content-Type), or bytes with a type. */
export type WriteFile = Blob | { bytes: Uint8Array; type: string; filename?: string };

export interface WriteOptions extends CallOptions {
  /** File part name → file, for the `attachments` maps of the changes. Sent as multipart, `changes` first. */
  files?: Record<string, WriteFile>;
}

export interface SubmitOptions extends WriteOptions {
  /** Names the submission: a retry with the same key returns it instead of making another. */
  idempotencyKey?: string;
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

/** A request body, as fetch takes it. */
type Body = NonNullable<RequestInit['body']>;
type BlobParts = NonNullable<ConstructorParameters<typeof Blob>[0]>;

export function createClient(opts: ClientOptions): Client {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);

  const request = async (
    path: string,
    call: CallOptions | undefined,
    send?: { method: string; body?: Body; headers?: Record<string, string> },
  ): Promise<Response> => {
    const init: RequestInit = { method: send?.method ?? 'GET', headers: { ...opts.headers, ...call?.headers, ...send?.headers } };
    if (send?.body !== undefined) init.body = send.body;
    if (call?.signal !== undefined) init.signal = call.signal;
    const res = await doFetch(`${base}${path}`, init);
    if (res.ok) return res;
    const text = await res.text();
    let body: ProblemDocument;
    try {
      body = JSON.parse(text) as ProblemDocument;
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

  const json = async <T>(path: string, call?: CallOptions): Promise<T> => (await request(path, call)).json() as Promise<T>;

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
    const res = await request(`/v0/sheets/${encodeURIComponent(sheet)}/records${recordsQuery(o, format)}`, o);
    return {
      res,
      meta: { commit: res.headers.get('gitsheets-commit') ?? '', total: Number(res.headers.get('gitsheets-total-count') ?? '0') },
    };
  };

  /** JSON without files; multipart with `changes` first when there are files. */
  const writeBody = (body: WriteBody, files: Record<string, WriteFile> | undefined): { body: Body; headers: Record<string, string> } => {
    const entries = Object.entries(files ?? {});
    if (entries.length === 0) return { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
    const form = new FormData();
    // A plain field, not a Blob: with a filename it would be a file part.
    form.append('changes', JSON.stringify(body));
    for (const [part, file] of entries) {
      if (file instanceof Blob) form.append(part, file, part);
      else form.append(part, new Blob([file.bytes] as BlobParts, { type: file.type }), file.filename ?? part);
    }
    // fetch sets the multipart Content-Type with its boundary.
    return { body: form, headers: {} };
  };

  const postJson = async <T>(path: string, body: unknown, call: CallOptions | undefined): Promise<T> => {
    const send =
      body === undefined
        ? { method: 'POST' }
        : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
    return (await request(path, call, send)).json() as Promise<T>;
  };

  return {
    health: (o) => json(`/v0/health`, o),
    openapi: (o) => json(`/v0/openapi.json`, o),
    ref: (ref, o) => json(`/v0/refs/${pathSegments(ref)}`, o),
    sheets: (o) => json(`/v0/sheets${query({ ref: o?.ref })}`, o),
    records: (sheet, o) => json(`/v0/sheets/${encodeURIComponent(sheet)}/records${recordsQuery(o, 'json')}`, o),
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
      json(`/v0/sheets/${encodeURIComponent(sheet)}/records/${pathSegments(path)}${query({ ref: o?.ref })}`, o),
    async attachment(sheet, path, name, o) {
      const res = await request(
        `/v0/sheets/${encodeURIComponent(sheet)}/records/${pathSegments(path)}/attachments/${encodeURIComponent(name)}${query({ ref: o?.ref })}`,
        o,
      );
      const etag = res.headers.get('etag') ?? '';
      return {
        commit: res.headers.get('gitsheets-commit') ?? '',
        hash: etag.replace(/^W\//, '').replace(/"/g, ''),
        mimeType: (res.headers.get('content-type') ?? '').split(';')[0]!.trim(),
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    },

    async write(body, o) {
      const send = writeBody(body, o?.files);
      return (await request('/v0/records', o, { method: 'POST', ...send })).json() as Promise<WriteResult>;
    },
    async submit(body, o) {
      const send = writeBody(body, o?.files);
      if (o?.idempotencyKey !== undefined) send.headers['idempotency-key'] = o.idempotencyKey;
      const res = await request('/v0/submissions', o, { method: 'POST', ...send });
      return { ...((await res.json()) as SubmitResult), created: res.status === 201 };
    },
    submissions: (o) =>
      json(
        `/v0/submissions${query({ page: o?.page, perPage: o?.perPage, include: o?.include === undefined || o.include.length === 0 ? undefined : o.include.join(',') })}`,
        o,
      ),
    submission: (id, o) => json(`/v0/submissions/${encodeURIComponent(id)}`, o),
    accept: (id, o) =>
      postJson(`/v0/submissions/${encodeURIComponent(id)}/accept`, o?.message === undefined ? undefined : { message: o.message }, o),
    reject: (id, o) =>
      postJson(`/v0/submissions/${encodeURIComponent(id)}/reject`, o?.reason === undefined ? undefined : { reason: o.reason }, o),
  };
}
