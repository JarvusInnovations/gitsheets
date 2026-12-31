// The routes' static JSON Schemas: what is the same on every request.
// Records are open objects here; a record's shape is the sheet's schema at
// the commit, which no schema compiled at registration can express.
// See specs/api/http.md § Schemas: what Fastify validates and what gitsheets validates.

export const MAX_PER_PAGE = 1000;
export const DEFAULT_PER_PAGE = 100;
const MAX_PAGE = 2_147_483_647;

const openObject = { type: 'object', additionalProperties: true } as const;
const commitId = { type: 'string', description: 'A full commit id.' } as const;

/** One validation issue (specs/api/http.md § Validation issues). */
export const validationIssueSchema = {
  type: 'object',
  required: ['path', 'message', 'source'],
  properties: {
    path: { type: 'array', items: { type: 'string' }, description: 'JSON Pointer segments, every one a string; [] is the record.' },
    message: { type: 'string', description: 'Human-readable; never parse it.' },
    source: { type: 'string', enum: ['json-schema', 'check', 'standard-schema', 'reference', 'attachment', 'unique'] },
    schemaPath: { type: 'string' },
    code: { type: 'string', description: 'The JSON Schema keyword, reference, or the attachment policy key.' },
    contract: { type: 'string' },
    sheet: { type: 'string', description: 'The sheet of the record the issue is about.' },
    record: { type: 'string', description: "That record's path." },
    target: { type: 'string' },
    targetSource: { type: 'string', description: "Reference issues: the target's source, for a reference into a named source." },
    value: { type: 'string' },
    records: { type: 'array', items: { type: 'string' }, description: 'A duplicate in a unique field: the paths of every record that holds value.' },
    change: { type: 'integer', minimum: 0, description: "A write's issues: the index in changes of the change it belongs to." },
  },
  additionalProperties: true,
} as const;

/** One conflict of a record-level merge. */
export const mergeConflictSchema = {
  type: 'object',
  required: ['path', 'kind'],
  properties: { path: { type: 'string' }, kind: { type: 'string' }, field: { type: 'string' } },
  additionalProperties: true,
} as const;

export const problemSchema = {
  type: 'object',
  description: 'An RFC 9457 problem document (application/problem+json).',
  required: ['type', 'title', 'status', 'code', 'detail'],
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string' },
    detail: { type: 'string' },
    issues: { type: 'array', items: validationIssueSchema },
    conflicts: { type: 'array', items: mergeConflictSchema },
  },
  additionalProperties: true,
} as const;

/** Headers every read route reads. */
export const readHeaders = {
  type: 'object',
  properties: {
    'if-none-match': { type: 'string', description: 'Revalidate: `304` when it matches the ETag.' },
  },
} as const;

export const refQuery = {
  type: 'object',
  properties: {
    ref: { type: 'string', minLength: 1, description: 'A branch, tag or commit id. Default: the target.' },
  },
} as const;

export const recordsQuery = {
  type: 'object',
  properties: {
    ref: refQuery.properties.ref,
    format: { type: 'string', enum: ['json', 'ndjson', 'csv', 'geojson'], default: 'json' },
    filter: {
      type: 'array',
      items: { type: 'string' },
      description: 'Repeatable, ANDed: field=value, field>=value, field<=value, field>value, field<value.',
    },
    sort: { type: 'string', minLength: 1, description: '<field> ascending, -<field> descending.' },
    page: { type: 'integer', minimum: 1, maximum: MAX_PAGE },
    perPage: { type: 'integer', minimum: 1, maximum: MAX_PER_PAGE },
  },
} as const;

export const sheetParams = {
  type: 'object',
  required: ['sheet'],
  properties: { sheet: { type: 'string', minLength: 1 } },
} as const;

/** Wildcard routes take their tail from the raw URL; the schema only names it. */
export const wildcardParams = {
  type: 'object',
  properties: { '*': { type: 'string' } },
} as const;

