// The local backend's writes and submissions: the library's transact and
// merge, plus git plumbing for what the library has no call for (listing
// and deleting the submission branches, a merge base). Plumbing runs with
// the git dir named explicitly, an environment without GIT_* variables, and
// arguments that are only full object ids, the bound target's ref, or refs
// built from it and a validated id: nothing from a request reaches a git
// command line. See specs/api/http.md § The backend, § Submissions.

import { execFile } from 'node:child_process';

import {
  mergePatch,
  NotFoundError,
  PathTemplateError,
  RefError,
  TransactionError,
  ValidationError,
  type Repository,
  type Sheet,
  type Transaction,
  type ValidationIssue,
} from 'gitsheets';

import { ApiError } from '../errors.js';
import { compareCodePoints } from '../query.js';
import type { Actor, Change, ChangeFacts, CommitMeta, Submission, SubmissionDetail, WriteInput } from '../types.js';
import { isRecordPath } from '../write/envelope.js';
import { issuesDetail, withChange } from '../write/issues.js';

export const SUBMISSION_ID = /^[0-9a-f]{20}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Run git against `gitDir` with no inherited GIT_* variables. Arguments never come from a request. */
export function git(gitDir: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return new Promise((resolve, reject) => {
    execFile('git', ['--git-dir', gitDir, ...args], { env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function assertObjectId(id: string): string {
  if (!OBJECT_ID.test(id)) throw new ApiError('internal_error', `not an object id: ${JSON.stringify(id)}`);
  return id;
}

function plain(record: Record<string | symbol, unknown> | undefined | null): Record<string, unknown> | null {
  if (record === undefined || record === null) return null;
  return Object.fromEntries(Object.entries(record));
}

/** ISO 8601 in UTC, to the second, from git's date. */
function isoUtc(date: string): string {
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? date : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** A rendered path that would name something outside its sheet's root. */
function assertRenderedPath(sheet: string, path: string): void {
  if (!isRecordPath(path)) {
    throw new PathTemplateError(
      'path_invalid_chars',
      `${sheet}: the record's path renders to ${JSON.stringify(path)}, which has an empty, "." or ".." segment`,
    );
  }
}

/** What a submission branch holds, read back from git. */
interface Found extends Submission {
  /** The (sheet, record path) pairs of the submission commit's Subject-Type / Subject-Id trailers. */
  subjects: Array<{ sheet: string; path: string }>;
}

function strip(found: Found): Submission {
  const { subjects: _subjects, ...sub } = found;
  return sub;
}

function actorFrom(trailers: ReadonlyArray<{ key: string; value: string }>): Actor {
  const value = (key: string): string | undefined => trailers.find((t) => t.key === key)?.value;
  const slug = value('Actor-Slug');
  if (slug === undefined) return { kind: 'anonymous' };
  if (value('Actor-Kind') === 'agent') {
    const grantId = value('Grant-Id');
    return grantId === undefined ? { kind: 'agent', slug } : { kind: 'agent', slug, grantId };
  }
  return { kind: 'person', slug };
}

function issueKey(i: ValidationIssue, sheet: string): string {
  return [i.record ?? '', i.sheet ?? sheet, i.path.join('/'), i.value ?? ''].join('\u0000');
}

export interface SubmissionStore {
  inspect(commit: string, changes: Change[]): Promise<ChangeFacts[]>;
  write(input: WriteInput): Promise<{ commit: string | null }>;
  submit(input: WriteInput, id: string): Promise<{ submission: Submission | null; created: boolean }>;
  submissions(opts?: { page?: number; perPage?: number }): Promise<{ total: number; submissions: Submission[] }>;
  lookup(id: string): Promise<Submission | null>;
  submission(id: string): Promise<SubmissionDetail | null>;
  accept(id: string, commit: CommitMeta): Promise<{ commit: string }>;
  reject(id: string): Promise<void>;
}

/**
 * The write side of the local backend over `repo()`. `sheetsAt(commit)`
 * gives the sheets pinned at a commit or tree (cached by the caller).
 */
export function submissionStore(
  repo: () => Promise<Repository>,
  sheetsAt: (commit: string) => Promise<Record<string, Sheet>>,
): SubmissionStore {
  const target = async (): Promise<{ r: Repository; ref: string; short: string }> => {
    const r = await repo();
    if (r.branch === null) {
      throw new RefError('ref_not_found', 'The repository is bound to a detached HEAD: the API writes only to a branch.');
    }
    return { r, ref: `refs/heads/${r.branch}`, short: r.branch };
  };

  const prefixOf = (short: string): string => `refs/heads/gitsheets/submissions/${short}/`;

  const sheetOf = (sheets: Record<string, Sheet>, name: string): Sheet => {
    const s = Object.prototype.hasOwnProperty.call(sheets, name) ? sheets[name] : undefined;
    if (s === undefined) throw new ApiError('sheet_not_found', `No sheet named ${JSON.stringify(name)} at the target.`);
    return s;
  };

  /**
   * Apply the changes in an open transaction (validation and the library's
   * checks run here). A ValidationError names the change it came from.
   */
  const apply = async (tx: Transaction, input: WriteInput): Promise<void> => {
    for (const [index, c] of input.changes.entries()) {
      try {
        await applyOne(tx, input, c);
      } catch (err) {
        throw withChange(err, index);
      }
    }
  };

  const applyOne = async (tx: Transaction, input: WriteInput, c: Change): Promise<void> => {
    const s = await tx.sheet(c.sheet);
    let path: string;
    if (c.op === 'delete') {
      await s.delete(c.path);
      return;
    } else if (c.op === 'upsert') {
      path = (await s.upsert({ ...c.record })).path;
      assertRenderedPath(c.sheet, path);
    } else {
      const existing = await s.get(c.path);
      if (existing === undefined) throw new NotFoundError('record_not_found', `${c.sheet}: no record at ${c.path}`);
      const merged = mergePatch(plain(existing)!, c.patch) as Record<string, unknown>;
      path = (await s.upsert(merged, { allowMissingBody: true })).path;
      if (path !== c.path) {
        throw new ApiError('request_invalid', `${c.sheet}/${c.path}: the patch would move the record to ${path}; renames are not part of /v0.`);
      }
    }
    if (c.attachments !== undefined) {
      const map: Record<string, Uint8Array> = {};
      for (const [name, part] of Object.entries(c.attachments)) {
        const bytes = input.files.get(part);
        if (bytes === undefined) throw new ApiError('request_invalid', `The file part ${JSON.stringify(part)} is missing.`);
        map[name] = bytes;
      }
      await s.setAttachments(path, map);
    }
  };

  /** Read a submission branch back, or `null` when it is not one. */
  const find = async (id: string): Promise<Found | null> => {
    if (!SUBMISSION_ID.test(id)) return null;
    const { r, ref, short } = await target();
    const branch = `${prefixOf(short)}${id}`;
    const head = await r.resolveRef(branch);
    if (head === null) return null;
    return build(r, ref, id, branch, head);
  };

  const build = async (r: Repository, targetRef: string, id: string, branch: string, head: string): Promise<Found | null> => {
    const headCommit = await r.readCommit(assertObjectId(head));
    const tip = (await r.readCommit())?.hash ?? null;
    if (headCommit === null || tip === null || headCommit.parents.length === 0) return null;
    let base: string;
    try {
      base = (await git(r.gitDir, ['merge-base', assertObjectId(tip), assertObjectId(headCommit.parents[0]!)])).trim();
    } catch {
      return null; // unrelated histories
    }
    const after = (await git(r.gitDir, ['rev-list', '--reverse', '--first-parent', `${assertObjectId(base)}..${head}`]))
      .split('\n')
      .filter((l) => l !== '');
    const first = after[0];
    if (first === undefined) return null;
    const sub = first === head ? headCommit : await r.readCommit(first);
    if (sub === null) return null;
    const trailer = (key: string): string | undefined => sub.trailers.find((t) => t.key === key)?.value;
    if (trailer('Action') !== 'submission.create' || trailer('Submission-Id') !== id) return null;

    const subjects: Array<{ sheet: string; path: string }> = [];
    let sheet: string | undefined;
    for (const t of sub.trailers) {
      if (t.key === 'Subject-Type') sheet = t.value;
      else if (t.key === 'Subject-Id' && sheet !== undefined) {
        subjects.push({ sheet, path: t.value });
        sheet = undefined;
      }
    }
    const accepted = await r.isAncestor(head, tip);
    return {
      id,
      ref: branch,
      target: targetRef,
      status: accepted ? 'accepted' : 'open',
      commit: head,
      base,
      created: isoUtc(headCommit.author.date),
      subject: sub.subject,
      actor: actorFrom(sub.trailers),
      sheets: [...new Set(subjects.map((s) => s.sheet))].sort(compareCodePoints),
      subjects,
    };
  };

  /** What an accept of `head` would find against the target's tip now. */
  const check = async (
    head: string,
    sheetNames: string[],
  ): Promise<{ target: string; conflicts: Array<{ path: string; kind: string; field?: string }>; issues: ValidationIssue[] }> => {
    const { r, ref } = await target();
    const dry = await r.merge({ theirs: head, ours: ref, prefer: 'fail', commit: false, fastForward: false });
    const conflicts = dry.conflicts.map((c) => (c.field === undefined ? { path: c.path, kind: c.kind } : { path: c.path, kind: c.kind, field: c.field }));
    if (conflicts.length > 0 || dry.tree === null) return { target: dry.oursCommit, conflicts, issues: [] };

    // The merge's own reference pass (relative to the tip), then schema and
    // references on the merged tree, less what the tip already reports.
    const issues: ValidationIssue[] = [];
    const seen = new Set<string>();
    const add = (i: ValidationIssue, sheet: string): void => {
      const k = issueKey(i, sheet);
      if (!seen.has(k)) {
        seen.add(k);
        issues.push(i);
      }
    };
    for (const i of dry.issues) add(i, i.sheet ?? '');
    // Every issue names its sheet: checkRecords reports the record only.
    const merged = await sheetsAt(dry.tree);
    const atTip = await sheetsAt(dry.oursCommit);
    for (const name of sheetNames) {
      const m = Object.prototype.hasOwnProperty.call(merged, name) ? merged[name] : undefined;
      if (m === undefined) continue;
      const t = Object.prototype.hasOwnProperty.call(atTip, name) ? atTip[name] : undefined;
      const before = new Set((t === undefined ? [] : await t.checkRecords()).map((i) => issueKey(i, name)));
      for (const i of await m.checkRecords()) if (!before.has(issueKey(i, name))) add(i.sheet === undefined ? { ...i, sheet: name } : i, name);
    }
    return { target: dry.oursCommit, conflicts, issues };
  };

  const attachmentsOf = async (sheet: Sheet | undefined, path: string): Promise<Map<string, { hash: string; size: number }>> => {
    const out = new Map<string, { hash: string; size: number }>();
    if (sheet === undefined || (await sheet.get(path)) === undefined) return out;
    for await (const a of sheet.attachments(path)) out.set(a.name, { hash: a.blob.hash, size: a.blob.size });
    return out;
  };

  const attachmentChanges = async (baseSheet: Sheet | undefined, headSheet: Sheet | undefined, beforePath: string, path: string) => {
    const before = await attachmentsOf(baseSheet, beforePath);
    const after = await attachmentsOf(headSheet, path);
    const names = [...new Set([...before.keys(), ...after.keys()])].sort(compareCodePoints);
    const out: SubmissionDetail['changes'][number]['attachments'] = [];
    for (const name of names) {
      const b = before.get(name) ?? null;
      const a = after.get(name) ?? null;
      if (b !== null && a !== null && b.hash === a.hash) continue;
      out.push({ name, status: b === null ? 'added' : a === null ? 'deleted' : 'modified', before: b, after: a });
    }
    return out;
  };

  return {
    async inspect(commit, changes) {
      const sheets = await sheetsAt(commit);
      const facts: ChangeFacts[] = [];
      for (const c of changes) {
        const s = sheetOf(sheets, c.sheet);
        const config = await s.readConfig();
        const rollup = config.rollup !== undefined;
        if (c.op === 'upsert') {
          const path = await s.pathForRecord({ ...c.record });
          assertRenderedPath(c.sheet, path);
          facts.push({ sheet: c.sheet, path, exists: (await s.get(path)) !== undefined, rollup });
          continue;
        }
        const missing = (): NotFoundError => new NotFoundError('record_not_found', `${c.sheet}: no record at ${c.path}`);
        if (!isRecordPath(c.path)) throw missing();
        const existing = await s.get(c.path);
        if (existing === undefined) throw missing();
        if (c.op === 'patch') {
          const merged = mergePatch(plain(existing)!, c.patch) as Record<string, unknown>;
          const path = await s.pathForRecord(merged);
          if (path !== c.path) {
            throw new ApiError('request_invalid', `${c.sheet}/${c.path}: the patch would move the record to ${path}; renames are not part of /v0.`);
          }
        }
        facts.push({ sheet: c.sheet, path: c.path, exists: true, rollup });
      }
      return facts;
    },

    async write(input) {
      const { r } = await target();
      const res = await r.transact(
        {
          parent: input.target,
          branch: input.target,
          message: input.commit.message,
          trailers: input.commit.trailers,
          author: input.commit.author,
          committer: input.commit.committer,
        },
        async (tx) => {
          // The checks ran against input.parent; a target elsewhere now is a
          // writer outside this process (specs/api/http.md § Concurrency).
          if (tx.parentCommitHash !== input.parent) {
            throw new TransactionError('parent_moved', `the target ${input.target} moved from ${input.parent} to ${tx.parentCommitHash}`);
          }
          await apply(tx, input);
        },
      );
      return { commit: res.commitHash };
    },

    async submit(input, id) {
      if (!SUBMISSION_ID.test(id)) throw new ApiError('internal_error', `not a submission id: ${JSON.stringify(id)}`);
      const existing = await find(id);
      if (existing !== null) return { submission: strip(existing), created: false };
      const { r, short } = await target();
      const branch = `${prefixOf(short)}${id}`;
      const res = await r.transact(
        {
          parent: assertObjectId(input.parent),
          branch,
          message: input.commit.message,
          trailers: input.commit.trailers,
          author: input.commit.author,
          committer: input.commit.committer,
        },
        (tx) => apply(tx, input),
      );
      if (res.commitHash === null) return { submission: null, created: false };
      const made = await find(id);
      if (made === null) throw new ApiError('internal_error', `the submission ${id} was written but does not read back`);
      return { submission: strip(made), created: true };
    },

    async submissions(opts = {}) {
      const { r, ref, short } = await target();
      const prefix = prefixOf(short);
      const out = await git(r.gitDir, ['for-each-ref', '--format=%(refname)%00%(objectname)', prefix]);
      const open: Submission[] = [];
      for (const line of out.split('\n')) {
        if (line === '') continue;
        const [name, head] = line.split('\u0000') as [string, string];
        const id = name.slice(prefix.length);
        if (!name.startsWith(prefix) || !SUBMISSION_ID.test(id) || !OBJECT_ID.test(head)) continue;
        const found = await build(r, ref, id, name, head);
        if (found !== null && found.status === 'open') open.push(strip(found));
      }
      open.sort((a, b) => (a.created === b.created ? compareCodePoints(a.id, b.id) : a.created < b.created ? 1 : -1));
      const page = opts.page ?? 1;
      const perPage = opts.perPage ?? 100;
      return { total: open.length, submissions: open.slice((page - 1) * perPage, page * perPage) };
    },

    async lookup(id) {
      const found = await find(id);
      return found === null ? null : strip(found);
    },

    async submission(id) {
      const found = await find(id);
      if (found === null) return null;
      const headSheets = await sheetsAt(found.commit);
      const baseSheets = await sheetsAt(found.base);
      const changes: SubmissionDetail['changes'] = [];
      for (const name of found.sheets) {
        const head = Object.prototype.hasOwnProperty.call(headSheets, name) ? headSheets[name] : undefined;
        const base = Object.prototype.hasOwnProperty.call(baseSheets, name) ? baseSheets[name] : undefined;
        const listed: SubmissionDetail['changes'] = [];
        const seen = new Set<string>();
        if (head !== undefined) {
          for await (const d of head.diffFrom(found.base, { records: true })) {
            seen.add(d.path);
            listed.push({
              sheet: name,
              path: d.path,
              status: d.status,
              before: plain(d.src as Record<string, unknown> | undefined),
              after: plain(d.dst as Record<string, unknown> | undefined),
              attachments: await attachmentChanges(base, head, d.path, d.path),
            });
          }
        }
        // Records the commit names whose file did not change: attachments only.
        for (const s of found.subjects) {
          if (s.sheet !== name || seen.has(s.path)) continue;
          seen.add(s.path);
          const attachments = await attachmentChanges(base, head, s.path, s.path);
          if (attachments.length === 0) continue;
          const before = base === undefined ? null : plain(await base.get(s.path));
          const after = head === undefined ? null : plain(await head.get(s.path));
          listed.push({ sheet: name, path: s.path, status: before === null ? 'added' : 'modified', before, after, attachments });
        }
        listed.sort((a, b) => compareCodePoints(a.path, b.path));
        changes.push(...listed);
      }
      let detailCheck: SubmissionDetail['check'] = null;
      if (found.status === 'open') {
        const c = await check(found.commit, found.sheets);
        detailCheck = { target: c.target, ok: c.conflicts.length === 0 && c.issues.length === 0, conflicts: c.conflicts, issues: c.issues };
      }
      return { ...strip(found), changes, check: detailCheck };
    },

    async accept(id, commit) {
      const found = await find(id);
      if (found === null) throw new ApiError('submission_not_found', `No submission ${JSON.stringify(id)}.`);
      if (found.status !== 'open') throw new ApiError('submission_not_open', `The submission ${id} is ${found.status}.`);
      const c = await check(found.commit, found.sheets);
      if (c.conflicts.length > 0) {
        const detail = c.conflicts.map((x) => (x.field === undefined ? `${x.path} (${x.kind})` : `${x.path}: ${x.field}`)).join('; ');
        throw new ApiError('merge_conflict', `The submission conflicts with the target: ${detail}.`, { extra: { conflicts: c.conflicts } });
      }
      if (c.issues.length > 0) {
        const code = c.issues.some((i) => i.source === 'reference') ? 'reference_unresolved' : 'validation_failed';
        throw new ValidationError(code, issuesDetail(c.issues)!, { issues: c.issues });
      }
      const { r, ref } = await target();
      const merged = await r.merge({
        theirs: found.commit,
        ours: ref,
        prefer: 'fail',
        fastForward: false,
        message: commit.message,
        trailers: commit.trailers,
        author: commit.author,
        committer: commit.committer,
      });
      if (merged.outcome === 'conflict') {
        const conflicts = merged.conflicts.map((x) => (x.field === undefined ? { path: x.path, kind: x.kind } : { path: x.path, kind: x.kind, field: x.field }));
        throw new ApiError('merge_conflict', 'The submission conflicts with the target.', { extra: { conflicts } });
      }
      if (merged.outcome !== 'merged' || merged.commit === null) {
        throw new ApiError('submission_not_open', `The submission ${id} is already in the target (${merged.outcome}).`);
      }
      return { commit: merged.commit };
    },

    async reject(id) {
      const found = await find(id);
      if (found === null) throw new ApiError('submission_not_found', `No submission ${JSON.stringify(id)}.`);
      if (found.status !== 'open') throw new ApiError('submission_not_open', `The submission ${id} is ${found.status}.`);
      const { r } = await target();
      try {
        // Compare-and-swap on the head looked up: a branch moved since is kept.
        await r.withLock(() => git(r.gitDir, ['update-ref', '-d', found.ref, assertObjectId(found.commit)]));
      } catch {
        throw new ApiError('submission_not_open', `The submission ${id} changed while it was being rejected.`);
      }
    },
  };
}
