import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { AxiError } from 'axi-sdk-js';

import type { GitsheetsContext } from '../context.js';
import { translateError } from '../errors.js';
import { joinBlocks, renderHelp, renderList, renderObject } from '../output/render.js';
import { field } from '../output/schema.js';
import { openSheetForCommand } from '../util/open-sheet.js';
import { shapeOptions, takeCommitFlags } from '../util/commit-flags.js';

// Named sources and reading through references: specs/api/axi.md
// (`reconcile`, `sources`, `follow`, `usage`), specs/behaviors/sources.md,
// specs/behaviors/references.md.

export const RECONCILE_HELP = `usage: gitsheets-axi reconcile <source>=<commit-ish>... [--allow-unresolved] [--message m]
flags[3]:
  --allow-unresolved  Commit even when a moved pin loses records that working
                      records still reference (they are listed under unresolved)
  --message <m>       Commit message (default: Reconcile <source>, ...)
  + commit-shape flags (--trailer, --also-parent, --replace)
examples:
  gitsheets-axi reconcile crm=refs/remotes/origin/mirror/crm
  gitsheets-axi reconcile crm=4f1c2e0 billing=mirror/billing --allow-unresolved
behavior:
  One commit on the default branch that takes each source commit as an extra
  parent, carries a Reconciled: <source>=<id> trailer per source, and writes
  the pin to .gitsheets/sources/<source>.toml. The source's files are never
  merged in. A commit-ish is resolved now; only the id is stored.
`;

export const SOURCES_HELP = `usage: gitsheets-axi sources [--check]
flags[1]:
  --check  Check the tip commit: each Reconciled trailer names a parent and
           matches the pin, moved pins are recorded, pins are ancestors
examples:
  gitsheets-axi sources
  gitsheets-axi sources --check
output:
  sources{name,commit,description}; with --check, result: ok or
  SOURCES_INVALID with each problem as <source>: <code>: <message>
`;

export const FOLLOW_HELP = `usage: gitsheets-axi follow <sheet> <path> <field> [--fields a,b]
flags[1]:
  --fields a,b  Keep only these fields of each target record
examples:
  gitsheets-axi follow deals d1 account
  gitsheets-axi follow notes n1 subject --fields number,total
output:
  one row per reference (path, source, sheet, key) with the target record,
  or problem when it does not resolve (then REFERENCE_UNRESOLVED, exit 1)
`;

export const USAGE_HELP = `usage: gitsheets-axi usage <[source:]sheet> [--limit n] [--json-out[=path]]
flags[2]:
  --limit <n>        Rows shown per list (default 50)
  --json-out[=path]  Also write the whole usage object as JSON
examples:
  gitsheets-axi usage crm:accounts
  gitsheets-axi usage invoices --json-out=/tmp/usage.json
output:
  total and the counts of unreferenced / once / multiple keys, then the
  unreferenced keys and the multiply-referenced keys with their holders
`;

function usageError(message: string, help: string): AxiError {
  return new AxiError(message, 'VALIDATION_ERROR', [`Run \`gitsheets-axi ${help} --help\``]);
}