export const sheetWildcardParams = {
  type: 'object',
  required: ['sheet'],
  properties: { sheet: { type: 'string', minLength: 1 }, '*': { type: 'string' } },
} as const;

const attachmentInfo = {
  type: 'object',
  required: ['name', 'mimeType', 'hash', 'size'],
  properties: {
    name: { type: 'string' },
    mimeType: { type: 'string' },
    hash: { type: 'string' },
    size: { type: 'integer' },
  },
} as const;

const policy = {
  type: 'object',
  properties: {
    submissions: { anyOf: [{ type: 'null' }, openObject] },
    attachments: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['maxSize', 'types', 'maxCount', 'metadata'],
          properties: {
            maxSize: { type: 'integer', description: 'Largest file accepted, in bytes as sent (before stripping).' },
            types: { type: 'array', items: { type: 'string' } },
            maxCount: { type: 'integer' },
            metadata: {
              type: 'string',
              enum: ['strip', 'keep'],
              description: "'strip' (the default): the library removes each file's metadata, location included, before storing it. 'keep': files are stored as sent.",
            },
          },
        },
      ],
    },
  },
} as const;

/** The library's effective geometry (specs/behaviors/geometry.md § Effective geometry). */
const sheetGeometry = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      required: ['form', 'field'],
      properties: { form: { type: 'string', enum: ['field'] }, field: { type: 'string' }, format: { type: 'string' } },
    },
    {
      type: 'object',
      required: ['form', 'latitude', 'longitude'],
      properties: { form: { type: 'string', enum: ['pair'] }, latitude: { type: 'string' }, longitude: { type: 'string' } },
    },
  ],
} as const;

const sheetListing = {
  type: 'object',
  required: ['name'],
  properties: {
    name: { type: 'string' },
    root: { type: 'string' },
    path: { type: 'string' },
    format: { type: 'string' },
    schema: { anyOf: [{ type: 'null' }, openObject] },
    implements: { type: 'array', items: { type: 'string' } },
    geometry: sheetGeometry,
    policy,
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: { code: { type: 'string' }, message: { type: 'string' } },
    },
  },
} as const;

export const healthBody = {
  type: 'object',
  required: ['status', 'api', 'version', 'backend', 'branch', 'submodule', 'commit'],
  properties: {
    status: { type: 'string', enum: ['ok'] },
    api: { type: 'string', enum: ['v0'] },
    version: { type: 'string' },
    backend: { type: 'string' },
    branch: { type: ['string', 'null'] },
    submodule: { type: ['string', 'null'] },
    commit: { type: ['string', 'null'] },
  },
} as const;

export const refBody = {
  type: 'object',
  required: ['ref', 'commit'],
  properties: { ref: { type: 'string' }, commit: commitId },
} as const;

export const sheetsBody = {
  type: 'object',
  required: ['commit', 'sheets'],
  properties: { commit: commitId, sheets: { type: 'array', items: sheetListing } },
} as const;

export const recordsBody = {
  type: 'object',
  description:
    'format=json. Other formats: application/x-ndjson (one record per line), text/csv, application/geo+json (a FeatureCollection).',
  required: ['commit', 'sheet', 'page', 'perPage', 'total', 'records'],
  properties: {
    commit: commitId,
    sheet: { type: 'string' },
    page: { type: 'integer' },
    perPage: { type: 'integer' },
    total: { type: 'integer' },
    records: {
      type: 'array',
      items: { type: 'object', required: ['path', 'record'], properties: { path: { type: 'string' }, record: openObject } },
    },
  },
} as const;

export const recordBody = {
  type: 'object',
  required: ['commit', 'sheet', 'path', 'record', 'attachments'],
  properties: {
    commit: commitId,
    sheet: { type: 'string' },
    path: { type: 'string' },
    record: openObject,
    attachments: { type: 'array', items: attachmentInfo },
  },
} as const;

/** Responses every read route may give besides its `200`. */
export const readResponses = {
  304: { type: 'null', description: 'Not modified: the ETag matched.' },
  '4xx': problemSchema,
  '5xx': problemSchema,
} as const;
