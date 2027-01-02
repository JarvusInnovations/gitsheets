// Cross-binding parity helper: drives the *Node* (napi) binding over the same
// gitsheets-core, so the Python parity suite can prove byte-identical output.
//
// Usage: node _node_writer.mjs <op> [arg...]
//   record-write <fixture>            → { treeHash, blobHashes }
//   commit <gitDir>                   → { commitHash, treeHash, refName }
//   comparator <rule> <aJson> <bJson> → { result }
//   render <template> <recordJson> → { core, host } — the path the napi core
//     renders, and the one the gitsheets package's exported `Template` (a
//     core wrapper) renders when packages/gitsheets/dist is built (else host: null).
//     String values under a `$date` key ({"$date": iso}) become JS Dates.
//   contract-hash <kind> <input>      → { hash } — kind: data|json|toml
//   verify-contract <gitDir> <docJson> [mode]
//     → { ok: true, report } | { ok: false, code, contract, issues }
//     Verifies the 'people' sheet (config at .gitsheets/people.toml, root '.',
//     no prefix) at HEAD — the same shared fixture the Python side builds via
//     test_cross_binding.py, so the two bindings' reports can be diffed.
//   aggregate <gitDir> <treeHash>   → { toml } — recordAggregate over the
//     'ledger' fixture test_aggregate.py wrote, result serialized canonically.
//   commit-rollups <gitDir>          → { commitHash, treeHash } — upserts the
//     rollup ledger (test_rollups.py) in one transaction; the core's rollup
//     pass commits the rollup records alongside.
//   rollup-query <gitDir> <rev> <sheet> [stale] → { rows: [{ path, toml }] }
//   repeated-trailers <gitDir> → { commitHash } — an empty commit on main
//     whose trailers repeat keys (REPEATED_TRAILERS).
//   checks-and-ids <gitDir> → { paths, commitHash, treeHash, issues } — four
//     creates on the 'ledger' sheet of test_checks_and_ids.py with a fixed
//     clock and entropy, and the issues of one record failing its checks.
//   merge-no-ff <gitDir> → { outcome, commit } — merges `import` into main
//     with fastForward false and REPEATED_TRAILERS.
//   strip-attachment <gitDir> <hex> → { hash, size, commitHash, treeHash } —
//     a record + a JPEG on the 'users' sheet, whose policy strips metadata.
//   bind <gitDir> [optsJson] → { ok, gitDir, branch, submodule } | { ok: false,
//     name, code } — openRepo's binding resolution (packages/gitsheets/dist;
//     { skipped: true } when it isn't built).
//
// The binding.cjs path comes from $GITSHEETS_NAPI_BINDING. Fixtures are authored
// here as native JS values (the whole point: the same logical data, expressed in
// each host's native types, must serialize to identical bytes via the core).

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const binding = require(process.env.GITSHEETS_NAPI_BINDING);

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Shared with test_cross_binding.py (REPEATED_TRAILERS there).
const REPEATED_TRAILERS = [
  ['Action', 'record.write'],
  ['Subject-Type', 'people'],
  ['Subject-Id', 'jane'],
  ['Subject-Type', 'events'],
  ['Subject-Id', '2026/meetup'],
];

// Fixtures shared with the Python side (test_cross_binding.py builds the same
// logical records in Python natives). Keep the two in lockstep.
const FIXTURES = {
  basic: { email: 'jane@x.org', slug: 'jane', tags: ['a', 'b'], age: 30 },
  // int vs float fidelity + a datetime instant (the same UTC instant the Python
  // side constructs as datetime(2026, 6, 26, 12, 0, 0, tzinfo=utc)).
  typed: {
    slug: 'jane',
    count: 7, // integral number → core Integer
    ratio: 1.5, // → core Float
    when: new Date(Date.UTC(2026, 5, 26, 12, 0, 0)),
  },
  // Nullish keys (cleared optionals) are DROPPED at the marshal boundary in
  // every binding — the record serializes as if the keys were never set
  // (specs/behaviors/normalization.md "Null / undefined handling", #232). The
  // Python side mirrors this with None values (and simply never sets the
  // `undefined` one); both must land on the same bytes.
  nullish: {
    slug: 'jane',
    middleName: null,
    bio: undefined,
    contact: { email: 'jane@x.org', phone: null },
    roles: [{ title: 'chair', until: null }],
  },
  whole_floats: { slug: 'jane', lat: 0.0, lon: -75.0, zero: -0.0, big: 1e20, list: [1.0, 2.5] },
};

