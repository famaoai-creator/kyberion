/**
 * Typed entry for media-actuator op params. The ADF engine hands each op an
 * `unknown` params value; ops read it through `parseMediaOpParams`, which
 * keeps every field the ops accept today and rejects only values that would
 * crash later or silently do the wrong thing.
 */
import type { OcrRoutingMode } from '@agent/core/contracts/ocr-types';
import { isRecord } from '@agent/core/foundation';
import { STORAGE_DATA_TIERS, type StorageDataTier } from '@agent/core/storage-layout';

/** The ADF value resolver (`{{var}}` / context lookups) as the engine passes it. */
export type MediaResolve = (value: unknown) => unknown;

/**
 * Params of one media op. Most fields go through `resolve()` before use, so
 * they stay `unknown` until the op reads them; the fields below are checked
 * once at the boundary.
 */
export interface MediaOpParams {
  [key: string]: unknown;
  /**
   * Context keys: `export_as` (where the op writes) and `from` / `*_from`
   * (where it reads). A string; a number is used as its decimal key.
   */
  export_as?: string;
  from?: string;
  after_from?: string;
  before_from?: string;
  brief_from?: string;
  design_from?: string;
  owner_labels_from?: string;
  slides_from?: string;
  /** Any other `*_from` key: a context key to read from. */
  [key: `${string}_from`]: string | undefined;
  /** Bridge timeout in milliseconds. */
  timeout_ms?: number;
}

const isContextKeyField = (key: string) =>
  key === 'export_as' || key === 'from' || key.endsWith('_from');

const OCR_ROUTING_MODES: readonly OcrRoutingMode[] = [
  'fast',
  'accurate',
  'balanced',
  'local_only',
  'privacy_first',
];

export function isOcrRoutingMode(value: unknown): value is OcrRoutingMode {
  return typeof value === 'string' && (OCR_ROUTING_MODES as readonly string[]).includes(value);
}

function invalid(op: string, field: string, value: unknown, expected: string): Error {
  const shown = typeof value === 'string' ? `'${value}'` : typeof value;
  return new Error(
    `${op}: ${field} ${shown} is not usable — it would fail later or be ignored | next: pass ${expected} | evidence: ${field}=${shown}`
  );
}

/** Parse the params of `op`. Absent params read as `{}`; any other non-object is rejected. */
export function parseMediaOpParams(op: string, raw: unknown): MediaOpParams {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw invalid(op, 'params', raw, 'an object');
  const { timeout_ms: timeoutMs, ...rest } = raw;
  const params: MediaOpParams = {};
  for (const [key, value] of Object.entries(rest)) {
    if (!isContextKeyField(key)) {
      params[key] = value;
      continue;
    }
    // Falsy keys fall back to the op default, as `params.x || default` did.
    if (value === undefined || value === null || value === '' || value === false || value === 0)
      continue;
    if (typeof value === 'string') params[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) params[key] = String(value);
    else throw invalid(op, key, value, 'a context key string');
  }
  if (timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== 0) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw invalid(op, 'timeout_ms', timeoutMs, 'a positive number of milliseconds');
    }
    params.timeout_ms = timeoutMs;
  }
  return params;
}

/**
 * A data tier param (`public` | `confidential` | `personal`); absent reads as `fallback`.
 * Any other value is rejected: tier decides where material may be written.
 */
export function parseTierParam(
  op: string,
  value: unknown,
  fallback: StorageDataTier
): StorageDataTier {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (STORAGE_DATA_TIERS as readonly string[]).includes(value)) {
    return STORAGE_DATA_TIERS.find((tier) => tier === value) ?? fallback;
  }
  throw invalid(op, 'tier', value, STORAGE_DATA_TIERS.join(' | '));
}

/** OCR options of an op (`ocr: true` or `ocr: { enabled: true, language?, mode?, min_area_ratio? }`). */
export interface MediaOcrParam {
  language?: string;
  mode?: OcrRoutingMode;
  min_area_ratio?: number;
}

/**
 * The OCR options when OCR is enabled, else null. Fields are checked only
 * when OCR runs: an unknown `mode` would otherwise route as the most
 * permissive mode (external egress allowed).
 */