export async function reconcileCommand(args: string[], ctx: GitsheetsContext): Promise<string> {
  if (args.length === 0 || args.includes('--help')) return RECONCILE_HELP;
  const { rest, shape } = takeCommitFlags(args, { allowEmpty: false });
  const sources: Record<string, string> = {};
  let message: string | undefined;
  let allowUnresolved = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--allow-unresolved') allowUnresolved = true;
    else if (arg === '--message') {
      message = rest[++i];
      if (message === undefined) throw new AxiError('--message expects a string', 'VALIDATION_ERROR');
    } else if (arg.startsWith('--message=')) message = arg.slice('--message='.length);
    else if (arg.startsWith('-')) throw usageError(`Unknown flag: ${arg}`, 'reconcile');
    else {
      const eq = arg.indexOf('=');
      if (eq <= 0 || eq === arg.length - 1) {
        throw new AxiError(`reconcile expects <source>=<commit-ish>, got ${JSON.stringify(arg)}`, 'VALIDATION_ERROR', [
          'Example: gitsheets-axi reconcile crm=refs/remotes/origin/mirror/crm',
        ]);
      }
      const name = arg.slice(0, eq);
      if (name in sources) throw new AxiError(`source ${name} given twice`, 'VALIDATION_ERROR');
      sources[name] = arg.slice(eq + 1);
    }
  }
  if (Object.keys(sources).length === 0) throw usageError('reconcile needs at least one <source>=<commit-ish>', 'reconcile');

  const repo = await ctx.repo();
  try {
    const result = await repo.reconcile(sources, {
      ...shapeOptions(shape),
      ...(message !== undefined ? { message } : {}),
      ...(allowUnresolved ? { allowUnresolved: true } : {}),
    });
    if (result.commitHash === null) {
      return joinBlocks(
        renderObject({ result: 'unchanged' }),
        renderHelp(['Every source is already pinned there; nothing was committed']),
      );
    }
    const pinned = await repo.sources({ ref: result.commitHash });
    const blocks = [
      renderObject({ result: 'reconciled', commit: result.commitHash }),
      renderList(
        'sources',
        pinned.filter((s) => s.name in sources) as unknown as Array<Record<string, unknown>>,
        [field('name'), field('commit')],
      ),
    ];
    if (result.issues.length > 0) {
      blocks.push(
        renderList(
          'unresolved',
          result.issues.map((i) => ({ sheet: i.sheet, record: i.record, path: i.path.join('.'), message: i.message })),
          [field('sheet'), field('record'), field('path'), field('message')],
        ),
      );
      blocks.push(renderHelp(['These references dangle now; fix the referring records (`gitsheets-axi check <sheet>` lists them)']));
    }
    return joinBlocks(...blocks);
  } catch (error) {
    throw translateError(error);
  }
}

export async function sourcesCommand(args: string[], ctx: GitsheetsContext): Promise<string> {
  if (args.includes('--help')) return SOURCES_HELP;
  let check = false;
  for (const arg of args) {
    if (arg === '--check') check = true;
    else throw usageError(`Unknown ${arg.startsWith('-') ? 'flag' : 'argument'}: ${arg}`, 'sources');
  }
  const repo = await ctx.repo();
  try {
    if (!check) {
      const list = await repo.sources();
      if (list.length === 0) {
        return joinBlocks(
          renderObject({ sources: '0 sources declared' }),
          renderHelp(['A source is declared by its first reconcile: `gitsheets-axi reconcile <source>=<commit-ish>`']),
        );
      }
      return renderList(
        'sources',
        list.map((s) => ({ name: s.name, commit: s.commit, description: s.description ?? '' })),
        [field('name'), field('commit'), field('description')],
      );
    }
    const report = await repo.checkSources();
    if (report.problems.length === 0) {
      return renderObject({ result: 'ok', commit: report.commit, sources: report.sources.length });
    }
    throw new AxiError(
      `${report.problems.length} problem(s) with the sources of ${report.commit}`,
      'SOURCES_INVALID',
      report.problems.map((p) => `${p.source}: ${p.code}: ${p.message}`),
    );
  } catch (error) {
    throw translateError(error);
  }
}

