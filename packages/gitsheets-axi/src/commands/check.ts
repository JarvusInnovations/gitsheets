import { isAbsolute, join, relative } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';

import { AxiError } from 'axi-sdk-js';
import { ConfigError, getFormat, NotFoundError, type Sheet } from 'gitsheets';

import type { GitsheetsContext } from '../context.js';
import { translateError } from '../errors.js';
import { renderObject } from '../output/render.js';
import { keyWithTitle, TITLE_FLAG_HELP } from '../util/title.js';

export const CHECK_HELP = `usage: gitsheets-axi check <sheet> [<file>] [--fix] [--title] [--prefix p]
flags[3]:
  --fix                Rewrite the file in canonical form if not already canonical
  --prefix <p>         Tenant sub-tree scope
${TITLE_FLAG_HELP}
examples:
  gitsheets-axi check users users/jane.toml
  gitsheets-axi check users users/jane.toml --fix
  gitsheets-axi check datasets          # every committed record: schema + references
exit codes:
  0   File is canonical (or rewritten if --fix)
  1   Not canonical without --fix (NOT_CANONICAL), fails the sheet's schema
      (VALIDATION_FAILED), or fails to parse as the sheet's format
      (CONFIG_INVALID) — the error code on stdout says which
  2   Usage error (VALIDATION_ERROR)
behavior:
  Reads from the working tree (not git). Never commits. Designed as a
  post-edit hook for agents that wrote a record directly: run with --fix
  to land in canonical form; run without to verify pre-commit. References
  are not resolved for a file.
  With no file: checks every committed record of the sheet against its
  schema and its references (sheet.checkRecords), writes nothing, and fails
  with VALIDATION_FAILED listing every issue in help.
`;

interface CheckFlags {
  sheet: string;
  file: string | undefined;
  fix: boolean;
  prefix: string | undefined;
  title: boolean;
}

function parseCheckFlags(args: string[]): CheckFlags {
  const flags: CheckFlags = {
    sheet: '',
    file: undefined,
    fix: false,
    prefix: undefined,
    title: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === '--fix') {
      flags.fix = true;
      continue;
    }
    if (arg === '--title') {
      flags.title = true;
      continue;
    }
    if (arg === '--prefix') {
      if (!next) throw new AxiError('--prefix expects a path', 'VALIDATION_ERROR');
      flags.prefix = next;
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new AxiError(`Unknown flag: ${arg}`, 'VALIDATION_ERROR', [
        'Run `gitsheets-axi check --help`',
      ]);
    }
    positional.push(arg);
  }
  if (positional.length < 1 || positional.length > 2) {
    throw new AxiError('check requires <sheet> [<file>]', 'VALIDATION_ERROR', [
      'Example: gitsheets-axi check users users/jane.toml',
      'Example: gitsheets-axi check users',
    ]);
  }
  flags.sheet = positional[0]!;
  flags.file = positional[1];
  if (flags.file === undefined && flags.fix) {
    throw new AxiError('check --fix needs a file: the whole-sheet check writes nothing', 'VALIDATION_ERROR');
  }
  return flags;
}

export async function checkCommand(
  args: string[],
  ctx: GitsheetsContext,
): Promise<string> {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    return CHECK_HELP;
  }

  const flags = parseCheckFlags(args);
  const repo = await ctx.repo();

  let sheet;
  try {
    sheet = await repo.openSheet(
      flags.sheet,
      flags.prefix !== undefined ? { prefix: flags.prefix } : {},
    );
  } catch (error) {
    throw translateError(error);
  }

  if (flags.file === undefined) {
    return checkSheet(flags.sheet, sheet, flags.title);
  }
  const file = flags.file;

  const config = await sheet.readConfig();
  const format = getFormat(config.format.type);

  const absPath = isAbsolute(file)
    ? file
    : join(process.cwd(), file);

  let original: string;
  try {
    original = await readFile(absPath, 'utf-8');
  } catch (err) {
    throw translateError(
      new NotFoundError(
        'record_not_found',
        `check: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  // Parse via the sheet's format. Failure → ConfigError → CONFIG_INVALID (exit 1).
  let record;
  try {
    record = format.parse(original, config.format);
  } catch (err) {
    throw translateError(
      new ConfigError(
        'config_invalid',
        `check: failed to parse ${file} as ${config.format.type}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      ),
    );
  }

  // Validate against everything the sheet declares (effective schema and
  // checks) → ValidationError → VALIDATION_FAILED (exit 1).
  let validated;
  try {
    validated = await sheet.validateRecord(record);
  } catch (err) {
    throw translateError(err);
  }

  const normalized = await sheet.normalizeRecord(validated as never);
  const newText = await format.serialize(
    { ...(normalized as Record<string, unknown>) },
    config.format,
  );

  const relPath = relative(process.cwd(), absPath) || file;

  if (newText === original) {
    return renderObject({
      result: 'ok',
      file: relPath,
      canonical: true,
    });
  }

  if (flags.fix) {
    try {
      await writeFile(absPath, newText, 'utf-8');
    } catch (err) {
      throw new AxiError(
        `check: could not write ${file}: ${err instanceof Error ? err.message : String(err)}`,
        'WRITE_ERROR',
      );
    }
    return renderObject({
      result: 'fixed',
      file: relPath,
      canonical: true,
      bytes_changed: original.length !== newText.length || original !== newText,
    });
  }

  // Not canonical, --fix not passed. AXI behavior: error on stdout, exit 1.
  throw new AxiError(
    `${file} is not in canonical form`,
    'NOT_CANONICAL',
    [`Re-run with \`--fix\` to rewrite ${file}`],
  );
}

/**
 * The whole-sheet check: every committed record against the schema, the
 * checks and its references (`sheet.checkRecords()` — specs/api/axi.md, behaviors/references.md).
 */
async function checkSheet(name: string, sheet: Sheet, titles: boolean): Promise<string> {
  let issues;
  let total = 0;
  try {
    issues = await sheet.checkRecords();
    total = await sheet.count();
  } catch (error) {
    throw translateError(error);
  }
  if (issues.length === 0) {
    return renderObject({ result: 'ok', sheet: name, records: total });
  }
  const records = new Set(issues.map((i) => i.record)).size;
  throw new AxiError(
    `${issues.length} issue(s) in ${records} of ${total} record(s) of ${name}`,
    'VALIDATION_FAILED',
    issues.map((i) => {
      const path = i.path.length > 0 ? i.path.join('.') : '(root)';
      const record = i.record === undefined ? '(sheet)' : keyWithTitle(i.record, titles ? i.title : undefined);
      return `${record}: ${path}: ${i.message}`;
    }),
  );
}