export function parseOcrParam(op: string, value: unknown): MediaOcrParam | null {
  if (value !== true && !(isRecord(value) && value.enabled === true)) return null;
  if (!isRecord(value)) return {};
  const ocr: MediaOcrParam = {};
  const { language, mode, min_area_ratio: minAreaRatio } = value;
  if (language !== undefined && language !== null && language !== '') {
    if (typeof language !== 'string') throw invalid(op, 'ocr.language', language, 'a string');
    ocr.language = language;
  }
  if (mode !== undefined && mode !== null && mode !== '') {
    if (!isOcrRoutingMode(mode)) {
      throw invalid(op, 'ocr.mode', mode, OCR_ROUTING_MODES.join(' | '));
    }
    ocr.mode = mode;
  }
  if (minAreaRatio !== undefined && minAreaRatio !== null) {
    if (typeof minAreaRatio !== 'number' || !Number.isFinite(minAreaRatio)) {
      throw invalid(op, 'ocr.min_area_ratio', minAreaRatio, 'a number');
    }
    ocr.min_area_ratio = minAreaRatio;
  }
  return ocr;
}

/** A resolved text param: a string (a number reads as its decimal text), or undefined when absent. */
export function optionalText(op: string, field: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw invalid(op, field, value, 'a string');
}

/** A resolved text-or-list param (e.g. glob patterns). */
export function optionalTextList(
  op: string,
  field: string,
  value: unknown
): string | string[] | undefined {
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      const text = optionalText(op, `${field}[${index}]`, entry);
      if (text === undefined) throw invalid(op, `${field}[${index}]`, entry, 'a string');
      return text;
    });
  }
  return optionalText(op, field, value);
}

/** The context key to write to: `export_as` when given, else the op default. */
export function exportKey(params: MediaOpParams, fallback: string): string {
  return params.export_as || fallback;
}

/** A text replacement map (`{ original: replacement }`) — every value must be text. */
export function parseTextReplacementMap(
  op: string,
  field: string,
  value: unknown
): Record<string, string> {
  if (!isRecord(value)) throw invalid(op, field, value, 'an object of original → replacement');
  const map: Record<string, string> = {};
  for (const [original, replacement] of Object.entries(value)) {
    if (typeof replacement !== 'string') {
      throw invalid(op, `${field}.${original}`, replacement, 'replacement text');
    }
    map[original] = replacement;
  }
  return map;
}

/** A list of 1-based slide numbers. */
export function parseSlideIndexList(op: string, field: string, value: unknown): number[] {
  if (!Array.isArray(value)) throw invalid(op, field, value, 'a list of slide numbers');
  return value.map((entry, index) => {
    if (typeof entry !== 'number' || !Number.isInteger(entry)) {
      throw invalid(op, `${field}[${index}]`, entry, 'an integer slide number');
    }
    return entry;
  });
}

export interface ParagraphReplacement {
  original: string;
  replacement: string;
  mode?: 'exact' | 'contains';
}

/** A list of `{ original, replacement, mode? }` paragraph replacements. */
export function parseParagraphReplacements(
  op: string,
  field: string,
  value: unknown
): ParagraphReplacement[] {
  if (!Array.isArray(value)) throw invalid(op, field, value, 'a list of paragraph replacements');
  return value.map((entry, index) => {
    const where = `${field}[${index}]`;
    if (!isRecord(entry) || typeof entry.original !== 'string') {
      throw invalid(op, `${where}.original`, isRecord(entry) ? entry.original : entry, 'text');
    }
    if (typeof entry.replacement !== 'string') {
      throw invalid(op, `${where}.replacement`, entry.replacement, 'text');
    }
    const { mode } = entry;
    if (mode !== undefined && mode !== 'exact' && mode !== 'contains') {
      throw invalid(op, `${where}.mode`, mode, 'exact | contains');
    }
    return {
      original: entry.original,
      replacement: entry.replacement,
      ...(mode === 'exact' || mode === 'contains' ? { mode } : {}),
    };
  });
}

/** `design_defaults` of a PPTX render: true / false, or an object of per-key overrides. */
export function parseDesignDefaults(
  op: string,
  value: unknown
): boolean | Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean' || isRecord(value)) return value;
  throw invalid(op, 'design_defaults', value, 'true, false or an object of overrides');
}

/**
 * A slug used as one path segment (e.g. `knowledge/confidential/<tenant>/`):
 * letters, digits, `_`, `.` and `-`, not starting with `.`. Anything else
 * (`/`, `\`, `..`) would address a path outside the intended directory.
 */
export function isPathSegmentSlug(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value) && !value.includes('..');
}