export async function followCommand(args: string[], ctx: GitsheetsContext): Promise<string> {
  if (args.includes('--help')) return FOLLOW_HELP;
  const positional: string[] = [];
  let fields: string[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--fields') {
      const v = args[++i];
      if (!v) throw new AxiError('--fields expects a,b', 'VALIDATION_ERROR');
      fields = v.split(',');
    } else if (arg.startsWith('--fields=')) fields = arg.slice('--fields='.length).split(',');
    else if (arg.startsWith('-')) throw usageError(`Unknown flag: ${arg}`, 'follow');
    else positional.push(arg);
  }
  if (positional.length !== 3) throw usageError('follow takes <sheet> <path> <field>', 'follow');
  const [sheetName, path, fieldName] = positional as [string, string, string];
  const sheet = await openSheetForCommand(await ctx.repo(), sheetName);
  let followed;
  try {
    followed = await sheet.follow(path.replace(/\.(toml|md|mdx)$/, ''), fieldName);
  } catch (error) {
    throw translateError(error);
  }
  const rows = followed.map((f) => {
    const record =
      f.record === null
        ? null
        : fields === undefined
          ? f.record
          : Object.fromEntries(fields.filter((k) => k in f.record!).map((k) => [k, f.record![k]]));
    return {
      path: f.path.join('.'),
      source: f.target.source,
      sheet: f.target.sheet,
      key: f.target.key,
      ...(record !== null ? { record } : { problem: f.problem ?? 'unresolved' }),
    };
  });
  const body = renderObject({ references: rows.length === 0 ? `0 references in ${fieldName}` : rows });
  const unresolved = rows.filter((r) => 'problem' in r);
  if (unresolved.length > 0) {
    throw new AxiError(
      `${unresolved.length} of ${rows.length} reference(s) did not resolve`,
      'REFERENCE_UNRESOLVED',
      [body, ...unresolved.map((r) => `${r.path}: ${'problem' in r ? r.problem : ''}`)],
    );
  }
  return body;
}

export async function usageCommand(args: string[], ctx: GitsheetsContext): Promise<string> {
  if (args.length === 0 || args.includes('--help')) return USAGE_HELP;
  let target: string | undefined;
  let limit = 50;
  let jsonOut: string | true | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--limit') {
      limit = Number(args[++i]);
      if (!Number.isInteger(limit) || limit < 0) throw new AxiError('--limit expects a whole number', 'VALIDATION_ERROR');
    } else if (arg === '--json-out') jsonOut = true;
    else if (arg.startsWith('--json-out=')) {
      jsonOut = arg.slice('--json-out='.length);
      if (jsonOut === '') throw new AxiError('--json-out= expects a path', 'VALIDATION_ERROR');
    } else if (arg.startsWith('-')) throw usageError(`Unknown flag: ${arg}`, 'usage');
    else if (target === undefined) target = arg;
    else throw usageError(`Unexpected argument: ${arg}`, 'usage');
  }
  if (target === undefined) throw usageError('usage takes <[source:]sheet>', 'usage');
  const colon = target.indexOf(':');
  const spec = colon === -1 ? { sheet: target } : { source: target.slice(0, colon), sheet: target.slice(colon + 1) };
  const repo = await ctx.repo();
  let u;
  try {
    u = await repo.referenceUsage(spec);
  } catch (error) {
    throw translateError(error);
  }
  const blocks = [
    renderObject({
      target,
      total: u.total,
      unreferenced: u.unreferenced.length,
      once: u.once.length,
      multiple: u.multiple.length,
    }),
  ];
  if (u.unreferenced.length > 0) {
    blocks.push(renderObject({ unreferencedKeys: u.unreferenced.slice(0, limit) }));
  }
  if (u.multiple.length > 0) {
    blocks.push(
      renderList(
        'multipleKeys',
        u.multiple.slice(0, limit).map((m) => ({ key: m.key, by: m.by.map((h) => `${h.sheet}/${h.record}`).join(' ') })),
        [field('key'), field('by')],
      ),
    );
  }
  if (jsonOut !== undefined) {
    const path =
      jsonOut === true
        ? join(tmpdir(), 'gitsheets-axi', `usage-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`)
        : jsonOut;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(u, null, 2)}\n`, { mode: 0o600 });
    blocks.push(renderObject({ wrote: path }));
  } else if (u.unreferenced.length > limit || u.multiple.length > limit) {
    blocks.push(renderHelp([`Lists are cut at ${limit}; pass --json-out <file> for the whole object`]));
  }
  return joinBlocks(...blocks);
}
