// Route schemas of the write and submission routes. Records are open
// objects; the write envelope is described for the OpenAPI document and
// checked by the plugin (src/write/envelope.ts).

import { DEFAULT_PER_PAGE, MAX_PER_PAGE, mergeConflictSchema, problemSchema, validationIssueSchema } from './index.js';

const openObject = { type: 'object', additionalProperties: true } as const;
const nullableObject = { anyOf: [{ type: 'null' }, openObject] } as const;

export const submitHeaders = {
  type: 'object',
  properties: {
    'idempotency-key': {
      type: 'string',
      pattern: '^[A-Za-z0-9._:-]{1,255}$',
      description: 'Names the submission: the same actor sending the same key gets the same submission back.',
    },
  },
} as const;

export const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', description: '20 lowercase hex digits.' } },
} as const;

export const submissionsQuery = {
  type: 'object',
  properties: {
    page: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
    perPage: { type: 'integer', minimum: 1, maximum: MAX_PER_PAGE, default: DEFAULT_PER_PAGE },
    include: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Comma-separated, repeatable: what each submission also carries. One name, changes: the records it changes, as { sheet, path, status }. An unknown or empty name is 400 request_invalid.',
    },
  },
} as const;

const actor = {
  type: 'object',
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['person', 'agent', 'anonymous'] },
    slug: { type: 'string' },
    grantId: { type: 'string' },
  },
} as const;

const submissionProperties = {
  id: { type: 'string' },
  ref: { type: 'string' },
  target: { type: 'string' },
  status: { type: 'string', enum: ['open', 'accepted'] },
  commit: { type: 'string' },
  base: { type: 'string' },
  created: { type: 'string' },
  subject: { type: 'string' },
  actor,
  sheets: { type: 'array', items: { type: 'string' } },
  pullRequest: {
    description: 'With the GitHub mirror only: the pull request, null until one is known.',
    anyOf: [
      { type: 'null' },
      {
        type: 'object',
        required: ['number', 'url', 'state'],
        properties: { number: { type: 'integer' }, url: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed', 'merged'] } },
      },
    ],
  },
  mirror: {
    description: 'With the GitHub mirror only: whether GitHub has everything this submission has locally.',
    type: 'object',
    required: ['state', 'error'],
    properties: { state: { type: 'string', enum: ['ok', 'pending', 'deferred', 'diverged'] }, error: { type: ['string', 'null'] } },
  },
} as const;

const submissionRequired = ['id', 'ref', 'target', 'status', 'commit', 'base', 'created', 'subject', 'actor', 'sheets'] as const;

export const submission = {
  type: 'object',
  required: submissionRequired,
  properties: submissionProperties,
} as const;

export const writeResult = {
  type: 'object',
  description: '201 with the commit; 200 with commit null when every change was already true.',
  required: ['commit', 'ref', 'changes'],
  properties: {
    commit: { type: ['string', 'null'] },
    ref: { type: 'string' },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['sheet', 'path', 'action'],
        properties: {
          sheet: { type: 'string' },
          path: { type: 'string' },
          action: { type: 'string', enum: ['create', 'update', 'delete'] },
          generated: {
            type: 'object',
            description: 'The generated ids the created record was given, by field; absent when none.',
            additionalProperties: { type: 'string' },
          },
        },
      },
    },
  },
} as const;

export const submitResult = {
  type: 'object',
  description: '201 for a new submission; 200 for a retry with the same Idempotency-Key, or with submission null for a no-op.',
  required: ['submission'],
  properties: { submission: { anyOf: [{ type: 'null' }, submission] } },
} as const;

/** One record a submission changes: its detail's change reduced to sheet, path and status. */
const changeSummary = {
  type: 'object',
  required: ['sheet', 'path', 'status'],
  properties: {
    sheet: { type: 'string' },
    path: { type: 'string' },
    status: { type: 'string', enum: ['added', 'modified', 'deleted', 'renamed'] },
  },
} as const;

/** A listed submission: the submission object, plus `changes` with `include=changes`. */
const listedSubmission = {
  type: 'object',
  required: submissionRequired,
  properties: {
    ...submissionProperties,
    changes: {
      description: "With include=changes only: every record the submission changes, in its detail's order; null when they could not be read.",
      anyOf: [{ type: 'null' }, { type: 'array', items: changeSummary }],
    },
    changesError: {
      ...problemSchema,
      description: 'With include=changes, beside changes null only: the problem the submission\'s detail answers with (a 5xx detail is generic).',
    },
  },
} as const;

export const submissionsBody = {
  type: 'object',
  required: ['target', 'total', 'submissions'],
  properties: {
    target: { type: 'string' },
    total: { type: 'integer' },
    submissions: { type: 'array', items: listedSubmission },
  },
} as const;

const attachmentSide = {
  anyOf: [{ type: 'null' }, { type: 'object', required: ['hash', 'size'], properties: { hash: { type: 'string' }, size: { type: 'integer' } } }],
} as const;

export const submissionDetailBody = {
  type: 'object',
  required: [...submissionRequired, 'changes', 'outside', 'commits', 'authors', 'check'],
  properties: {
    ...submissionProperties,
    changes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['sheet', 'path', 'status', 'before', 'after', 'attachments'],
        properties: {
          sheet: { type: 'string' },
          path: { type: 'string' },
          status: { type: 'string', enum: ['added', 'modified', 'deleted', 'renamed'] },
          before: nullableObject,
          after: nullableObject,
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'status', 'before', 'after'],
              properties: {
                name: { type: 'string' },
                status: { type: 'string', enum: ['added', 'modified', 'deleted'] },
                before: attachmentSide,
                after: attachmentSide,
              },
            },
          },
        },
      },
    },
    outside: { type: 'array', items: { type: 'string' }, description: 'Paths changed that are no record or attachment of a sheet; an accept refuses while any.' },
    commits: { type: 'integer', description: 'Commits on the branch from its base to its head.' },
    authors: { type: 'array', items: { type: 'string' }, description: "Those commits' author names, each once, oldest first." },
    check: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['target', 'ok', 'conflicts', 'issues'],
          properties: {
            target: { type: 'string' },
            ok: { type: 'boolean' },
            conflicts: { type: 'array', items: mergeConflictSchema },
            issues: { type: 'array', items: validationIssueSchema },
          },
        },
      ],
    },
  },
} as const;

export const acceptBody = {
  type: 'object',
  additionalProperties: false,
  properties: { message: { type: 'string', description: 'At most 4096 bytes. Default: Accept submission <id>: <subject>.' } },
} as const;

export const rejectBody = {
  type: 'object',
  additionalProperties: false,
  properties: { reason: { type: 'string', description: 'At most 4096 bytes; not stored by the local backend.' } },
} as const;

export const acceptResult = {
  type: 'object',
  required: ['id', 'status', 'commit', 'target'],
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['accepted'] },
    commit: { type: 'string' },
    target: { type: 'string' },
  },
} as const;

export const rejectResult = {
  type: 'object',
  required: ['id', 'status'],
  properties: { id: { type: 'string' }, status: { type: 'string', enum: ['rejected'] } },
} as const;

/** Responses every write and submission route may give besides its success. */
export const writeResponses = {
  '4xx': problemSchema,
  '5xx': problemSchema,
} as const;

/** Accept's and reject's responses: `403` named, since an anonymous actor never moderates. */
export const moderationResponses = {
  403: {
    ...problemSchema,
    description: 'not_authorized: authorize or beforeWrite refused, or the actor is anonymous (an anonymous actor never accepts or rejects).',
  },
  ...writeResponses,
} as const;
