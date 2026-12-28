// The write and submission routes. See specs/api/http.md § Write semantics,
// § Submissions, § Attachments through the API, § Commit metadata and
// § Concurrency.

import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ConfigError, ValidationError } from 'gitsheets';

import { NO_STORE } from '../caching.js';
import { ApiError, problemFor, toJson } from '../errors.js';
import { typeOfName } from '../policy.js';
import { DEFAULT_PER_PAGE } from '../schemas/index.js';
import { NO_TARGET } from './read.js';
import {
  acceptBody,
  acceptResult,
  idParams,
  moderationResponses,
  rejectBody,
  rejectResult,
  submissionDetailBody,
  submissionsBody,
  submissionsQuery,
  submitHeaders,
  submitResult,
  writeResponses,
  writeResult,
} from '../schemas/write.js';
import type { Actor, AuthorizeTarget, Backend, BeforeWrite, Change, ChangeFacts, ChangeTarget, SheetListing, Submission, SubmissionDetail, WriteDraft } from '../types.js';
import type { WriteBody } from '../wire.js';
import { readWriteBody, writeKind, type FilePart } from '../write/body.js';
import { acceptCommit, queueOf, writeCommit, type Identity } from '../write/commit.js';
import { checkReviewBody, referencedParts, writeBodySchema } from '../write/envelope.js';
import { explainIssues, withChange } from '../write/issues.js';

export interface WriteDeps {
  backend: Backend;
  identity: Identity;
  maxBodyBytes: number;
  beforeWrite?: BeforeWrite | undefined;
  /** A 5xx `changesError`'s detail carries the error's message (§ Errors). */
  exposeErrors?: boolean;
}

/** Run the host's `beforeWrite` on a copy of the draft; any throw refuses the request (§ beforeWrite). */
async function runBeforeWrite(hook: BeforeWrite, request: FastifyRequest, draft: WriteDraft): Promise<void> {
  try {
    await hook(request, structuredClone(draft));
  } catch (err) {
    const status = (err as { status?: unknown } | null)?.status;
    const detail = err instanceof Error && err.message ? err.message : 'Refused by beforeWrite.';
    const ok = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 499;
    throw new ApiError('not_authorized', detail, ok ? { status } : {});
  }
}

/** A submission's changes as `beforeWrite` sees them, from its detail (§ beforeWrite). */
export function submissionChanges(detail: SubmissionDetail): ChangeTarget[] {
  return detail.changes.map((c) => {
    if (c.status === 'deleted') return { op: 'delete' as const, sheet: c.sheet, path: c.path, exists: true };
    return { op: 'upsert' as const, sheet: c.sheet, path: c.path, exists: c.status === 'modified' };
  });
}

/** The names `GET /v0/submissions?include=` knows. */
const SUBMISSIONS_INCLUDE = new Set(['changes']);

/**
 * `include` as one set: comma-separated, repeatable. An empty or unknown
 * name is refused, never ignored (§ GET /v0/submissions).
 */
export function submissionsInclude(values: readonly string[] | undefined): Set<string> {
  const names = new Set<string>();
  for (const value of values ?? []) {
    for (const name of value.split(',')) {
      if (!SUBMISSIONS_INCLUDE.has(name)) {
        throw new ApiError(
          'request_invalid',
          name === ''
            ? 'include: an empty name; give changes, comma-separated.'
            : `include: unknown name ${JSON.stringify(name)}; the one name known is changes.`,
        );
      }
      names.add(name);
    }
  }
  return names;
}

/** What runs between resolving a write's records and touching its files: the host's hook, if any. */
type CheckChanges = (changes: ChangeTarget[]) => Promise<void>;

const ID_RE = /^[0-9a-f]{20}$/;

/** What the submission routes name: the id as the route's parameter holds it. */
const submissionTarget = (request: FastifyRequest): AuthorizeTarget => ({ submission: (request.params as { id: string }).id });

/** A submission id: from the actor and the Idempotency-Key when there is one, else random. */
export function submissionId(actor: Actor, key: string | undefined): string {
  if (key === undefined) return randomBytes(10).toString('hex');
  const material = `${actor.kind}\n${actor.slug ?? ''}\n${actor.grantId ?? ''}\n${key}`;
  return createHash('sha256').update(material).digest('hex').slice(0, 20);
}

