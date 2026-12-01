// A direct foundation import must install the governed secure-io bridge before
// the first catalog read. secure-io no longer imports this module, so this
// bootstrap is intentionally one-way and does not create an import cycle.
import '../secure-io.js';
import { getFoundationIo, type FoundationReadOptions } from './io.js';
import { readTextFile } from './text.js';
export {
  parseSafeJsonInput,
  parseSafeJsonEntriesInput,
  parseSafeJsonObjectInput,
  parseSafeJsonObjectValue,
  parsePersistedPipelineStrategy,
  readJsonObjectRequest,
  type JsonObjectRequest,
  type JsonObjectRequestResult,
  type PersistedPipelineStep,
  type PersistedPipelineStrategyConfig,
} from './safe-json.js';
import { parseSafeJsonInput } from './safe-json.js';

export function loadJson<T>(filePath: string, options?: FoundationReadOptions): T {
  return getFoundationIo().loadJson<T>(filePath, options);
}

export function loadJsonIfPresent<T>(filePath: string, options?: FoundationReadOptions): T | null {
  return getFoundationIo().loadJsonIfPresent<T>(filePath, options);
}

export function readJson<T>(filePath: string, options?: FoundationReadOptions): T {
  return getFoundationIo().loadJson<T>(filePath, options);
}

export function readJsonIfPresent<T>(filePath: string, options?: FoundationReadOptions): T | null {
  return loadJsonIfPresent<T>(filePath, options);
}

export function writeJson<T>(
  filePath: string,
  value: T,
  options?: { createOnly?: boolean; format?: 'json' | 'jsonl'; mode?: number }
): void {
  const io = getFoundationIo();
  if (options?.format === 'jsonl' && !Array.isArray(value))
    throw new Error('jsonl_records_must_be_array');
  const content =
    options?.format === 'jsonl'
      ? (value as readonly unknown[]).map((record) => JSON.stringify(record)).join('\n') +
        ((value as readonly unknown[]).length ? '\n' : '')
      : `${JSON.stringify(value, null, 2)}\n`;
  if (options?.createOnly) {
    if (options.mode !== undefined) throw new Error('exclusive_json_mode_not_supported');
    if (!io.createExclusiveFile) throw new Error('secure_foundation_exclusive_io_not_registered');
    io.createExclusiveFile(filePath, content);
  } else {
    const args: [] | [{ mode: number }] =
      options?.mode === undefined ? [] : [{ mode: options.mode }];
    io.writeFile(filePath, content, ...args);
  }
}

/** Replace an entire JSONL ledger after its caller holds the store's lock. */
export function writeJsonLines(filePath: string, records: readonly unknown[]): void {
  writeJson(filePath, records, { format: 'jsonl' });
}

export interface AppendJsonLineOptions {
  /**
   * Start with a newline. A writer that died mid-append leaves a partial last
   * line with no terminator; appending straight after it would merge the new
   * record into the garbage. Readers skip blank lines, so the byte is free.
   */
  leadingNewline?: boolean;
}

export function appendJsonLine<T>(
  filePath: string,
  value: T,
  options: AppendJsonLineOptions = {}
): void {
  getFoundationIo().appendFile(
    filePath,
    `${options.leadingNewline ? '\n' : ''}${JSON.stringify(value)}\n`
  );
}

export interface ReadJsonLinesOptions<T> {
  /** Replay policy for malformed JSON or mapper failures. */
  onMalformed?: 'throw' | 'skip' | ((error: unknown, lineNumber: number, rawLine: string) => void);
  /** Optional domain parser. The second argument is the one-based line number. */
  map?: (value: unknown, lineNumber: number, rawLine: string) => T;
  /** Options forwarded to the governed text reader for the whole JSONL file. */
  readOptions?: FoundationReadOptions;
}

export interface ReadJsonlFileOptions<T> extends ReadJsonLinesOptions<T> {
  /** Missing file: 'empty' (default) returns [], 'throw' raises. */
  missing?: 'empty' | 'throw';
  /**
   * Non-regular file (directory, socket, device): 'throw' (default) raises,
   * 'empty' returns []. Adapters without a file-kind probe skip this check —
   * the underlying read still fails on a directory.
   */
  nonRegular?: 'throw' | 'empty';
}

