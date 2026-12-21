// The per-sheet policy tables under [gitsheet]. `[gitsheet.submissions]` is
// the API's own, read from the raw config (the library ignores it);
// `[gitsheet.attachments]` is the library's attachment policy, taken as the
// library parsed it. See specs/api/http.md § Sheet policy config.

import { ConfigError, type AttachmentPolicy } from 'gitsheets';

import type { SheetPolicy, SubmissionsPolicy } from './types.js';

/**
 * The types `/v0` accepts and their extensions: the library's type table
 * (specs/behaviors/attachments.md § Attachment types).
 */
export const ATTACHMENT_TYPES: Readonly<Record<string, readonly string[]>> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};

/** The type a name's extension gives (case-insensitive), or `null`. */
export function typeOfName(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = name.slice(dot).toLowerCase();
  for (const [type, exts] of Object.entries(ATTACHMENT_TYPES)) if (exts.includes(ext)) return type;
  return null;
}

const ACTIONS = ['create', 'update', 'delete'] as const;

function isTable(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

function invalid(configPath: string, key: string, why: string): ConfigError {
  return new ConfigError('config_invalid', `${configPath}: gitsheet.${key} ${why}`);
}

function unknownKeys(configPath: string, key: string, table: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(table)) {
    if (!allowed.includes(k)) throw invalid(configPath, `${key}.${k}`, 'is not a known key');
  }
}

function readSubmissions(configPath: string, raw: unknown): SubmissionsPolicy | null {
  if (raw === undefined) return null;
  if (!isTable(raw)) throw invalid(configPath, 'submissions', 'must be a table');
  unknownKeys(configPath, 'submissions', raw, ['mode', 'allow']);
  const { mode, allow } = raw;
  if (mode !== 'submission' && mode !== 'direct') {
    throw invalid(configPath, 'submissions.mode', "must be 'submission' or 'direct'");
  }
  let actions: SubmissionsPolicy['allow'] = ['create', 'update'];
  if (allow !== undefined) {
    if (!Array.isArray(allow) || !allow.every((a) => (ACTIONS as readonly unknown[]).includes(a))) {
      throw invalid(configPath, 'submissions.allow', "must be an array of 'create', 'update', 'delete'");
    }
    actions = [...new Set(allow as SubmissionsPolicy['allow'])];
  }
  return { mode, allow: actions };
}

/**
 * The policy tables of a sheet: `[gitsheet.submissions]` from the config's
 * raw `[gitsheet]` table, `[gitsheet.attachments]` as the library parsed it
 * (`SheetConfig.attachments`; a malformed one already failed the sheet's
 * open). A malformed `[gitsheet.submissions]` is `ConfigError`
 * (`config_invalid`) naming the key. Every other key is ignored, a leftover
 * `[gitsheet.geometry]` table included: geometry is the library's
 * (specs/api/http.md § Geometry is not policy).
 */
export function readPolicy(
  configPath: string,
  gitsheet: Record<string, unknown>,
  attachments: AttachmentPolicy | undefined,
): SheetPolicy {
  return {
    submissions: readSubmissions(configPath, gitsheet['submissions']),
    attachments:
      attachments === undefined
        ? null
        : { maxSize: attachments.maxSize, types: [...attachments.types], maxCount: attachments.maxCount, metadata: attachments.metadata },
  };
}