// The aggregate spec shared with test_aggregate.py (AGGREGATE_SPEC there).
const AGGREGATE_SPEC = {
  n: { count: true },
  total: { sum: 'amountCents' },
  rate: { sum: 'rate' },
  meanRate: { avg: 'rate' },
  lo: { min: 'amountCents' },
  latest: { max: 'postedAt' },
  firstId: { min: 'id' },
  statuses: { distinct: 'status' },
  byStatus: { count: true, groupBy: 'status' },
  rateByStatus: { sum: 'rate', groupBy: 'status' },
  posted: { sum: 'amountCents', where: { status: 'posted' } },
  // A `__proto__` group key must survive the JS object conversion.
  byTag: { count: true, groupBy: 'tag' },
  idsByTag: { reduce: 'acc.push(record.id); return acc;', initial: [], groupBy: 'tag' },
  order: { reduce: 'return acc + record.id;', initial: '' },
  stats: {
    reduce: 'acc.n += 1; acc.cents += record.amountCents; acc.ids.push(record.id); return acc;',
    initial: { n: 0, cents: 0, ids: [] },
    finalize: 'return { mean: acc.cents / acc.n, ids: acc.ids, third: 1 / 3 };',
  },
};

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}

// The rollup fixture shared with test_rollups.py (LEDGER there) — keep the
// two in lockstep. Floats exercise the canonical-order fold.
const ROLLUP_LEDGER = [
  { id: 'a', postedAt: new Date(Date.UTC(2026, 0, 5)), status: 'posted', amountCents: 1000, rate: 0.1 },
  { id: 'b', postedAt: new Date(Date.UTC(2026, 0, 20)), status: 'posted', amountCents: 2500, rate: 0.2 },
  { id: 'c', postedAt: new Date(Date.UTC(2026, 1, 10)), status: 'pending', amountCents: -500, rate: 0.3 },
  { id: 'k-1', postedAt: new Date(Date.UTC(2026, 1, 11)), status: 'void', amountCents: 7, rate: 0.7 },
  { id: 'k', postedAt: new Date(Date.UTC(2026, 1, 12)), status: 'posted', amountCents: 99, rate: 9.5 },
];

const [op, ...args] = process.argv.slice(2);

