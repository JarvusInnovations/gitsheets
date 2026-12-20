// The per-sheet policy tables under [gitsheet], read from the raw config.
// The library ignores them; the API reads them.
// See specs/api/http.md § Sheet policy config.

import { ConfigError } from 'gitsheets';

import type { AttachmentsPolicy, GeometryPolicy, SheetPolicy, SubmissionsPolicy } from './types.js';

/** The types `/v0` accepts, their extensions and first bytes (§ [gitsheet.attachments]). */
export const ATTACHMENT_TYPES: Readonly<Record<string, readonly string[]>> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};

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

function positiveInteger(v: unknown): boolean {
  if (typeof v === 'bigint') return v > 0n;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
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

function readAttachments(configPath: string, raw: unknown): AttachmentsPolicy | null {
  if (raw === undefined) return null;
  if (!isTable(raw)) throw invalid(configPath, 'attachments', 'must be a table');
  unknownKeys(configPath, 'attachments', raw, ['maxSize', 'types', 'maxCount']);
  const { maxSize, types, maxCount } = raw;
  if (!positiveInteger(maxSize)) throw invalid(configPath, 'attachments.maxSize', 'must be a positive integer');
  if (!positiveInteger(maxCount)) throw invalid(configPath, 'attachments.maxCount', 'must be a positive integer');
  if (!Array.isArray(types) || types.length === 0) {
    throw invalid(configPath, 'attachments.types', 'must be a non-empty array');
  }
  for (const t of types) {
    if (typeof t !== 'string' || !(t in ATTACHMENT_TYPES)) {
      throw invalid(configPath, 'attachments.types', `holds ${JSON.stringify(t)}, not one of ${Object.keys(ATTACHMENT_TYPES).join(', ')}`);
    }
  }
  return { maxSize: Number(maxSize), types: [...new Set(types as string[])], maxCount: Number(maxCount) };
}

function readGeometry(configPath: string, raw: unknown): GeometryPolicy | null {
  if (raw === undefined) return null;
  if (!isTable(raw)) throw invalid(configPath, 'geometry', 'must be a table');
  unknownKeys(configPath, 'geometry', raw, ['point']);
  const { point } = raw;
  if (!isTable(point)) throw invalid(configPath, 'geometry.point', 'must be a table of latitude and longitude');
  unknownKeys(configPath, 'geometry.point', point, ['latitude', 'longitude']);
  const { latitude, longitude } = point;
  const fieldName = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  if (!fieldName(latitude)) throw invalid(configPath, 'geometry.point.latitude', 'must be a field name');
  if (!fieldName(longitude)) throw invalid(configPath, 'geometry.point.longitude', 'must be a field name');
  return { point: { latitude, longitude } };
}

/**
 * Read the three policy tables from a config's raw `[gitsheet]` table. A
 * malformed table is `ConfigError` (`config_invalid`) naming the key.
 */
export function readPolicy(configPath: string, gitsheet: Record<string, unknown>): SheetPolicy {
  return {
    submissions: readSubmissions(configPath, gitsheet['submissions']),
    attachments: readAttachments(configPath, gitsheet['attachments']),
    geometry: readGeometry(configPath, gitsheet['geometry']),
  };
}
