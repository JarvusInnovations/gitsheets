// The commit metadata the plugin composes for every write; the backend
// writes it unchanged. And the write queue. See specs/api/http.md § Commit
// metadata and § Concurrency.

import type { Actor, Change, CommitMeta } from '../types.js';

export type Person = { name: string; email: string };

export interface Identity {
  noreplyHost: string;
  committer: Person;
}

export const DEFAULT_NOREPLY_HOST = 'noreply.invalid';

export function identityOf(opts: { noreplyHost?: string; committer?: Person } | undefined): Identity {
  const noreplyHost = opts?.noreplyHost ?? DEFAULT_NOREPLY_HOST;
  return {
    noreplyHost,
    committer: opts?.committer ?? { name: 'gitsheets-api', email: `gitsheets-api@${noreplyHost}` },
  };
}

/** The author rule: a person or agent by slug at the no-reply host; every anonymous writer shares one author. */
export function authorOf(actor: Actor, identity: Identity): Person {
  if (actor.kind === 'anonymous' || actor.slug === undefined) {
    return { name: 'Anonymous', email: `anonymous@${identity.noreplyHost}` };
  }
  return { name: actor.slug, email: `${actor.slug}@${identity.noreplyHost}` };
}

/** `Actor-Slug`, `Actor-Kind`, `Grant-Id`, in the spec's order. */
function actorTrailers(actor: Actor): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  if (actor.kind !== 'anonymous' && actor.slug !== undefined) out.push({ key: 'Actor-Slug', value: actor.slug });
  if (actor.kind === 'agent') {
    out.push({ key: 'Actor-Kind', value: 'agent' });
    if (actor.grantId !== undefined) out.push({ key: 'Grant-Id', value: actor.grantId });
  }
  return out;
}

/** The subject a write gets without a message. */
export function defaultSubject(changes: Change[], paths: string[]): string {
  if (changes.length === 1) return `${changes[0]!.op} ${changes[0]!.sheet}/${paths[0]}`;
  const sheets = [...new Set(changes.map((c) => c.sheet))];
  return `${changes.length} changes to ${sheets.join(', ')}`;
}

/** A direct write's or a submission's commit. */
export function writeCommit(opts: {
  action: 'record.write' | 'submission.create';
  actor: Actor;
  identity: Identity;
  message: string | undefined;
  changes: Change[];
  paths: string[];
  submissionId?: string;
}): CommitMeta {
  const trailers = [{ key: 'Action', value: opts.action }, ...actorTrailers(opts.actor)];
  opts.changes.forEach((c, i) => {
    trailers.push({ key: 'Subject-Type', value: c.sheet }, { key: 'Subject-Id', value: opts.paths[i]! });
  });
  if (opts.submissionId !== undefined) trailers.push({ key: 'Submission-Id', value: opts.submissionId });
  return {
    message: opts.message ?? defaultSubject(opts.changes, opts.paths),
    author: authorOf(opts.actor, opts.identity),
    committer: opts.identity.committer,
    trailers,
  };
}

/** An accept's merge commit. */
export function acceptCommit(opts: { actor: Actor; identity: Identity; message: string | undefined; id: string; subject: string }): CommitMeta {
  return {
    message: opts.message ?? `Accept submission ${opts.id}: ${opts.subject}`,
    author: authorOf(opts.actor, opts.identity),
    committer: opts.identity.committer,
    trailers: [{ key: 'Action', value: 'submission.accept' }, ...actorTrailers(opts.actor), { key: 'Submission-Id', value: opts.id }],
  };
}

/**
 * A FIFO queue: each task runs alone, in arrival order. Direct writes,
 * submission creates, accepts and rejects of one backend share one queue;
 * reads never queue.
 */
export class WriteQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

const queues = new WeakMap<object, WriteQueue>();

/** The one queue of a backend, shared by every registration over it. */
export function queueOf(backend: object): WriteQueue {
  let q = queues.get(backend);
  if (q === undefined) {
    q = new WriteQueue();
    queues.set(backend, q);
  }
  return q;
}