function sendJson(reply: FastifyReply, status: number, body: unknown, commit?: string | null): FastifyReply {
  void reply.header('Cache-Control', NO_STORE);
  if (typeof commit === 'string') void reply.header('Gitsheets-Commit', commit);
  return reply.code(status).type('application/json; charset=utf-8').send(toJson(body));
}

function sheetNotWritable(detail: string): ApiError {
  return new ApiError('sheet_not_writable', detail);
}

/** The library's refusal, so the code, status and issue shape are its own. */
function typeRefused(record: string, name: string, message: string): ValidationError {
  return new ValidationError('attachment_type_refused', `${record}: ${message}`, {
    issues: [{ path: [name], message, source: 'attachment', code: 'types', record }],
  });
}

function tooLargeAsSent(record: string, name: string, size: number, maxSize: number): ValidationError {
  const message = `${name}: ${size} bytes is over maxSize ${maxSize}`;
  return new ValidationError('attachment_too_large', `${record}: ${message}`, {
    issues: [{ path: [name], message, source: 'attachment', code: 'maxSize', record }],
  });
}

/** Every part sent is referenced once, and every referenced part was sent. */
function checkParts(body: WriteBody, files: Map<string, FilePart>): void {
  const refs = referencedParts(body);
  for (const part of files.keys()) {
    if (!refs.has(part)) throw new ApiError('request_invalid', `The file part ${JSON.stringify(part)} is not referenced by any change.`);
  }
  for (const part of refs.keys()) {
    if (!files.has(part)) throw new ApiError('request_invalid', `The file part ${JSON.stringify(part)} is referenced but was not sent.`);
  }
}

/** A listing by name, or `sheet_not_found`. */
function listingOf(listings: SheetListing[], name: string): SheetListing {
  const l = listings.find((s) => s.name === name);
  if (l === undefined) throw new ApiError('sheet_not_found', `No sheet named ${JSON.stringify(name)} at the target.`);
  return l;
}

interface Prepared {
  tip: string;
  target: string;
  /** The body's changes, each record completed with the ids `inspect` generated for it. */
  changes: Change[];
  facts: ChangeFacts[];
  actions: Array<'create' | 'update' | 'delete'>;
  files: Map<string, Uint8Array>;
}