if (op === 'record-write') {
  const record = FIXTURES[args[0]];
  const res = binding.recordWrite(args[1], EMPTY_TREE, 'people', ['jane'], [record]);
  out({ treeHash: res.treeHash, blobHashes: res.blobHashes });
} else if (op === 'commit') {
  const gitDir = args[0];
  const opts = {
    parent: undefined,
    branch: 'refs/heads/main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    committer: undefined,
    message: 'people: add jane',
    trailers: [{ key: 'Action', value: 'person.create' }],
    timeSeconds: 1_700_000_000,
    offsetMinutes: -300,
  };
  const tx = binding.CoreTransaction.begin(gitDir, opts);
  try {
    tx.openSheet('people', '.gitsheets/people.toml', '.', '');
    tx.prepareUpsert('people', { slug: 'jane', email: 'jane@x.org' });
    tx.stageUpsert('people');
    const r = tx.finalize();
    out({ commitHash: r.commitHash, treeHash: r.treeHash, refName: r.refName });
  } catch (err) {
    tx.discard();
    throw err;
  }
} else if (op === 'commit-attachment') {
  // A record upsert + an attachment staged in the SAME transaction/commit. The
  // attachment bytes are shared with the Python side (fixed binary content), so
  // the resulting tree + commit must be byte-identical across bindings.
  const gitDir = args[0];
  const attachBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x2a]);
  const opts = {
    parent: undefined,
    branch: 'refs/heads/main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    committer: undefined,
    message: 'people: add jane + avatar',
    trailers: [{ key: 'Action', value: 'person.create' }],
    timeSeconds: 1_700_000_000,
    offsetMinutes: -300,
  };
  const tx = binding.CoreTransaction.begin(gitDir, opts);
  try {
    tx.openSheet('people', '.gitsheets/people.toml', '.', '');
    tx.prepareUpsert('people', { slug: 'jane', email: 'jane@x.org' });
    tx.stageUpsert('people');
    const hash = binding.writeBlob(gitDir, attachBytes);
    tx.setAttachment('people', 'jane', 'avatar.bin', hash);
    const r = tx.finalize();
    out({ commitHash: r.commitHash, treeHash: r.treeHash, blobHash: hash });
  } catch (err) {
    tx.discard();
    throw err;
  }
} else if (op === 'strip-attachment') {
  // A record + one JPEG attachment on the 'users' sheet, whose policy strips
  // metadata (test_cross_binding.py builds the repo and the same bytes): the
  // stored blob and the commit must match Python's byte for byte.
  const [gitDir, hex] = args;
  const tx = binding.CoreTransaction.begin(gitDir, {
    parent: undefined,
    branch: 'refs/heads/main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    committer: undefined,
    message: 'users: jane + photo',
    trailers: undefined,
    timeSeconds: 1_700_000_000,
    offsetMinutes: 0,
  });
  try {
    tx.openSheet('users', '.gitsheets/users.toml', '.', '');
    tx.prepareUpsert('users', { slug: 'jane' });
    tx.stageUpsert('users');
    const stored = tx.setAttachment('users', 'jane', 'photo.jpg', binding.writeBlob(gitDir, Buffer.from(hex, 'hex')));
    const r = tx.finalize();
    out({ hash: stored.hash, size: stored.size, commitHash: r.commitHash, treeHash: r.treeHash });
  } catch (err) {
    tx.discard();
    throw err;
  }
} else if (op === 'commit-shape') {
  // An empty commit with an additional parent, then a replacement of it with
  // new trailers (specs/behaviors/transactions.md "Additional parents" /
  // "Replacing the tip" / "Empty commits"). Mirrored in test_cross_binding.py.
  const [gitDir, extra] = args;
  const base = {
    branch: 'refs/heads/main',
    author: { name: 'Loop', email: 'loop@x.org' },
    timeSeconds: 1_700_000_000,
    offsetMinutes: -300,
  };
  const first = binding.CoreTransaction.begin(gitDir, {
    ...base,
    message: 'cycle 1',
    trailers: [{ key: 'State', value: '0' }],
    alsoParents: [extra],
    allowEmpty: true,
  }).finalize();
  const second = binding.CoreTransaction.begin(gitDir, {
    ...base,
    message: 'cycle 1',
    trailers: [{ key: 'State', value: '1' }],
    replace: first.commitHash,
    allowEmpty: true,
  }).finalize();
  out({ first: first.commitHash, second: second.commitHash, replaced: second.replacedCommitHash });
} else if (op === 'repeated-trailers') {
  // An empty commit whose trailers repeat keys, in order
  // (specs/behaviors/transactions.md "Repeated keys and order"). Mirrored in
  // test_cross_binding.py.
  const [gitDir] = args;
  const r = binding.CoreTransaction.begin(gitDir, {
    branch: 'refs/heads/main',
    author: { name: 'Loop', email: 'loop@x.org' },
    timeSeconds: 1_700_000_000,
    offsetMinutes: -300,
    message: 'two changes',
    trailers: REPEATED_TRAILERS.map(([key, value]) => ({ key, value })),
    allowEmpty: true,
  }).finalize();
  out({ commitHash: r.commitHash });
} else if (op === 'merge-no-ff') {
  // A refused fast-forward with repeated trailers (specs/behaviors/merge.md
  // "Merge commits"). Mirrored in test_cross_binding.py.
  const [gitDir] = args;
  const r = binding.mergeSheets(gitDir, {
    ours: 'refs/heads/main',
    theirs: 'import',
    fastForward: false,
    message: 'Accept submission 3f9c',
    trailers: REPEATED_TRAILERS.map(([key, value]) => ({ key, value })),
    author: { name: 'jane', email: 'jane@noreply.invalid' },
    timeSeconds: 1_700_000_000,
    offsetMinutes: -300,
  });
  out({ outcome: r.outcome, commit: r.commit });
} else if (op === 'checks-and-ids') {
  // Mirrored in test_checks_and_ids.py (`_commit_ledger`): same clock, same
  // entropy, same records → the same ids, paths, bytes and issues.
  const tx = binding.CoreTransaction.begin(args[0], {
    branch: 'refs/heads/main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    message: 'ledger',
    timeSeconds: 1_700_000_000,
    offsetMinutes: 0,
    idClockMs: 1_700_000_123_456,
    idEntropy: Buffer.from([...Array(256).keys()]),
  });
  try {
    tx.openSheet('ledger', '.gitsheets/ledger.toml', '.', '');
    const paths = [1, 2, 3, 4].map((n) => {
      const c = tx.prepareUpsert('ledger', { lines: [n, -n] });
      tx.stageUpsert('ledger');
      return c.path;
    });
    let issues;
    try {
      tx.prepareUpsert('ledger', { lines: [1] });
    } catch (err) {
      issues = err.issues.map(({ path, message, source, code }) => ({ path, message, source, code }));
    }
    const r = tx.finalize();
    out({ paths, commitHash: r.commitHash, treeHash: r.treeHash, issues });
  } catch (err) {
    tx.discard();
    throw err;
  }
} else if (op === 'comparator') {
  const rule = args[0];
  const a = JSON.parse(args[1]);
  const b = JSON.parse(args[2]);
  out({ result: binding.runComparator(rule, a, b) });
} else if (op === 'render') {
  const template = args[0];
  const record = JSON.parse(args[1], (_k, v) =>
    v !== null && typeof v === 'object' && typeof v.$date === 'string' ? new Date(v.$date) : v,
  );
  const [core] = binding.renderPathsBatch(template, [record]);
  let host = null;
  const dist = new URL('../../../packages/gitsheets/dist/path-template/index.js', import.meta.url);
  if (existsSync(dist)) {
    const { Template } = await import(dist.href);
    host = Template.fromString(template).render(record);
  }
  out({ core, host });
} else if (op === 'contract-hash') {
  const kind = args[0]; // 'data' | 'json' | 'toml'
  const input = kind === 'data' ? JSON.parse(args[1]) : args[1];
  const format = kind === 'data' ? undefined : kind;
  out({ hash: binding.canonicalContractHash(input, format) });
} else if (op === 'verify-contract') {
  const gitDir = args[0];
  const doc = JSON.parse(args[1]);
  const mode = args[2]; // 'verify' | 'declared' | 'structural' | undefined
  try {
    const report = binding.verifySheetContract(
      gitDir,
      'HEAD',
      'people',
      '.gitsheets/people.toml',
      '.',
      '',
      doc,
      undefined,
      mode,
    );
    out({ ok: true, report });
  } catch (err) {
    out({ ok: false, code: err.code, contract: err.contract, issues: err.issues ?? [] });
  }
} else if (op === 'aggregate') {
  // Ad-hoc aggregation over the ledger fixture the Python side wrote into
  // <gitDir> at <treeHash> (test_aggregate.py). The spec is mirrored there
  // (AGGREGATE_SPEC) — keep the two in lockstep. Emits the result serialized
  // canonically by the core, so the comparison is byte-level.
  const [gitDir, treeHash] = args;
  const result = binding.recordAggregate(
    gitDir,
    treeHash,
    'ledger',
    'ledger',
    '${{ postedAt: YYYY/MM }}/${{ id }}',
    { postedAt: { $gte: '2026-01-01' } },
    AGGREGATE_SPEC,
    '.toml',
    null,
    null,
  );
  out({ toml: binding.serializeRecords([result])[0] });
} else if (op === 'commit-rollups') {
  // One transaction upserting ROLLUP_LEDGER into 'transactions' over a seed
  // that declares rollup sheets — the commit-time pass runs in the core, so
  // the commit (records + rollups) must be byte-identical to Python's.
  const gitDir = args[0];
  const tx = binding.CoreTransaction.begin(gitDir, {
    parent: undefined,
    branch: 'refs/heads/main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    committer: undefined,
    message: 'ledger',
    trailers: [],
    timeSeconds: 1_700_000_000,
    offsetMinutes: 0,
  });
  try {
    tx.openSheet('transactions', '.gitsheets/transactions.toml', '.', '');
    for (const r of ROLLUP_LEDGER) {
      tx.prepareUpsert('transactions', r);
      tx.stageUpsert('transactions');
    }
    const r = tx.finalize();
    out({ commitHash: r.commitHash, treeHash: r.treeHash });
  } catch (err) {
    tx.discard();
    throw err;
  }
} else if (op === 'rollup-query') {
  // The read-through over <gitDir> at <rev> for <sheet>, rows serialized
  // canonically — compared against Python's record_query(sheet=…).
  const [gitDir, rev, sheet, stale] = args;
  const rows = binding.rollupQuery(gitDir, rev, sheet, `.gitsheets/${sheet}.toml`, '.', '', {}, stale);
  out({ rows: rows.map((row) => ({ path: row.path, toml: binding.serializeRecords([row.record])[0] })) });
} else if (op === 'bind') {
  // openRepo's default-branch / submodule resolution over <gitDir> with the
  // inherited env and git config — diffed against Python's resolve_binding.
  // <optsJson> carries `branch` / `submodule` (a value, or null to opt out);
  // an absent key is omitted, so the env → config tiers apply.
  const dist = new URL('../../../packages/gitsheets/dist/index.js', import.meta.url);
  if (!existsSync(dist)) {
    out({ skipped: true });
  } else {
    const { openRepo } = await import(dist.href);
    const opts = { gitDir: args[0], ...JSON.parse(args[1] ?? '{}') };
    try {
      const repo = await openRepo(opts);
      out({ ok: true, gitDir: repo.gitDir, branch: repo.branch, submodule: repo.submodule });
    } catch (err) {
      out({ ok: false, name: err.name, code: err.code });
    }
  }
} else {
  process.stderr.write(`unknown op: ${op}\n`);
  process.exit(2);
}
