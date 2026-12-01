/**
 * Canonical sha256 surfaces. One concept — a hex digest — used to be
 * re-implemented per domain (`sha256`, `sha256Hex`, `sha256Text`,
 * `contentHash`, `digest`, `hashContent`). The concept-consolidation gate
 * (`sha256_digest_budget`) counts direct `createHash('sha256')` calls
 * outside this module.
 *
 * File digests go through the foundation I/O bridge (`getFoundationIo`) so
 * repository-bound callers get the governed range reader without importing
 * secure-io (the same cycle-avoidance as `storage/jsonl-read.ts`). Callers
 * with their own byte source inject `readRange` instead.
 */
import { createHash } from 'node:crypto';
import { getFoundationIo } from './io.js';

export function sha256Hex(data: string | Uint8Array): string {
  // codeql[js/insufficient-password-hash]: generic integrity digest, not a
  // password verifier — credential encryption uses pbkdf2/KDF call sites.
  return createHash('sha256').update(data).digest('hex');
}

/** base64url sha256 — the RFC 7636 PKCE `code_challenge` encoding. */
export function sha256Base64Url(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('base64url');
}

/** base64 sha256 — used for CSP `sha256-<digest>` source expressions. */
export function sha256Base64(data: string | Uint8Array): string {
  // codeql[js/insufficient-password-hash]: CSP nonces and session-token
  // fingerprints — not password verification; see sha256Hex note.
  return createHash('sha256').update(data).digest('base64');
}

export const SHA256_FILE_CHUNK_BYTES = 1024 * 1024;

/** Byte source for chunked digests: reads `length` bytes at `position`. */
export type Sha256RangeReader = (filePath: string, position: number, length: number) => Buffer;

export interface Sha256FileDigestOptions {
  /** Chunk size for range reads (tests inject small values). */
  chunkBytes?: number;
  /**
   * Byte source override. Default: the governed range reader from the
   * foundation I/O bridge. Domain readers (bounded sources, non-repo files)
   * inject their own — e.g. the video ingest range reader.
   */
  readRange?: Sha256RangeReader;
  /**
   * Explicit size in bytes. When given, the stat-before/stat-after changed
   * guard is skipped and a short read raises instead — the contract for
   * callers that already resolved the size under their own admission rules.
   */
  size?: number;
  /**
   * Stat override for the changed-mid-read guard (ignored when `size` is
   * given). Default: the foundation I/O bridge stat. Domains whose tests or
   * admission rules mock secure-io inject `safeStat` here.
   */
  stat?: (filePath: string) => { size: number; mtimeMs: number };
}

function defaultRangeReader(filePath: string, position: number, length: number): Buffer {
  const readRange = getFoundationIo().readRange;
  if (!readRange) throw new Error('foundation io has no range reader for sha256FileDigest');
  return readRange(filePath, position, length);
}

/**
 * Chunked file digest. Without an explicit `size`, stats the file before and
 * after the read and throws when size or mtime moved — a file changed
 * mid-read cannot produce a plausible-looking hash.
 */
export function sha256FileDigest(filePath: string, options: Sha256FileDigestOptions = {}): string {
  const chunkBytes = options.chunkBytes ?? SHA256_FILE_CHUNK_BYTES;
  const readRange = options.readRange ?? defaultRangeReader;
  const stat = options.stat ?? ((p: string) => getFoundationIo().stat(p));
  const before = options.size !== undefined ? undefined : stat(filePath);
  const size = options.size ?? before!.size;
  const hash = createHash('sha256');
  let position = 0;
  while (position < size) {
    const chunk = readRange(filePath, position, Math.min(chunkBytes, size - position));
    if (chunk.length === 0) break;
    hash.update(chunk);
    position += chunk.length;
  }
  if (position !== size) {
    throw new Error(`file changed during digest: ${filePath}`);
  }
  if (before) {
    const after = stat(filePath);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error(`file changed during digest: ${filePath}`);
    }
  }
  return hash.digest('hex');
}
