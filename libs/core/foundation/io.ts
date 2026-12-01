/**
 * I/O used by foundational JSON and catalog helpers.
 *
 * Foundation helpers are intentionally unusable until secure-io has installed
 * the governed implementation. A raw filesystem fallback here would let a
 * direct foundation import bypass tier, tenant, size, and audit checks.
 */
export interface FoundationIo {
  loadJson<T>(filePath: string, options?: FoundationReadOptions): T;
  loadJsonIfPresent<T>(filePath: string, options?: FoundationReadOptions): T | null;
  appendFile(filePath: string, content: string): void;
  /** Create a new file (and its directory); fails with EEXIST when it exists. */
  createExclusiveFile?(filePath: string, content: string): void;
  exists(filePath: string): boolean;
  readFile(filePath: string, options?: FoundationReadOptions): string;
  stat(filePath: string): {
    mtimeMs: number;
    size: number;
    dev?: number;
    ino?: number;
    /** fs.Stats file-kind probe; absent on reduced adapters (treat as unknown, not false). */
    isFile?(): boolean;
  };
  /**
   * Bounded byte-range read (secure-io `safeReadFileRange`). Lets streaming
   * readers (`jsonl-read.ts`) scan a store of any size in fixed chunks
   * without importing secure-io (which would cycle through audit-chain).
   */
  readRange?(filePath: string, position: number, length: number): Buffer;
  /**
   * Range reader pinned to one inode for a whole scan (secure-io
   * `openSafeRangeReader`), so rotation or rename-aside compaction of the
   * path mid-scan cannot tear the scan. Throws `ENOENT` when missing.
   */
  openRangeReader?(filePath: string): FoundationRangeReader;
  writeFile(filePath: string, content: string, options?: { mode?: number }): void;
}

/** One open file for repeated range reads; the caller must `close()` it. */
export interface FoundationRangeReader {
  /** Size when opened. */
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
  /** Provided by secure-io for readers that memoize a projection of this exact descriptor. */
  readonly version?: string;
  read(position: number, length: number): Buffer;
  close(): void;
}

export interface FoundationReadOptions {
  maxSizeMB?: number;
  label?: string;
}

// Keep the registration stable across test module resets. This is a registry
// of the already-governed implementation, never a filesystem fallback.
const FOUNDATION_IO_REGISTRY_KEY = Symbol.for('kyberion.foundation.io');

function foundationIoRegistry(): { current?: FoundationIo } {
  const globals = globalThis as typeof globalThis & {
    [FOUNDATION_IO_REGISTRY_KEY]?: { current?: FoundationIo };
  };
  return (globals[FOUNDATION_IO_REGISTRY_KEY] ??= {});
}

export function registerFoundationIo(io: FoundationIo): void {
  foundationIoRegistry().current = io;
}

export function getFoundationIo(): FoundationIo {
  const foundationIo = foundationIoRegistry().current;
  if (!foundationIo) {
    throw new Error('secure_foundation_io_not_registered');
  }
  return foundationIo;
}