export async function writeRoutes(app: FastifyInstance, deps: WriteDeps): Promise<void> {
  const { backend, identity, maxBodyBytes, beforeWrite } = deps;
  const expose = deps.exposeErrors === true;
  const queue = queueOf(backend);

  /** Per file part, how much to keep: the maxSize of its sheet's policy at the current tip, else nothing. */
  const caps = async (body: WriteBody): Promise<(part: string) => number> => {
    const refs = referencedParts(body);
    const tip = (await backend.resolve()).commit;
    const listings = tip === null ? [] : await backend.sheets(tip);
    return (part) => {
      const ref = refs.get(part);
      if (ref === undefined) return 0;
      const l = listings.find((s) => s.name === ref.sheet);
      const policy = l !== undefined && 'policy' in l && l.policy !== undefined ? l.policy.attachments : null;
      return policy === null ? 0 : policy.maxSize;
    };
  };

  /**
   * Shape is checked; now policy, then attachments, against the target's tip,
   * in the order of specs/api/http.md § Validation before any git write.
   */
  const prepare = async (
    mode: 'direct' | 'submission',
    body: WriteBody,
    files: Map<string, FilePart>,
    actor: Actor,
    checkChanges: CheckChanges,
  ): Promise<Prepared> => {
    const resolved = await backend.resolve();
    const tip = resolved.commit;
    if (tip === null) {
      throw new ApiError('sheet_not_found', `The target ${resolved.ref} has no commits yet, so it has no sheets.`);
    }
    const listings = await backend.sheets(tip);

    // 1. Each sheet exists and its [gitsheet.submissions] takes this route.
    const policies = body.changes.map((c) => {
      const l = listingOf(listings, c.sheet);
      if (l.error !== undefined) {
        // A config that does not open, or a malformed [gitsheet.submissions]: the sheet is unwritable.
        throw new ConfigError('config_invalid', `${c.sheet}: ${l.error.message}`);
      }
      const submissions = l.policy.submissions;
      if (submissions === null) {
        throw sheetNotWritable(`The sheet ${JSON.stringify(c.sheet)} has no [gitsheet.submissions] table: the API cannot write it.`);
      }
      if (submissions.mode !== mode) {
        const route = submissions.mode === 'direct' ? 'POST /v0/records' : 'POST /v0/submissions';
        throw sheetNotWritable(`The sheet ${JSON.stringify(c.sheet)} takes writes in ${submissions.mode} mode, through ${route}.`);
      }
      return l.policy;
    });

    // 2. The record facts at the tip, then each action against `allow`.
    const facts = await backend.inspect(tip, body.changes);
    const seen = new Set<string>();
    const actions = body.changes.map((c, i) => {
      const f = facts[i]!;
      const key = `${c.sheet}\u0000${f.path}`;
      if (seen.has(key)) throw new ApiError('request_invalid', `Two changes name the record ${c.sheet}/${f.path}.`);
      seen.add(key);
      if (f.rollup) throw sheetNotWritable(`The sheet ${JSON.stringify(c.sheet)} is a rollup sheet: the API never writes it.`);
      const action: 'create' | 'update' | 'delete' = c.op === 'delete' ? 'delete' : c.op === 'upsert' && !f.exists ? 'create' : 'update';
      if (!policies[i]!.submissions!.allow.includes(action)) {
        throw sheetNotWritable(`The sheet ${JSON.stringify(c.sheet)} does not allow ${action} through the API.`);
      }
      return action;
    });

    // 3. A direct write needs a signed-in actor.
    if (mode === 'direct' && actor.kind === 'anonymous') {
      throw new ApiError('not_authorized', 'A direct write needs a signed-in actor (a person or an agent).');
    }

    // 4. The host's beforeWrite, with the records resolved at this tip.
    await checkChanges(body.changes.map((c, i) => ({ op: c.op, sheet: c.sheet, path: facts[i]!.path, exists: facts[i]!.exists })));

    // 5. Attachments: the API's own checks. The library checks type, size,
    //    signature, structure and count at setAttachments, and strips each
    //    file's metadata as it stores it (specs/behaviors/attachments.md
    //    § Metadata stripping); the bytes go to it as sent.
    const out = new Map<string, Uint8Array>();
    const paths = facts.map((f) => f.path);
    for (const [i, c] of body.changes.entries()) {
      if (c.op === 'delete' || c.attachments === undefined) continue;
      const record = facts[i]!.path;
      const policy = policies[i]!.attachments;
      try {
        for (const [name, partName] of Object.entries(c.attachments)) {
          if (policy === null) {
            throw typeRefused(record, name, `${name}: the sheet ${c.sheet} has no [gitsheet.attachments] policy, so the API accepts no files on it`);
          }
          const part = files.get(partName)!;
          const type = typeOfName(name);
          if (type === null || !policy.types.includes(type)) {
            throw typeRefused(record, name, `${name}: its extension gives no type allowed here (allowed: ${policy.types.join(', ')})`);
          }
          if (part.contentType !== type) {
            throw typeRefused(record, name, `${name}: the part's Content-Type ${part.contentType || '(none)'} is not ${type}, the type its extension gives`);
          }
          if (part.bytes === null || part.size > policy.maxSize) throw tooLargeAsSent(record, name, part.size, policy.maxSize);
          out.set(partName, part.bytes);
        }
      } catch (err) {
        // The refusal names its change, sheet and record (§ Validation issues).
        throw explainIssues(withChange(err, i), body.changes, paths);
      }
    }
    const changes = body.changes.map((c, i) => {
      const generated = facts[i]!.generated;
      return c.op === 'upsert' && generated !== undefined ? { ...c, record: { ...c.record, ...generated } } : c;
    });
    return { tip, target: resolved.ref, changes, facts, actions, files: out };
  };

  /** Run `attempt` once more when an out-of-process writer moved the target (`parent_moved`). */
  const retryOnce = async <T>(attempt: () => Promise<T>): Promise<T> => {
    try {
      return await attempt();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'parent_moved') throw err;
      return attempt();
    }
  };

  const readBody = async (request: FastifyRequest, reply: FastifyReply) => {
    const { body, files } = await readWriteBody(request, reply, { maxBodyBytes, caps });
    checkParts(body, files);
    return { body, files };
  };

  /** The hook for a write or a submission, over its checked envelope and its files described. */
  const changesCheck = (
    request: FastifyRequest,
    draft: Omit<WriteDraft, 'changes' | 'files'>,
    files: Map<string, FilePart>,
  ): CheckChanges => {
    if (beforeWrite === undefined) return async () => {};
    const described = [...files].map(([part, f]) => ({ part, contentType: f.contentType, size: f.size }));
    return (changes) => runBeforeWrite(beforeWrite, request, { ...draft, changes, files: described });
  };

  /** The hook for an accept or a reject, over the submission's changes as its detail lists them. */
  const reviewCheck = async (request: FastifyRequest, action: 'accept' | 'reject', actor: Actor, sub: Submission): Promise<void> => {
    if (beforeWrite === undefined) return;
    const detail = await backend.submission(sub.id);
    if (detail === null) throw new ApiError('submission_not_found', `No submission ${JSON.stringify(sub.id)}.`);
    await runBeforeWrite(beforeWrite, request, { action, actor, changes: submissionChanges(detail), submission: sub });
  };

  const writeDoc = (summary: string) => ({
    gitsheetsBody: {
      schema: writeBodySchema,
      description: `${summary}. As application/json, or as multipart/form-data with this object in a first part named "changes" and one part per file.`,
    },
  });

  app.post(
    '/v0/records',
    {
      bodyLimit: maxBodyBytes,
      config: { gitsheetsAction: 'write', gitsheetsTarget: NO_TARGET, ...writeDoc('The write') },
      schema: { summary: 'Write records: one commit on the target', response: { 200: writeResult, 201: writeResult, ...writeResponses } },
    },
    async (request, reply) => {
      const actor = request.gitsheetsActor!;
      const { body, files } = await readBody(request, reply);
      const check = changesCheck(request, { action: 'write', actor, body }, files);
      const result = await queue.run(() =>
        retryOnce(async () => {
          const p = await prepare('direct', body, files, actor, check);
          const paths = p.facts.map((f) => f.path);
          const commit = writeCommit({ action: 'record.write', actor, identity, message: body.message, changes: body.changes, paths });
          const written = await backend
            .write({ target: p.target, parent: p.tip, changes: p.changes, files: p.files, commit }, actor)
            .catch((err: unknown) => Promise.reject(explainIssues(err, body.changes, paths)));
          return {
            commit: written.commit,
            ref: p.target,
            changes: p.facts.map((f, i) => ({
              sheet: f.sheet,
              path: f.path,
              action: p.actions[i]!,
              ...(f.generated !== undefined ? { generated: f.generated } : {}),
            })),
          };
        }),
      );
      return sendJson(reply, result.commit === null ? 200 : 201, result, result.commit);
    },
  );

  app.post<{ Headers: { 'idempotency-key'?: string } }>(
    '/v0/submissions',
    {
      bodyLimit: maxBodyBytes,
      config: { gitsheetsAction: 'submit', gitsheetsTarget: NO_TARGET, ...writeDoc('The proposed write') },
      schema: {
        summary: 'Propose a write: one commit on a new submission branch',
        headers: submitHeaders,
        response: { 200: submitResult, 201: submitResult, ...writeResponses },
      },
    },
    async (request, reply) => {
      const actor = request.gitsheetsActor!;
      const key = request.headers['idempotency-key'];
      const id = submissionId(actor, key);
      const { body, files } = await readBody(request, reply);
      const check = changesCheck(request, { action: 'submit', actor, body, idempotencyKey: key ?? null }, files);
      const { submission, created } = await queue.run(async () => {
        if (key !== undefined) {
          // The key names the submission, whatever this body holds.
          const existing = await backend.lookup(id);
          if (existing !== null) return { submission: existing, created: false };
        }
        return retryOnce(async () => {
          const p = await prepare('submission', body, files, actor, check);
          const paths = p.facts.map((f) => f.path);
          const commit = writeCommit({
            action: 'submission.create',
            actor,
            identity,
            message: body.message,
            changes: body.changes,
            paths,
            submissionId: id,
          });
          return backend
            .submit({ target: p.target, parent: p.tip, changes: p.changes, files: p.files, commit }, actor, id)
            .catch((err: unknown) => Promise.reject(explainIssues(err, body.changes, paths)));
        });
      });
      return sendJson(reply, created ? 201 : 200, { submission }, submission?.commit ?? null);
    },
  );

  app.get<{ Querystring: { page?: number; perPage?: number; include?: string[] } }>(
    '/v0/submissions',
    {
      config: { gitsheetsAction: 'read', gitsheetsTarget: NO_TARGET },
      schema: { summary: 'List the open submissions, newest first', querystring: submissionsQuery, response: { 200: submissionsBody, ...writeResponses } },
    },
    async (request, reply) => {
      const page = request.query.page ?? 1;
      const perPage = request.query.perPage ?? DEFAULT_PER_PAGE;
      const include = submissionsInclude(request.query.include);
      const target = (await backend.resolve()).ref;
      if (!include.has('changes')) {
        const { total, submissions } = await backend.submissions({ page, perPage });
        return sendJson(reply, 200, { target, total, submissions });
      }
      const { total, submissions } = await backend.submissions({ page, perPage, changes: true });
      const log = (err: unknown, message: string): void => request.log.error({ err }, message);
      // Each submission carries its changes or null with the problem; never a silent 200 without them.
      const listed = submissions.map(({ changes, changesError, ...sub }) => {
        if (Array.isArray(changes)) return { ...sub, changes };
        const err =
          changes === null && changesError !== undefined
            ? changesError
            : new ApiError('internal_error', `The backend listed the submission ${sub.id} without its changes, though they were asked.`);
        return { ...sub, changes: null, changesError: problemFor(err, expose, log) };
      });
      return sendJson(reply, 200, { target, total, submissions: listed });
    },
  );

  const findOpen = async (id: string): Promise<Submission> => {
    const sub = ID_RE.test(id) ? await backend.lookup(id) : null;
    if (sub === null) throw new ApiError('submission_not_found', `No submission ${JSON.stringify(id)}.`);
    if (sub.status !== 'open') throw new ApiError('submission_not_open', `The submission ${id} is ${sub.status}.`);
    return sub;
  };

  app.get<{ Params: { id: string } }>(
    '/v0/submissions/:id',
    {
      config: { gitsheetsAction: 'read', gitsheetsTarget: submissionTarget },
      schema: { summary: 'One submission, with what review needs', params: idParams, response: { 200: submissionDetailBody, ...writeResponses } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const detail = ID_RE.test(id) ? await backend.submission(id) : null;
      if (detail === null) throw new ApiError('submission_not_found', `No submission ${JSON.stringify(id)}.`);
      return sendJson(reply, 200, detail, detail.commit);
    },
  );

  const reviewBody = (request: FastifyRequest, key: 'message' | 'reason'): string | undefined => {
    if (request.isMultipart()) {
      throw new ApiError('media_type_unsupported', `The body is optional, and application/json when given: { "${key}": "…" }.`);
    }
    if (request.body !== undefined && request.body !== null) writeKind(request);
    return checkReviewBody(request.body, key);
  };

  app.post<{ Params: { id: string } }>(
    '/v0/submissions/:id/accept',
    {
      config: { gitsheetsAction: 'accept', gitsheetsTarget: submissionTarget, gitsheetsBody: { schema: acceptBody, description: 'Optional.' } },
      schema: { summary: 'Accept a submission: a merge commit on the target', params: idParams, response: { 200: acceptResult, ...moderationResponses } },
    },
    async (request, reply) => {
      const actor = request.gitsheetsActor!;
      const { id } = request.params;
      const message = reviewBody(request, 'message');
      const result = await queue.run(async () => {
        const sub = await findOpen(id);
        await reviewCheck(request, 'accept', actor, sub);
        const commit = acceptCommit({ actor, identity, message, id, subject: sub.subject });
        const merged = await backend.accept(id, actor, commit);
        const target = (await backend.resolve()).ref;
        return { id, status: 'accepted' as const, commit: merged.commit, target };
      });
      return sendJson(reply, 200, result, result.commit);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v0/submissions/:id/reject',
    {
      config: { gitsheetsAction: 'reject', gitsheetsTarget: submissionTarget, gitsheetsBody: { schema: rejectBody, description: 'Optional.' } },
      schema: { summary: 'Reject a submission: its branch is deleted', params: idParams, response: { 200: rejectResult, ...moderationResponses } },
    },
    async (request, reply) => {
      const actor = request.gitsheetsActor!;
      const { id } = request.params;
      const reason = reviewBody(request, 'reason');
      await queue.run(async () => {
        const sub = await findOpen(id);
        await reviewCheck(request, 'reject', actor, sub);
        await backend.reject(id, actor, reason);
      });
      return sendJson(reply, 200, { id, status: 'rejected' });
    },
  );
}