/**
 * Guarded JSONL read — the existsSync + lstat.isFile + readJsonLines trio
 * that domains used to rebuild per store. Missing file reads as `missing`
 * (default empty); an existing non-regular path reads as `nonRegular`
 * (default throw); line parsing follows `ReadJsonLinesOptions` unchanged.
 */
export function readJsonlFile<T>(filePath: string, options: ReadJsonlFileOptions<T> = {}): T[] {
  const io = getFoundationIo();
  if (!io.exists(filePath)) {
    if (options.missing === 'throw') throw new Error(`JSONL file not found: ${filePath}`);
    return [];
  }
  if (io.stat(filePath).isFile?.() === false) {
    if (options.nonRegular === 'empty') return [];
    throw new Error(`JSONL file must be a regular file: ${filePath}`);
  }
  return readJsonLines<T>(filePath, options);
}

export function readJsonLines<T>(filePath: string, options: ReadJsonLinesOptions<T> = {}): T[] {
  if (!getFoundationIo().exists(filePath)) return [];
  const raw = readTextFile(filePath, options.readOptions);
  const records: T[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const value = parseSafeJsonInput(line, `JSONL entry ${index + 1}`);
      records.push(options.map ? options.map(value, index + 1, line) : (value as T));
    } catch (error) {
      if (typeof options.onMalformed === 'function') {
        options.onMalformed(error, index + 1, line);
        continue;
      }
      if (options.onMalformed === 'skip') continue;
      throw error;
    }
  }
  return records;
}

export interface ParseJsonLinesFromTextOptions<T> {
  /**
   * Substring that must appear in a line before it is parsed; the parse starts
   * at the marker's offset so JSON embedded after log prefixes still reads.
   * Defaults to `'{'`; pass `''` to attempt every non-empty line.
   */
  marker?: string;
  /** Replay policy for malformed JSON or mapper failures (default 'throw'). */
  onMalformed?: 'throw' | 'skip' | ((error: unknown, lineNumber: number, rawLine: string) => void);
  /**
   * Optional domain parser. The second argument is the one-based line number.
   * Returning null or undefined drops the record.
   */
  map?: (value: unknown, lineNumber: number, rawLine: string) => T | null | undefined;
}

/**
 * Scavenges JSONL records out of mixed text (process stdout that interleaves
 * logs with JSON payloads). Returns every parseable line in order.
 */
export function parseJsonLinesFromText<T = unknown>(
  text: string,
  options: ParseJsonLinesFromTextOptions<T> = {}
): T[] {
  const records: T[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const start = line.indexOf(options.marker === undefined ? '{' : options.marker);
    if (start === -1) continue;
    const slice = line.slice(start);
    try {
      const value = parseSafeJsonInput(slice, `JSONL entry ${index + 1}`);
      const mapped = options.map ? options.map(value, index + 1, slice) : (value as T);
      if (mapped !== null && mapped !== undefined) records.push(mapped);
    } catch (error) {
      if (typeof options.onMalformed === 'function') {
        options.onMalformed(error, index + 1, slice);
        continue;
      }
      if (options.onMalformed === 'skip') continue;
      throw error;
    }
  }
  return records;
}

export interface ParseLastJsonLineFromTextOptions<T> {
  /** Marker semantics identical to `ParseJsonLinesFromTextOptions.marker`. */
  marker?: string;
  /** Returning null or undefined keeps the backward scan going. */
  map?: (value: unknown, lineNumber: number, rawLine: string) => T | null | undefined;
}

/**
 * Backward scan over mixed text returning the last parseable JSONL record —
 * stdout readers want the process's final payload, not an earlier log line.
 * Malformed candidates are skipped in favor of older valid ones.
 */
export function parseLastJsonLineFromText<T = unknown>(
  text: string,
  options: ParseLastJsonLineFromTextOptions<T> = {}
): T | null {
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    const start = line.indexOf(options.marker === undefined ? '{' : options.marker);
    if (start === -1) continue;
    const slice = line.slice(start);
    try {
      const value = parseSafeJsonInput(slice, `JSONL entry ${index + 1}`);
      const mapped = options.map ? options.map(value, index + 1, slice) : (value as T);
      if (mapped !== null && mapped !== undefined) return mapped;
    } catch {
      continue;
    }
  }
  return null;
}
