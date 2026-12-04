import * as fs from 'node:fs';
import { Socket } from 'node:net';
import { writeBaseRoleEnv } from './foundation/base-role-env.js';
import * as path from 'node:path';
import { rawReadFileSnapshot } from './fs-primitives.js';
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
export type { ChildProcess, SpawnOptions };

import { randomUUID } from 'node:crypto';
import * as pathResolver from './path-resolver.js';
import { assertSafeRepositoryPath } from './path-resolver.js';
import {
  buildProxyPassthroughEnv,
  getRegisteredEnvBool,
  getRegisteredEnvText,
  PROXY_ENV_KEYS,
  registerEnvironmentRegistryReader,
} from './foundation/env.js';
import {
  assertSensitiveMetadataAllowed,
  assertSensitivePathAllowed,
  assertSensitiveTextAllowed,
} from './sensitive-path-policy.js';
import { assertSandboxNetworkAllowed } from './shell/sandbox-policy.js';
import { registerFoundationIo } from './foundation/io.js';
import { parseSafeJsonInput } from './foundation/safe-json.js';
import { nowIso } from './foundation/time.js';
// Instruction-effect classification is pure; secure I/O never imports its governance facade.
import {
  describePersistentInstructionWrite,
  describeOpaqueInstructionExecution,
  isPersistentInstructionPath,
} from './foundation/persistent-instruction-effect.js';
import { validateWritePermission, validateReadPermission, detectTier } from './tier-guard.js';
import {
  PARTITIONED_RUNTIME_STATE_ROOTS,
  PARTITIONED_RUNTIME_LEDGER_ROOTS,
} from './foundation/runtime-state-roots.js';
// The policy gate is intentionally part of secure-io bootstrap; policy-engine
// also validates policy-file paths through secure-io, so this known cycle must
// remain explicit rather than being hidden by a second I/O implementation.
// eslint-disable-next-line import/no-cycle
import { policyEngine } from './governance/policy-engine.js';
import { tryPolicyDecisionAuditFields } from './governance/policy-decision.js';
import * as auditChainModule from './governance/audit-chain.js';
import { recordGovernanceAction } from './governance/governance-action-recorder.js';
import { createLogger } from './logger.js';
import { currentExecutionScope } from './foundation/execution-scope.js';
import { executionAgentId } from './governance/execution-agent-id.js';
import {
  assertScopedMetadataReadable,
  assertCanonicalReadable,
  assertCanonicalWritable,
  canonicalGuardPath,
  isInside,
  assertHardLinkMove,
  assertNotForeignHardLink,
  mkdirGuarded,
  assertSymlinkTargetWritable,
  assertTempInCheckedDir,
  chmodInPlace,
  copyReplacing,
  captureCheckedDir,
  guardLiteralWritePath,
  guardReadPath,
  guardWritePath,
  openInPlace,
  readdirVetted,
  statVetted,
  registerSensitivePathMediationProbe,
} from './secure-io-path-guard.js';
export { safeRealpath } from './secure-io-path-guard.js';
import { platformFacts } from './platform-facts.js';
import * as ownedGroups from './foundation/owned-process-groups.js';
import { sha256Hex } from './foundation/hash.js';

/**
 * Take ownership of the explicit CLI credential pipe on inherited FD 3.
 * No path or caller-selected descriptor is accepted. libuv socket reads are
 * cancellable; fs.createReadStream on a pipe can leave a blocked worker read.
 */
export function safeOpenInheritedTokenPipe(): Socket {
  const fd = 3;
  let owned = false;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFIFO() && !stat.isSocket()) throw new Error('invalid pipe');
    // When no pipe was inherited, FD 3 can be the runtime's own descriptor:
    // on macOS libuv's kqueue sits there and fstat reports it as a FIFO with
    // no permission bits. Wrapping it aborts the process (uv__io_poll), and
    // it is never ours to close. A real pipe or socketpair carries mode bits.
    if (stat.isFIFO() && (stat.mode & 0o777) === 0) throw new Error('runtime descriptor');
    owned = true;
    const stream = new Socket({ fd, readable: true, writable: false });
    owned = false; // Socket now owns closure, including error and cancellation.
    return stream;
  } catch {
    if (owned) {
      try {
        fs.closeSync(fd);
      } catch {
        /* The descriptor may already be closed. */
      }
    }
    throw new Error('[ACCOUNT_CLI] Private token pipe is unavailable or unsupported.');
  }
}
const logger = createLogger('secure-io');
const auditChain = auditChainModule.auditChain;

/**
 * Secure I/O utilities for Kyberion Ecosystem (TypeScript Edition)
 * Provides file size validation, safe command execution, and resource guards.
 */

export const DEFAULT_MAX_FILE_SIZE_MB = 100;
export const DEFAULT_TIMEOUT_MS = 30000;
const SAFE_EXEC_ENV_ALLOWLIST = [
  'PATH',
  // Windows executable discovery needs extensions; native programs need the OS root.
  'PATHEXT',
  'SystemRoot',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'PWD',
  'SHLVL',
  'NODE_ENV',
  'CI',
  // Operator log controls are process-behavior vars like NODE_ENV/CI, not
  // secrets — without them a `LOG_LEVEL=debug pnpm kyberion …` run drops the
  // operator's debug intent at every spawned command boundary and only
  // info-level lines ever reach the console or the process log file.
  'LOG_LEVEL',
  'LOG_FORMAT',
  // Test-run markers: a child spawned by a test resolves live operational
  // stores into the same vitest-live sandbox as its parent (path-resolver).
  // Unset outside Vitest, so production children are unaffected.
  'VITEST',
  'VITEST_POOL_ID',
  'KYBERION_VITEST_RUN_ID',
  // Non-secret CI metadata: detached checkouts (PR merge refs) cannot resolve
  // a branch via git, so runners spawned through safeExec (vitest workers,
  // pipelines) need these to bind git-bound scaffolds. Never add GITHUB_TOKEN
  // or other credentials here — secrets travel only via explicit overrides.
  'GITHUB_HEAD_REF',
  'GITHUB_REF_NAME',
  'GITHUB_SHA',
  'PNPM_CONFIG_CONFIRM_MODULES_PURGE',
  'NPM_CONFIG_CONFIRM_MODULES_PURGE',
  'NODE_OPTIONS',
  'COREPACK_HOME',
  'PNPM_HOME',
  'PI_ALLOW_LOCKFILE_CHANGE',
  'PI_LOCKFILE_REVIEW_EVIDENCE',
  'NPM_CONFIG_USERCONFIG',
  'NVM_DIR',
  'NVM_BIN',
  'VOLTA_HOME',
  'MISSION_ID',
  'MISSION_ROLE',
  'KYBERION_BASE_ROLE',
  'KYBERION_PERSONA',
  'KYBERION_SUDO',
  'CODEX_HOME',
  'AGY_PROFILE',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Proxy vars (PROXY_ENV_KEYS) are added by buildProxyPassthroughEnv, which
  // appends loopback to NO_PROXY whenever a proxy is passed.
  'HF_HUB_OFFLINE',
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'HF_HOME',
] as const;

// `var` is intentional: audit-chain constructs during the secure-io import
// cycle, before lexical module bindings are initialized.
// eslint-disable-next-line no-var
var sensitivePathMediationDepth = 0;
// eslint-disable-next-line no-var
var secureIoInitialized = false;

function isSensitivePathMediated(): boolean {
  // audit-chain seeds its index while this module is still resolving a
  // pre-existing import cycle. That bootstrap path only probes project-local
  // audit files; defer the new deny layer until secure-io is initialized.
  return sensitivePathMediationDepth > 0 || !secureIoInitialized;
}

registerSensitivePathMediationProbe(isSensitivePathMediated);

export function withSensitivePathMediation<T>(fn: () => T): T {
  sensitivePathMediationDepth += 1;
  try {
    return fn();
  } finally {
    sensitivePathMediationDepth -= 1;
  }
}

export interface SafeReadOptions {
  maxSizeMB?: number;
  encoding?: BufferEncoding | null;
  label?: string;
  cache?: boolean;
  timeoutMs?: number;
}

export interface SafeWriteOptions {
  /** Publish complete bytes without replacing any existing target; fails closed if hard links are unsupported. */
  createOnly?: boolean;
  mkdir?: boolean;
  encoding?: BufferEncoding;
  mode?: number;
  flag?: string;
  /**
   * Default `true`: fsync the file and its directory so the write survives a
   * crash. Pass `false` only for re-derivable, best-effort data (metrics,
   * counters) where losing the latest write on power loss is acceptable; the
   * replacement stays atomic (temp file + rename) either way.
   */
  durable?: boolean;
  __sudo?: string;
}

/**
 * Options accepted by `safeExecResult` and `safeExec`. Both functions run
 * `spawnSync`/`execFileSync` with `shell: false` — callers cannot request a
 * shell through this surface. A caller that intentionally runs a shell
 * script (`sh -c`, `bash -lc`, `cmd /c`) uses `safeExecShellScript` /
 * `safeExecShellScriptResult` instead; the generic helpers reject that shape.
 * `shell` is intentionally not a key of this type; a caller that passes one
 * anyway gets a clear runtime error rather than a silently ignored option.
 */
export interface SafeExecOptions {
  timeoutMs?: number;
  cwd?: string;
  encoding?: BufferEncoding | null;
  maxOutputMB?: number;
  env?: Record<string, string | undefined>;
  inheritEnv?: boolean;
  input?: string | Buffer;
}

/**
 * Reject a caller-supplied `shell` option before it can reach
 * `spawnSync`/`execFileSync`. `safeExecResult`/`safeExec` always run with
 * `shell: false`; accepting-and-ignoring a `shell` key would let a caller
 * believe it had effect when it never does, so this fails loudly instead.
 */
function assertNoShellOption(options: object): void {
  if (Object.hasOwn(options, 'shell')) {
    throw new Error(
      '[SECURITY] safeExec/safeExecResult do not accept a "shell" option — commands always run with shell: false. Use safeExecShellScript/safeExecShellScriptResult if you need shell semantics.'
    );
  }
}

/**
 * Validate a repository-relative resource path without allowing an existing
 * path component to be a symbolic link. This is intentionally separate from
 * the lexical permission checks in safeReadFile/safeWriteFile: model-facing
 * tools need to reject a path that stays lexically inside the repository but
 * resolves through a link into another scope.
 */
export { assertSafeRepositoryPath } from './path-resolver.js';

export function buildSafeExecEnv(
  extraEnv: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  // Use a string-indexed map locally; Next 15's global augmentation makes
  // `NODE_ENV` a required readonly field on `NodeJS.ProcessEnv`, which is
  // incompatible with constructing the env from scratch. We cast at the
  // boundary instead of polluting every assignment with NODE_ENV.
  const safeEnv: Record<string, string | undefined> = {
    FORCE_COLOR: '0',
    TERM: getRegisteredEnvText('TERM') || 'dumb',
  };

  for (const key of SAFE_EXEC_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      safeEnv[key] = value;
    }
  }

  // RA-01: a child inherits the role/persona assumed by the caller's own
  // execution scope, not whatever a concurrent async context last mirrored
  // into the process-global env. Tenant-bound assumptions also carry the
  // bound tenant so `${KYBERION_TENANT}` grants expand in the child the same
  // way the parent's ALS identity did (scope.env alone is not on the
  // allowlist, so without this a confidential playground/perception spawn
  // would keep MISSION_ROLE but lose the tenant binding).
  const scope = currentExecutionScope();
  if (scope?.assumedRole) {
    safeEnv.MISSION_ROLE = scope.assumedRole;
    if (scope.assumedBaseRole !== undefined) writeBaseRoleEnv(safeEnv, scope.assumedBaseRole);
  }
  if (scope?.tenantBound && scope.tenantSlug) {
    safeEnv.KYBERION_TENANT = scope.tenantSlug;
  }

  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) {
      safeEnv[key] = value;
    }
  }

  // Proxy vars last, over the inherited value and any explicit override, so a
  // child handed a proxy always reaches loopback services directly.
  const proxySource: Record<string, string | undefined> = {};
  for (const key of PROXY_ENV_KEYS) {
    proxySource[key] = extraEnv[key] !== undefined ? extraEnv[key] : process.env[key];
    delete safeEnv[key];
  }
  Object.assign(safeEnv, buildProxyPassthroughEnv(proxySource));

  return safeEnv as NodeJS.ProcessEnv;
}

/**
 * Validate that a file does not exceed a size limit.
 */
export function validateFileSize(filePath: string, maxSizeMB = DEFAULT_MAX_FILE_SIZE_MB): number {
  // Size is file metadata of a possibly higher tier: same read guard as content.
  const resolved = assertReadableRepositoryFile(filePath, 'input');
  return assertSizeWithin(statVetted(resolved, filePath).size, resolved, maxSizeMB);
}

function assertSizeWithin(size: number, resolved: string, maxSizeMB: number): number {
  const sizeMB = size / (1024 * 1024);
  if (sizeMB > maxSizeMB) {
    throw new Error(
      `File too large: ${resolved} is ${sizeMB.toFixed(1)}MB (limit: ${maxSizeMB}MB)`
    );
  }
  return size;
}

/**
 * Shared read-side guard used by every function that reads an existing
 * repository file directly (as opposed to the stricter, symlink-rejecting
 * `assertSafeRepositoryPath` used by model-facing tools). Validates the
 * sensitive-path deny list and the tier/role read permission on both the
 * literal and the canonical path, then returns the resolved absolute path.
 * Does not check existence or file type — callers do that themselves since
 * they differ (e.g. `safeReadFile` allows following a symlink to a regular
 * file; `safeReadFileTail` does not).
 */
function assertReadableRepositoryFile(filePath: string, label: string): string {
  if (!filePath) {
    throw new Error(`Missing required ${label} file path`);
  }
  return guardReadPath(
    filePath,
    (reason) => `[SECURITY] Read access denied to ${filePath}: ${reason}`
  );
}

/**
 * Read a file with size validation and optional caching.
 */
export function safeReadFile(filePath: string, options: SafeReadOptions = {}): string | Buffer {
  const { maxSizeMB = DEFAULT_MAX_FILE_SIZE_MB, encoding = 'utf8', label = 'input' } = options;
  const resolved = assertReadableRepositoryFile(filePath, label);

  // Fallback for non-cached or missing
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`File not found: ${resolved}`), { code: 'ENOENT' });
  }
  const fd = openInPlace(resolved, filePath, 'r', 'read');
  try {
    assertSizeWithin(fs.fstatSync(fd).size, resolved, maxSizeMB);
    return encoding === null ? fs.readFileSync(fd) : fs.readFileSync(fd, { encoding });
  } finally {
    fs.closeSync(fd);
  }
}

export interface SafeReadTailResult {
  buffer: Buffer;
  size: number;
  truncated: boolean;
}

/**
 * safeReadFileTail (below) reads the last `maxBytes` of a regular file through
 * a vetted no-follow descriptor, for log tailing without loading the file.
 */
/** Upper bound for one `safeReadFileRange` window; larger reads must be chunked. */
export const MAX_RANGE_READ_BYTES = 64 * 1024 * 1024;

/**
 * Reads `length` bytes starting at `position` (fewer at end of file) with the
 * same governance as a full read: repository-scoped, no symlinks, regular
 * files only. Lets callers hash or scan large files in bounded chunks; one
 * window is capped at MAX_RANGE_READ_BYTES.
 */
export function safeReadFileRange(filePath: string, position: number, length: number): Buffer {
  if (!Number.isInteger(position) || position < 0) {
    throw new Error(`Invalid position for range read: ${position}`);
  }
  if (!Number.isInteger(length) || length <= 0) {
    throw new Error(`Invalid length for range read: ${length}`);
  }
  if (length > MAX_RANGE_READ_BYTES) {
    throw new Error(
      `Range read length ${length} exceeds the ${MAX_RANGE_READ_BYTES}-byte window limit`
    );
  }
  const resolved = assertReadableRepositoryFile(filePath, 'range');
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`File not found: ${resolved}`), { code: 'ENOENT' });
  }
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`[SECURITY] Refusing to read symbolic link: ${filePath}`);
  }
  const fd = openInPlace(resolved, filePath, 'r', 'read', undefined, true);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${resolved}`);
    }
    const readLength = Math.max(0, Math.min(length, stat.size - position));
    const buffer = Buffer.alloc(readLength);
    let offset = 0;
    while (offset < readLength) {
      const read = fs.readSync(fd, buffer, offset, readLength - offset, position + offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === readLength ? buffer : buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** A range reader pinned to one inode; see {@link openSafeRangeReader}. */
export interface SafeRangeReader {
  /** File size when the reader was opened. */
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
  /** Content-version metadata of the descriptor at open, including nanosecond change time. */
  readonly version?: string;
  /** Up to `length` bytes at `position` from the pinned inode (fewer at end of file). */
  read(position: number, length: number): Buffer;
  /** Release the descriptor. Idempotent. */
  close(): void;
}

/**
 * Opens one file for repeated range reads with the governance of
 * {@link safeReadFileRange} (repository-scoped, no symlinks, regular files
 * only), checked once at open. Every read goes to the inode that was opened,
 * so a scan stays consistent when the path is renamed or replaced mid-scan
 * (rotation, rename-aside compaction). The caller must `close()` it.
 * Missing files throw an error with code `ENOENT`.
 */
export function openSafeRangeReader(filePath: string): SafeRangeReader {
  const resolved = assertReadableRepositoryFile(filePath, 'range');
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`File not found: ${resolved}`), { code: 'ENOENT' });
  }
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`[SECURITY] Refusing to read symbolic link: ${filePath}`);
  }
  let fd: number | undefined = openInPlace(resolved, filePath, 'r', 'read', undefined, true);
  let stat: fs.BigIntStats;
  try {
    stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error(`Not a regular file: ${resolved}`);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return {
    size: Number(stat.size),
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    version:
      stat.ino === 0n ? '' : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
    read(position: number, length: number): Buffer {
      if (fd === undefined) throw new Error(`Range reader already closed: ${filePath}`);
      if (!Number.isInteger(position) || position < 0) {
        throw new Error(`Invalid position for range read: ${position}`);
      }
      if (!Number.isInteger(length) || length <= 0) {
        throw new Error(`Invalid length for range read: ${length}`);
      }
      if (length > MAX_RANGE_READ_BYTES) {
        throw new Error(
          `Range read length ${length} exceeds the ${MAX_RANGE_READ_BYTES}-byte window limit`
        );
      }
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(fd, buffer, offset, length - offset, position + offset);
        if (read <= 0) break;
        offset += read;
      }
      return offset === length ? buffer : buffer.subarray(0, offset);
    },
    close(): void {
      if (fd === undefined) return;
      const held = fd;
      fd = undefined;
      fs.closeSync(held);
    },
  };
}

export { MAX_SNAPSHOT_READ_BYTES } from './fs-primitives.js';
export function safeReadFileSnapshot(filePath: string, maxBytes: number): Buffer {
  const resolved = assertReadableRepositoryFile(filePath, 'snapshot');
  const vetted = fs.existsSync(resolved) ? fs.statSync(resolved) : undefined;
  if (vetted) assertNotForeignHardLink(vetted, resolved, filePath, 'read');
  // Pin the vetted inode; a file that appears after the check must be single-link.
  const expected = vetted ? { dev: vetted.dev, ino: vetted.ino } : ('single-link' as const);
  return rawReadFileSnapshot(resolved, pathResolver.rootDir(), maxBytes, expected);
}

export function safeReadFileTail(filePath: string, maxBytes: number): SafeReadTailResult {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes for tail read: ${maxBytes}`);
  }

  const resolved = assertReadableRepositoryFile(filePath, 'tail');

  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`File not found: ${resolved}`), { code: 'ENOENT' });
  }
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`[SECURITY] Refusing to read symbolic link: ${filePath}`);
  }

  const fd = openInPlace(resolved, filePath, 'r', 'read', undefined, true);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${resolved}`);
    }

    const size = stat.size;
    const readLength = Math.min(maxBytes, size);
    const position = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(readLength);
    // A single readSync may return fewer bytes than requested; loop until the
    // requested window is filled or the file ends.
    let offset = 0;
    while (offset < readLength) {
      const read = fs.readSync(fd, buffer, offset, readLength - offset, position + offset);
      if (read <= 0) break;
      offset += read;
    }
    return {
      buffer: offset === readLength ? buffer : buffer.subarray(0, offset),
      size,
      truncated: size > maxBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read and parse a JSON file safely.
 */
/**
 * Secure implementation supplied to the foundation I/O bridge.
 *
 * The public JSON reader lives in `foundation/json.ts`; keeping this
 * implementation private prevents secure-io from becoming a second reader
 * API while preserving the permission checks used by the bridge itself.
 */
function secureLoadJson<T>(
  filePath: string,
  options: { maxSizeMB?: number; label?: string } = {}
): T {
  const raw = safeReadFile(filePath, {
    encoding: 'utf8',
    maxSizeMB: options.maxSizeMB,
    label: options.label,
  }) as string;
  return parseSafeJsonInput(raw, options.label || `JSON file ${path.basename(filePath)}`, {
    preserveParseError: true,
  }) as T;
}

/** Read and parse an optional JSON file, returning null for missing or invalid input. */
function secureLoadJsonIfPresent<T>(
  filePath: string,
  options?: { maxSizeMB?: number; label?: string }
): T | null {
  if (!safeExistsSync(filePath)) return null;
  try {
    return secureLoadJson<T>(filePath, options);
  } catch {
    return null;
  }
}

// Compatibility exports remain available to callers that still import the
// secure-io module directly. Foundation JSON bootstraps this module, so the
// direction stays one-way: secure-io owns the governed implementation and
// foundation/json delegates to its registered bridge.
export const loadJson = secureLoadJson;
export const loadJsonIfPresent = secureLoadJsonIfPresent;

let _policyCheckInProgress = false;

/**
 * Write a file safely using atomic operations (write to temp -> rename).
 */
/** Auxiliary publication names must fit even when the checked target fills NAME_MAX. */
function boundedTemporarySibling(
  target: string,
  suffix: string,
  purpose: 'write' | 'publish'
): string {
  const basename = path.basename(target);
  return Buffer.byteLength(basename + suffix, 'utf8') <= 255
    ? target + suffix
    : path.join(path.dirname(target), `@${purpose}-${randomUUID()}${suffix}`);
}

// Durability of the rename itself: a file fsync without a directory fsync can
// still lose the entry on crash. POSIX-only; unsupported filesystems are a
// best-effort miss rather than a write failure.
function fsyncParentDir(dir: string): void {
  if (platformFacts.family !== 'posix') return;
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dir, 'r');
    fs.fsyncSync(dirFd);
  } catch (_) {
    /* best-effort durability */
  } finally {
    if (dirFd !== null)
      try {
        fs.closeSync(dirFd);
      } catch (_) {
        /* best-effort cleanup */
      }
  }
}

export function safeWriteFile(
  filePath: string,
  data: string | Buffer,
  options: SafeWriteOptions = {}
): void {
  const { mkdir = true } = options;
  // The whole new content: the guard checks it for content-rule roles (CD-09 / CD-10).
  const resolved = guardLiteralWritePath(filePath, 'write', data);
  // Tier for the policy decision only; the canonical permission check runs
  // after policy evaluation, as close to the write as possible.
  const tierPath = canonicalGuardPath(resolved, 'follow');
  let instructionEffect: ReturnType<typeof describePersistentInstructionWrite>;
  if (isPersistentInstructionPath(resolved, tierPath)) {
    let before: Buffer | null | 'unavailable' = 'unavailable';
    try {
      before = safeExistsSync(resolved) ? safeReadFileSnapshot(resolved, 1_048_576) : null;
    } catch {
      /* A write-only caller does not gain read authority for diagnostics. */
    }
    instructionEffect = describePersistentInstructionWrite({
      logicalPath: resolved,
      canonicalPath: tierPath,
      before,
      after: Buffer.isBuffer(data) ? data : Buffer.from(data, options.encoding ?? 'utf8'),
    });
  }

  // Policy engine gate (with re-entrancy guard to avoid infinite loop
  // since policyEngine.evaluate -> loadFromFile -> safeReadFile)
  if (!_policyCheckInProgress) {
    _policyCheckInProgress = true;
    try {
      const policyDecision = policyEngine.evaluate({
        agentId: executionAgentId(),
        operation: 'file_write',
        ...(instructionEffect
          ? {
              persistent_instruction_effect: instructionEffect,
              effect_class: instructionEffect.effect_class,
            }
          : {}),
        // The tier where the bytes land: the canonical path, not a link in a lower tier.
        target_tier: detectTier(tierPath),
        // Root operator processes are sovereign-tier by default; subagent
        // spawns can downgrade via KYBERION_AGENT_TIER so sovereign-shield
        // (personal-tier isolation) has real firing context.
        agent_tier: getRegisteredEnvText('KYBERION_AGENT_TIER') || 'sovereign',
        message: `Write to ${resolved}`,
      });
      if (!policyDecision.allowed) {
        recordGovernanceAction(executionAgentId(), 'file_write', `${resolved}:denied`, true);
        // A write made under the audit chain lock (mirror reconcile, tenant
        // rename) would otherwise wait out the lock on itself and surface as
        // a lock timeout instead of this denial.
        auditChain.recordDeferrable({
          agentId: executionAgentId(),
          ...tryPolicyDecisionAuditFields(
            {
              policy_id: policyDecision.matchedPolicy ?? 'agent-policies',
              raw_verdict: policyDecision.action,
              reason: policyDecision.message || 'policy violation',
            },
            {
              action: 'policy_violation',
              result: 'failed',
              metadata: { target_tier: detectTier(tierPath) },
            }
          ),
          operation: 'file_write',
        });
        throw new Error(
          `[POLICY_BLOCKED] Write to ${resolved} denied: ${policyDecision.message || 'policy violation'}`
        );
      }
    } catch (err: any) {
      // Only re-throw if it's an actual policy block, not a load/parse failure
      if (err?.message?.includes('[POLICY_BLOCKED]')) throw err;
      // SA-05: a broken/missing policy file must not silently disable the
      // gate — fail closed. (An earlier revision logged "allowing by
      // default" while already throwing; the message now matches reality.)
      logger.warn(
        `[secure-io] policy evaluation failed — failing closed: path=${resolved} error=${err?.message || String(err)}`
      );
      throw new Error(
        `[SECURITY] Policy engine unavailable for ${resolved}: ${err?.message || err}`
      );
    } finally {
      _policyCheckInProgress = false;
    }
  }

  const canonical = assertCanonicalWritable(resolved, filePath, 'follow', 'write', data);
  const dir = path.dirname(resolved);
  if (mkdir && !fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonical), filePath);

  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`[SECURITY] Refusing to replace symbolic link: ${resolved}`);
  }

  // One retry: janitor/tmp sweeps can race the atomic write and remove the
  // temp file (or its dir) between write and rename — ENOENT here is
  // recoverable by re-materializing the temp file once.
  const writeAtomically = (): void => {
    // Temp and target live in the directory that was checked (canonical).
    const checked = captureCheckedDir(path.dirname(canonical));
    const target = path.join(checked.dir, path.basename(canonical));
    const ns = process.hrtime.bigint().toString();
    const tempPath = boundedTemporarySibling(
      target,
      `.tmp.${ns}.${Math.random().toString(36).substring(2)}`,
      'write'
    );
    let fd: number | null = null;
    try {
      // Apply the requested mode at creation time. Applying it only through
      // writeFileSync(fd, ...) has no effect because the descriptor is already open.
      fd = fs.openSync(tempPath, 'wx', options.mode ?? 0o666);
      assertTempInCheckedDir(checked, tempPath, fd);
      fs.writeFileSync(fd, data, { encoding: options.encoding });
      if (options.durable !== false) fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      if (options.createOnly) {
        fs.linkSync(tempPath, target);
        fs.unlinkSync(tempPath);
      } else fs.renameSync(tempPath, target);
      if (options.durable !== false) fsyncParentDir(path.dirname(target));
    } catch (atomicErr) {
      if (fd !== null)
        try {
          fs.closeSync(fd);
        } catch (_) {
          /* best-effort cleanup */
        }
      if (fs.existsSync(tempPath))
        try {
          fs.unlinkSync(tempPath);
        } catch (_) {
          /* best-effort cleanup */
        }
      throw atomicErr;
    }
  };

  try {
    try {
      writeAtomically();
    } catch (firstErr: any) {
      if (firstErr?.code !== 'ENOENT') throw firstErr;
      // Respect the caller's mkdir option: only re-create the directory when
      // directory creation was requested in the first place.
      if (mkdir && !fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonical), filePath);
      if (!fs.existsSync(dir)) throw firstErr;
      writeAtomically();
    }
    if (instructionEffect) {
      try {
        auditChain.recordDeferrable({
          agentId: executionAgentId(),
          action: 'persistent_instruction_write',
          operation: 'file_write',
          result: 'completed',
          metadata: { ...instructionEffect },
        });
      } catch {
        // A completed write must not be retried because advisory telemetry failed.
      }
    }
    return;
  } catch (err) {
    throw err;
  }
}

/**
 * Append to a file safely.
 */
export function safeAppendFileSync(
  filePath: string,
  data: string | Buffer,
  options: any = 'utf8'
): void {
  const { resolved, canonical } = guardWritePath(filePath, 'follow', 'append');
  const opts = typeof options === 'string' ? { encoding: options } : options || {};
  if (opts.flag !== undefined && !['a', 'a+', 'ax', 'ax+'].includes(opts.flag)) {
    throw new Error(`[SECURITY] safeAppendFileSync only appends (flag '${String(opts.flag)}')`);
  }
  // Appends modify the existing inode: refuse a foreign hard link (on the fd).
  const flag = opts.flag ?? 'a';
  const fd = openInPlace(resolved, filePath, flag, 'append', opts.mode, false, canonical);
  try {
    fs.appendFileSync(fd, data, { encoding: opts.encoding });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Copy a file safely with permission validation.
 */
export function safeCopyFileSync(srcPath: string, destPath: string): void {
  assertSensitivePathAllowed(srcPath, 'read', isSensitivePathMediated());
  assertSensitivePathAllowed(destPath, 'write', isSensitivePathMediated());
  const resolvedSrc = pathResolver.resolve(srcPath);
  const resolvedDest = pathResolver.resolve(destPath);
  const readGuard = validateReadPermission(resolvedSrc);
  if (!readGuard.allowed) {
    throw new Error(`[SECURITY] Read access denied to ${srcPath}: ${readGuard.reason}`);
  }
  const writeGuard = validateWritePermission(resolvedDest);
  if (!writeGuard.allowed) {
    throw new Error(writeGuard.reason);
  }
  // copyfile follows a symlink at either end.
  assertCanonicalReadable(resolvedSrc, srcPath, 'follow');
  assertCanonicalWritable(resolvedDest, destPath, 'follow');
  copyReplacing(resolvedSrc, srcPath, resolvedDest);
}

/**
 * An aggregate rename/removal can otherwise bypass tier checks by naming only
 * the public container above protected hearing data. Check both structural
 * tiers even for an empty/replacement tree: tenant-bound identities must never
 * authorize the whole container from a snapshot of its current descendants.
 * This also prevents a concurrent foreign-tenant insertion from widening an
 * already approved tenant operation. Existing unbound tier authority remains
 * the source of permission; there is no role-name exception.
 */
function assertRuntimeStateAggregateAccess(resolved: string, canonical: string): void {
  for (const relativeRoot of Object.values(PARTITIONED_RUNTIME_STATE_ROOTS)) {
    const root = path.join(pathResolver.rootDir(), relativeRoot);
    if (isInside(resolved, root) === undefined && isInside(canonical, root) === undefined) continue;
    const check = (entry: string): void => {
      assertSensitivePathAllowed(entry, 'read/write', isSensitivePathMediated());
      const read = validateReadPermission(entry);
      const write = validateWritePermission(entry);
      if (!read.allowed || !write.allowed) {
        throw new Error(
          '[SECURITY] hearing.aggregate_denied — protected descendants require read/write authority: ' +
            (read.reason ?? write.reason)
        );
      }
      assertCanonicalReadable(entry, entry, 'leaf');
      assertCanonicalWritable(entry, entry, 'leaf');
    };
    const inspect = (entry: string): void => {
      check(entry);
      const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
      // rename/rm act on a symlink entry and never recurse through its leaf.
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return;
      for (const name of fs.readdirSync(entry)) inspect(path.join(entry, name));
    };
    // These are required even when the tier does not exist. A bound identity
    // fails the missing-tenant check here before any descendant enumeration.
    for (const tier of ['personal', 'confidential']) check(path.join(root, tier));
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (stat?.isDirectory() && !stat.isSymbolicLink()) {
      for (const tier of ['personal', 'confidential']) inspect(path.join(root, tier));
    }
  }
  const receipts = path.join(
    pathResolver.rootDir(),
    PARTITIONED_RUNTIME_LEDGER_ROOTS.asset_derivations,
    'system'
  );
  // Preserve existing descendant-denial diagnostics, then also guard the
  // receipt directory and its ancestors before any aggregate mutation.
  if (isInside(resolved, receipts) !== undefined || isInside(canonical, receipts) !== undefined) {
    const decision = validateWritePermission(receipts);
    if (!decision.allowed) throw new Error(decision.reason);
    // Producer authority over system receipts does not authorize a tenant-bound
    // producer to mutate every tenant's index through their public ancestor.
    const tenantContainer = path.join(path.dirname(receipts), 'confidential');
    const read = validateReadPermission(tenantContainer);
    const write = validateWritePermission(tenantContainer);
    if (!read.allowed || !write.allowed)
      throw new Error(
        `[SECURITY] derivation.aggregate_denied — tenant index container requires read/write authority (target: '${resolved}')`
      );
  }
}

/**
 * Move a file or directory safely with permission validation.
 */
export function safeMoveSync(srcPath: string, destPath: string): void {
  assertSensitivePathAllowed(srcPath, 'read/write', isSensitivePathMediated());
  assertSensitivePathAllowed(destPath, 'write', isSensitivePathMediated());
  const resolvedSrc = pathResolver.resolve(srcPath);
  const resolvedDest = pathResolver.resolve(destPath);
  const readGuard = validateReadPermission(resolvedSrc);
  if (!readGuard.allowed) {
    throw new Error(`[SECURITY] Read access denied to ${srcPath}: ${readGuard.reason}`);
  }
  const sourceWriteGuard = validateWritePermission(resolvedSrc);
  if (!sourceWriteGuard.allowed) {
    throw new Error(sourceWriteGuard.reason);
  }
  const writeGuard = validateWritePermission(resolvedDest);
  if (!writeGuard.allowed) {
    throw new Error(writeGuard.reason);
  }
  // rename(2) never follows the leaf at either end — it moves or replaces
  // the directory entry itself — but it does follow symlinked parents.
  const canonicalSrc = assertCanonicalReadable(resolvedSrc, srcPath, 'leaf');
  assertCanonicalWritable(resolvedSrc, srcPath, 'leaf');
  const canonicalDest = assertCanonicalWritable(resolvedDest, destPath, 'leaf');
  assertRuntimeStateAggregateAccess(resolvedSrc, canonicalSrc);
  assertRuntimeStateAggregateAccess(resolvedDest, canonicalDest);
  // A moved hard link keeps aliasing its other names under any new name.
  assertHardLinkMove(resolvedSrc, srcPath, resolvedDest);
  fs.renameSync(resolvedSrc, resolvedDest);
}

/** Link kinds safeSymlinkSync creates. `junction` is refused (see safeSymlinkSync). */
export type SafeSymlinkType = 'file' | 'dir';

/**
 * Create a symlink safely with permission validation. A link is a standing
 * write grant on its target, so the caller needs write scope on the canonical
 * target too (assertSymlinkTargetWritable). `junction` is refused (runbook §10).
 */
export function safeSymlinkSync(
  targetPath: string,
  linkPath: string,
  type?: SafeSymlinkType
): void {
  if (type !== undefined && type !== 'file' && type !== 'dir') {
    throw new Error(
      `[SECURITY] safeSymlinkSync refuses link type '${String(type)}' — only 'file' and 'dir' are allowed`
    );
  }
  assertSensitivePathAllowed(targetPath, 'read', isSensitivePathMediated());
  assertSensitivePathAllowed(linkPath, 'write', isSensitivePathMediated());
  const resolvedTarget = pathResolver.resolve(targetPath);
  const resolvedLink = pathResolver.resolve(linkPath);
  const targetGuard = validateReadPermission(resolvedTarget);
  if (!targetGuard.allowed) {
    throw new Error(`[SECURITY] Read access denied to ${targetPath}: ${targetGuard.reason}`);
  }
  const linkGuard = validateWritePermission(resolvedLink);
  if (!linkGuard.allowed) {
    throw new Error(linkGuard.reason);
  }
  const canonicalLink = assertCanonicalWritable(resolvedLink, linkPath, 'leaf');
  assertSymlinkTargetWritable(resolvedTarget, targetPath);
  const dir = path.dirname(resolvedLink);
  if (!fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonicalLink), linkPath);
  fs.symlinkSync(path.relative(dir, resolvedTarget), resolvedLink, type);
}

/**
 * Remove a file or directory safely with permission validation.
 */
export function safeRmSync(
  targetPath: string,
  options: fs.RmOptions = { recursive: true, force: true }
): void {
  // rm removes a symlink leaf itself (never its target) and recursion does
  // not descend through links, but a symlinked PARENT would redirect the
  // removal into another scope — so the parent is canonicalized.
  const { resolved, canonical } = guardWritePath(targetPath, 'leaf');
  if (options.recursive) {
    // Match the physical checkout floor, independent of domain-level rootResolve overrides.
    const scratchRoot = path.join(pathResolver.rootDir(), 'active/shared/tmp');
    if (resolved === scratchRoot || canonical === canonicalGuardPath(scratchRoot, 'leaf'))
      throw new Error(
        '[SECURITY] scratch_root_removal_denied — remove only a named job workspace, never the shared scratch root'
      );
    assertRuntimeStateAggregateAccess(resolved, canonical);
  }
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, options);
  }
}

/**
 * Unlink a file safely.
 */
export function safeUnlinkSync(filePath: string): void {
  // unlink removes the entry itself; only a symlinked parent can redirect it.
  const { resolved } = guardWritePath(filePath, 'leaf');
  if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
}

/**
 * Remove an empty directory safely. fs.rmdirSync refuses non-empty
 * directories — the exact invariant the janitor's empty-dir prune relies on.
 */
export function safeRmdirSync(dirPath: string): void {
  const { resolved } = guardWritePath(dirPath, 'leaf');
  if (fs.existsSync(resolved)) fs.rmdirSync(resolved);
}

/**
 * Create a directory safely.
 */
export function safeMkdir(
  dirPath: string,
  options: fs.MakeDirectoryOptions = { recursive: true }
): void {
  const { resolved, canonical } = guardWritePath(dirPath, 'follow', 'mkdir');
  if (fs.existsSync(resolved)) return;
  if (options.recursive) mkdirGuarded(resolved, canonical, dirPath, Number(options.mode ?? 0o777));
  else fs.mkdirSync(resolved, options);
}

/**
 * Ensure a directory exists safely.
 */
export function ensureDir(
  dirPath: string,
  options: fs.MakeDirectoryOptions = { recursive: true }
): void {
  safeMkdir(dirPath, options);
}

/**
 * Open a file for append safely and return the file descriptor.
 */
export function safeOpenAppendFile(filePath: string): number {
  const { resolved, canonical } = guardWritePath(filePath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonical), filePath);
  return openInPlace(resolved, filePath, 'a', 'write', undefined, false, canonical);
}

/** Close a descriptor borrowed from a governed open (safeOpenAppendFile & kin). */
export function safeCloseFd(fd: number): void {
  fs.closeSync(fd);
}

/** Borrow a governed append descriptor and close it even if the callback throws. */
export function withSafeAppendFile<T>(filePath: string, use: (fd: number) => T): T {
  const fd = safeOpenAppendFile(filePath);
  try {
    return use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Create a file exclusively. The open is atomic: it fails with EEXIST
 * when another process already owns the path.
 */
export function safeCreateExclusiveFileSync(filePath: string, data: string | Buffer = ''): void {
  const { resolved, canonical } = guardWritePath(filePath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonical), filePath);
  const fd = fs.openSync(resolved, 'wx');
  try {
    if (data.length > 0) fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch (_) {
      /* best-effort cleanup */
    }
    try {
      fs.unlinkSync(resolved);
    } catch (_) {
      /* best-effort cleanup */
    }
    throw err;
  }
}

/**
 * Publish a complete file at `filePath` exclusively. The content is written
 * and fsynced to a unique sibling temp file first, then hard-linked into
 * place: link() fails with EEXIST when the target exists, and a crash can
 * never leave a zero-length or partial record at `filePath` (only an orphaned
 * temp sibling). Filesystems without hard links fall back to the wx-create
 * path of safeCreateExclusiveFileSync.
 */
export function safePublishExclusiveFileSync(filePath: string, data: string | Buffer): void {
  const { resolved, canonical } = guardWritePath(filePath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) mkdirGuarded(dir, path.dirname(canonical), filePath);
  const suffix = `.${process.pid}.${sha256Hex(`${Date.now()}:${Math.random()}`).slice(0, 12)}.tmp`;
  // A target basename can fit NAME_MAX while its publication sibling does not.
  // Only impossible auxiliary names change; existing target names stay exact.
  const temp = boundedTemporarySibling(resolved, suffix, 'publish');
  const fd = fs.openSync(temp, 'wx');
  try {
    try {
      if (data.length > 0) fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, resolved);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EPERM' && code !== 'EXDEV')
        throw err;
      safeCreateExclusiveFileSync(filePath, data);
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch (_) {
      /* best-effort cleanup */
    }
  }
}

/**
 * Hard-link an existing file to `toPath` exclusively (EEXIST when the target
 * exists, never an overwrite). Lock recovery uses it to put a displaced
 * record back at its path with the same inode, so a writer still holding a
 * descriptor keeps writing to the restored record.
 */
export function safeLinkExclusiveSync(fromPath: string, toPath: string): void {
  assertSensitivePathAllowed(fromPath, 'read', isSensitivePathMediated());
  assertSensitivePathAllowed(toPath, 'write', isSensitivePathMediated());
  const resolvedFrom = pathResolver.resolve(fromPath);
  const resolvedTo = pathResolver.resolve(toPath);
  const readGuard = validateReadPermission(resolvedFrom);
  if (!readGuard.allowed) {
    throw new Error(`[SECURITY] Read access denied to ${fromPath}: ${readGuard.reason}`);
  }
  const writeGuard = validateWritePermission(resolvedTo);
  if (!writeGuard.allowed) throw new Error(writeGuard.reason);
  // A hard link is a second name for the same inode: appending through the
  // new name modifies the original. Require write on the source as well, and
  // judge both ends by where they physically are (link(2) does not follow
  // the source leaf; the destination entry is created, never followed).
  const sourceWriteGuard = validateWritePermission(resolvedFrom);
  if (!sourceWriteGuard.allowed) throw new Error(sourceWriteGuard.reason);
  assertCanonicalReadable(resolvedFrom, fromPath, 'leaf');
  assertCanonicalWritable(resolvedFrom, fromPath, 'leaf');
  assertCanonicalWritable(resolvedTo, toPath, 'leaf');
  assertNotForeignHardLink(fs.lstatSync(resolvedFrom), resolvedFrom, fromPath, 'write');
  fs.linkSync(resolvedFrom, resolvedTo);
}

/**
 * Milliseconds since `filePath` was last modified, or undefined when it does
 * not exist. Used by lock recovery to age-bound reclaim of orphaned records.
 */
export function safeFileAgeMs(filePath: string): number | undefined {
  try {
    return Date.now() - safeStat(filePath).mtimeMs;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Safely fsync an existing file for durability.
 */
export function safeFsyncFile(filePath: string): void {
  const { resolved, canonical } = guardWritePath(filePath);
  const fd = openInPlace(resolved, filePath, 'r+', 'write', undefined, false, canonical);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Safely set file permissions (mode) for a given path.
 * Used primarily for secret/key files to enforce restrictive modes (e.g., 0o600).
 * Only allowed within write-permitted paths.
 */
export function safeChmodSync(filePath: string, mode: number): void {
  const { resolved, canonical } = guardWritePath(filePath);
  chmodInPlace(resolved, filePath, mode, canonical);
}

/**
 * Check if a file or directory exists safely.
 */
export function safeExistsSync(filePath: string): boolean {
  if (!filePath) return false;
  assertSensitiveMetadataAllowed(filePath, isSensitivePathMediated());
  const resolved = pathResolver.resolve(filePath);
  // A relative path resolves against the project root, not the cwd: judge that too.
  assertSensitiveMetadataAllowed(resolved, isSensitivePathMediated());
  assertScopedMetadataReadable(resolved, filePath);
  return fs.existsSync(resolved);
}

// SA-05: gate command execution through the declarative policy engine so
// operation-type rules (ring3-read-only's execute_command, rate limits)
// actually fire. The message carries only the executable name — free-text
// command scanning is shell-command-policy's job (SA-02), and duplicating
// it here would double-regulate and false-positive on argument content.
function assertExecPolicy(command: string, args: readonly string[] = []): void {
  const ringRaw = getRegisteredEnvText('KYBERION_AGENT_RING');
  const ring = ringRaw !== undefined && ringRaw !== '' ? Number(ringRaw) : Number.NaN;
  const decision = policyEngine.evaluate({
    agentId: executionAgentId(),
    operation: 'execute_command',
    ...(describeOpaqueInstructionExecution(command, args) ?? {}),
    message: `Execute ${command}`,
    ...(Number.isFinite(ring) ? { agent_ring: ring } : {}),
  });
  if (!decision.allowed) {
    recordGovernanceAction(executionAgentId(), 'execute_command', `${command}:denied`, true);
    auditChain.recordDeferrable({
      agentId: executionAgentId(),
      ...tryPolicyDecisionAuditFields(
        {
          policy_id: decision.matchedPolicy ?? 'agent-policies',
          raw_verdict: decision.action,
          reason: decision.message || 'policy violation',
        },
        { action: 'policy_violation', result: 'failed', metadata: { command } }
      ),
      operation: 'execute_command',
    });
    throw new Error(
      `[POLICY_BLOCKED] execute_command denied (${command}): ${decision.message || 'policy violation'}`
    );
  }
}

type GovernedSyncExecOptions = {
  encoding: BufferEncoding | null;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer: number;
  input: string | Buffer | undefined;
  stdio: ['pipe', 'pipe', 'pipe'];
};

/**
 * Shared policy gate for every synchronous governed exec (generic and
 * shell-script helpers alike): rejects a `shell` option, runs the
 * sensitive-text and execute_command policy checks, and builds the
 * allowlisted env / timeout / maxBuffer options. It deliberately does NOT
 * receive or return the command itself, so the process-spawning call stays
 * in each public helper (see the CodeQL note on safeExecShellScript).
 */
function prepareGovernedSyncExec(
  command: string,
  args: readonly string[],
  options: SafeExecOptions
): GovernedSyncExecOptions {
  assertNoShellOption(options);
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd = process.cwd(),
    encoding = 'utf8',
    maxOutputMB = 10,
    env = {},
    input,
  } = options;

  assertSensitiveTextAllowed(`${command} ${args.join(' ')}`, 'execute');
  assertExecPolicy(command, args);
  return {
    encoding,
    cwd,
    env: options.inheritEnv === false ? { ...env } : buildSafeExecEnv(env),
    timeout: timeoutMs,
    maxBuffer: maxOutputMB * 1024 * 1024,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  };
}

const SHELL_SCRIPT_COMMANDS = new Set(['sh', 'bash', 'cmd']);
const SHELL_SCRIPT_FLAGS = new Set(['-c', '-lc', '/c', '/C']);

/**
 * The generic exec helpers never run a shell script. `sh -c <script>`,
 * `bash -lc <script>` and `cmd /c <command>` must go through
 * safeExecShellScript / safeExecShellScriptResult so the generic helpers
 * stay free of shell-interpreted argument lists (see the CodeQL note there).
 */
function assertNotShellScriptInvocation(command: string, args: readonly string[]): void {
  const base = (command.split(/[\\/]/).pop() || '').toLowerCase().replace(/\.exe$/, '');
  if (SHELL_SCRIPT_COMMANDS.has(base) && args.length > 0 && SHELL_SCRIPT_FLAGS.has(args[0])) {
    throw new Error(
      `[SECURITY] safeExec/safeExecResult/safeExecResultAsync/safeSpawn do not run shell scripts (${command} ${args[0]} ...). Use safeExecShellScript/safeExecShellScriptResult for intentional shell-script execution.`
    );
  }
}

/**
 * The exec-policy gate shared by every governed spawn: rejects shell-script
 * invocations, sensitive command text and policy-denied `execute_command`.
 * Exported for supervised long-running spawns (managed-process callers
 * with inherited stdio) that cannot go through `safeExecResult*` but must not
 * bypass the same checks; pair it with `buildSafeExecEnv()` for the child env.
 */
export function assertGovernedExec(command: string, args: readonly string[] = []): void {
  assertNotShellScriptInvocation(command, args);
  assertSensitiveTextAllowed(`${command} ${args.join(' ')}`, 'execute');
  assertExecPolicy(command, args);
}

type GovernedExecResult = {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: Error;
};

/**
 * Execute a command safely and return the full result (stdout, stderr, exit code).
 * Unlike safeExec, this does NOT throw on non-zero exit codes.
 */
export function safeExecResult(
  command: string,
  args: string[] = [],
  options: SafeExecOptions = {}
): GovernedExecResult {
  assertNotShellScriptInvocation(command, args);
  const execOptions = prepareGovernedSyncExec(command, args, options);
  try {
    const result = spawnSync(command, args, { ...execOptions, shell: false });

    return {
      stdout: (result.stdout as string) || '',
      stderr: (result.stderr as string) || '',
      status: result.status,
      error: result.error,
    };
  } catch (err: any) {
    return {
      stdout: '',
      stderr: err.message || '',
      status: err.status || 1,
      error: err,
    };
  }
}

/**
 * Execute a command asynchronously through the same governed boundary as
 * safeExecResult. This is used by independent validation gates so the runner
 * can overlap work without allowing feature code to bypass secure-io.
 * Set forceKillOnAbort for probes that must settle at their timeout or output cap.
 */
export function safeExecResultAsync(
  command: string,
  args: string[] = [],
  options: any = {}
): Promise<GovernedExecResult> {
  assertNotShellScriptInvocation(command, args);
  return runGovernedExecAsync(command, args, options, (spawnOptions) =>
    spawn(command, args, spawnOptions)
  );
}

function runGovernedExecAsync(
  command: string,
  args: string[],
  options: any,
  launch: (options: SpawnOptions) => ChildProcess
): Promise<GovernedExecResult> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd = process.cwd(),
    env = {},
    maxOutputMB = 10,
    input,
    forceKillOnAbort = false,
    signal,
  } = options;
  assertSensitiveTextAllowed(`${command} ${args.join(' ')}`, 'execute');
  assertExecPolicy(command, args);
  if (signal?.aborted) return Promise.reject(signal.reason);
  const ownProcessGroup = Boolean(signal) && platformFacts.family === 'posix';
  return new Promise((resolve) => {
    // `input` (like safeExecResult's) is written to stdin and closed; without
    // it stdin stays ignored.
    const withInput = input !== undefined;
    const child = launch({
      cwd,
      env: buildSafeExecEnv(env),
      shell: false,
      ...(ownProcessGroup ? { detached: true } : {}),
      stdio: [withInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const groupId = ownProcessGroup ? child.pid : undefined;
    if (groupId !== undefined) ownedGroups.trackOwnedProcessGroup(groupId);
    if (withInput && child.stdin) {
      // A child that exits before reading all of stdin must not crash the caller (EPIPE).
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const maxBytes = maxOutputMB * 1024 * 1024;
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;
    const finish = (result: GovernedExecResult): void => {
      if (settled) return;
      settled = true;
      if (groupId !== undefined) ownedGroups.releaseOwnedProcessGroup(groupId);
      signal?.removeEventListener('abort', cancel);
      resolve(result);
    };
    const kill = (killSignal: 'SIGTERM' | 'SIGKILL') => {
      if (ownProcessGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, killSignal);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
        }
      }
      child.kill(killSignal);
    };
    const closePipes = () => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const abort = (error: Error) => {
      kill(signal || forceKillOnAbort ? 'SIGKILL' : 'SIGTERM');
      if (!signal && !forceKillOnAbort) return;
      clearTimeout(timeout);
      // Descendants can inherit these pipes and delay the close event.
      closePipes();
      if (signal) return; // A cancellable caller waits for child termination.
      finish({
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        status: 1,
        error,
      });
    };
    const cancel = () => {
      clearTimeout(timeout);
      kill('SIGKILL');
      closePipes();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      abort(
        Object.assign(new Error(`command timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' })
      );
    }, timeoutMs);
    const append = (target: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBytes) {
        abort(
          Object.assign(new Error(`command output exceeded ${maxOutputMB}MB`), { code: 'ENOBUFS' })
        );
        return;
      }
      target.push(chunk);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk));
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk));
    child.on('error', (error) => {
      clearTimeout(timeout);
      finish({
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        status: 1,
        error,
      });
    });
    child.on('close', (status) => {
      clearTimeout(timeout);
      const outputError = outputBytes > maxBytes;
      const error = signal?.aborted
        ? signal.reason
        : timedOut
          ? new Error(`command timed out after ${timeoutMs}ms`)
          : outputError
            ? new Error(`command output exceeded ${maxOutputMB}MB`)
            : undefined;
      finish({
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        status: error ? 1 : status,
        ...(error ? { error } : {}),
      });
    });
  });
}

/**
 * Execute a command safely.
 */
export function safeExec(
  command: string,
  args: string[] = [],
  options: SafeExecOptions = {}
): string {
  assertNotShellScriptInvocation(command, args);
  const execOptions = prepareGovernedSyncExec(command, args, options);
  return execFileSync(command, args, { ...execOptions, shell: false }) as string;
}

/**
 * Shells that may run an intentional script through safeExecShellScript*.
 * Closed on purpose — add a member only when a caller needs it.
 */
export type SafeShell = 'sh' | '/bin/sh' | 'bash' | 'cmd';

declare const userLoginShellBrand: unique symbol;
/**
 * The operator's own login shell (from `$SHELL`), which by definition is not
 * a closed set. Only obtainable through resolveUserLoginShell so that a
 * non-literal shell stays an explicit, greppable choice at the call site.
 */
export type UserLoginShell = string & { readonly [userLoginShellBrand]: true };

/** Resolve `$SHELL`-style input to a UserLoginShell (`value || fallback`). */
export function resolveUserLoginShell(value: string | undefined, fallback: string): UserLoginShell {
  return (value || fallback) as UserLoginShell;
}

export interface SafeShellScriptOptions extends SafeExecOptions {
  /** POSIX shells only: run as a login shell (`-lc` instead of `-c`). */
  login?: boolean;
  /**
   * Extra argv after the script (POSIX: `$0`, `$1`, …; cmd: appended to the
   * command line, e.g. `start "" <target>`).
   */
  scriptArgs?: readonly string[];
}

function buildShellScriptArgv(
  shell: SafeShell | UserLoginShell,
  script: string,
  options: SafeShellScriptOptions
): { argv: string[]; execOptions: SafeExecOptions } {
  const { login, scriptArgs = [], ...execOptions } = options;
  if (!shell) throw new Error('[SECURITY] safeExecShellScript requires a shell');
  const isCmd = shell === 'cmd';
  if (isCmd && login) {
    throw new Error('[SECURITY] safeExecShellScript: `login` is not supported for cmd');
  }
  const flag = isCmd ? '/c' : login ? '-lc' : '-c';
  return { argv: [flag, script, ...scriptArgs], execOptions };
}

/**
 * Run an intentional shell script (`sh -c`, `bash -lc`, `cmd /c`) and return
 * stdout; throws on a non-zero exit like safeExec.
 *
 * Why separate from safeExec: CodeQL's IndirectCommandArgument
 * (js/shell-command-constructed-from-input) treats a process call's whole
 * argument list as shell-interpreted as soon as ANY caller type-flows a
 * shell literal (sh/bash/cmd) plus a `-c`/`/c` argument into it. That check
 * is context-insensitive over a helper's parameters, so a single `bash -lc`
 * caller of safeExec used to taint every path-concatenating safeExec caller
 * in the repo. Keeping shell scripts on their own execFileSync/spawnSync
 * call sites confines that analysis to genuine shell-script callers. The
 * policy gate (sensitive text, execute_command policy, env allowlist,
 * timeout, maxBuffer) is shared via prepareGovernedSyncExec.
 */
export function safeExecShellScript(
  shell: SafeShell | UserLoginShell,
  script: string,
  options: SafeShellScriptOptions = {}
): string {
  const { argv, execOptions } = buildShellScriptArgv(shell, script, options);
  const prepared = prepareGovernedSyncExec(shell, argv, execOptions);
  return execFileSync(shell, argv, { ...prepared, shell: false }) as string;
}

/**
 * safeExecShellScript counterpart of safeExecResult: returns stdout, stderr
 * and the exit code without throwing on a non-zero exit.
 */
export function safeExecShellScriptResult(
  shell: SafeShell | UserLoginShell,
  script: string,
  options: SafeShellScriptOptions = {}
): {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: Error;
} {
  const { argv, execOptions } = buildShellScriptArgv(shell, script, options);
  const prepared = prepareGovernedSyncExec(shell, argv, execOptions);
  try {
    const result = spawnSync(shell, argv, { ...prepared, shell: false });
    return {
      stdout: (result.stdout as string) || '',
      stderr: (result.stderr as string) || '',
      status: result.status,
      error: result.error,
    };
  } catch (err: any) {
    return {
      stdout: '',
      stderr: err.message || '',
      status: err.status || 1,
      error: err,
    };
  }
}

/** Run an intentional shell script through the cancellable command transport. */
export async function safeExecShellScriptResultAsync(
  shell: SafeShell | UserLoginShell,
  script: string,
  options: SafeShellScriptOptions & { signal: AbortSignal }
) {
  const { argv, execOptions } = buildShellScriptArgv(shell, script, options);
  // Keep shell argv on its own spawn site, as in the synchronous helpers.
  const result = await runGovernedExecAsync(shell, argv, execOptions, (spawnOptions) =>
    // codeql[js/shell-command-injection-from-environment]
    spawn(shell, argv, spawnOptions)
  );
  options.signal.throwIfAborted();
  return result;
}

export async function safeExecShellScriptAsync(
  shell: SafeShell | UserLoginShell,
  script: string,
  options: SafeShellScriptOptions & { signal: AbortSignal }
): Promise<string> {
  const result = await safeExecShellScriptResultAsync(shell, script, options);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(result.stderr.trim() || `Shell script exited with status ${result.status}`);
  return result.stdout;
}

/**
 * Start a long-lived helper through the same command and policy boundary as
 * safeExec. Callers own the returned process and must stop it explicitly.
 * This is intentionally the only async process-spawn escape hatch exposed to
 * core modules; direct node:child_process imports are not allowed at feature
 * boundaries.
 */
export function safeSpawn(
  command: string,
  args?: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean }
): ChildProcessWithoutNullStreams;
export function safeSpawn(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    detached?: boolean;
    stdio: SpawnOptions['stdio'];
  }
): ChildProcess;
export function safeSpawn(
  command: string,
  args: string[] = [],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    detached?: boolean;
    stdio?: SpawnOptions['stdio'];
  } = {}
): ChildProcess {
  assertNotShellScriptInvocation(command, args);
  assertSensitiveTextAllowed(`${command} ${args.join(' ')}`, 'execute');
  assertExecPolicy(command, args);
  return spawn(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: buildSafeExecEnv(options.env ?? {}),
    shell: false,
    ...(options.detached === undefined ? {} : { detached: options.detached }),
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Validate a URL against SSRF and protocol restrictions.
 */
export function validateUrl(url: string, options?: { allowLocalNetwork?: boolean }): string {
  if (!url) {
    throw new Error('Missing or invalid URL');
  }

  assertSandboxNetworkAllowed(url);

  try {
    const parsed = new URL(url);

    // Protocol whitelist
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }

    // SSRF protection: Block private IP ranges and localhost
    const hostname = parsed.hostname.toLowerCase();
    const normalizedHostname = hostname.replace(/^\[(.*)\]$/, '$1');
    const blockedHostnames = ['localhost', '127.0.0.1', '0.0.0.0', '::', '::1'];

    const allowLocal =
      options?.allowLocalNetwork === true ||
      getRegisteredEnvBool('KYBERION_ALLOW_LOCAL_NETWORK') === true;

    if (blockedHostnames.includes(normalizedHostname)) {
      if (allowLocal) return url;
      throw new Error(`Blocked URL: ${hostname}`);
    }

    // Basic private IP range detection (IPv4)
    if (
      /^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|192\.168\.)/.test(normalizedHostname)
    ) {
      if (allowLocal) return url;
      throw new Error(`Blocked URL: Private IP range (${hostname})`);
    }

    // IPv6 loopback / link-local / unique-local / IPv4-mapped loopback
    if (
      normalizedHostname.startsWith('fe80:') ||
      normalizedHostname.startsWith('fc') ||
      normalizedHostname.startsWith('fd') ||
      normalizedHostname.startsWith('::ffff:7f00:') ||
      normalizedHostname.startsWith('::ffff:127.')
    ) {
      if (allowLocal) return url;
      throw new Error(`Blocked URL: Private IP range (${hostname})`);
    }

    return url;
  } catch (err: any) {
    if (err.message.includes('Blocked URL') || err.message.includes('Unsupported protocol')) {
      throw err;
    }
    throw new Error(`Invalid URL: ${url}`);
  }
}

/**
 * Sanitize a string for safe use in file paths.
 */
export function sanitizePath(input: string): string {
  if (!input || typeof input !== 'string') return '';
  // Collapse traversal segments until stable — a single pass can leave a new
  // `../` behind (e.g. `....//`), which CodeQL's incomplete-sanitization rule
  // and every consumer of this helper both treat as an unsafe outcome.
  let s = input.replace(/\0/g, '');
  let prev: string;
  do {
    prev = s;
    s = s.replace(/\.\.[/\\]/g, '');
  } while (s !== prev);
  return s.replace(/^[/\\]+/, '');
}

/**
 * Writes an artifact and returns a HAP.
 */
export function writeArtifact(filePath: string, data: string | Buffer, format: string) {
  const hash = sha256Hex(data);
  safeWriteFile(filePath, data);
  return {
    path: filePath,
    hash,
    format,
    size_bytes: data.length,
    timestamp: nowIso(),
  };
}

// Alias for compatibility
export const safeAppendFile = safeAppendFileSync;
export const safeUnlink = safeUnlinkSync;

/**
 * Safely read a directory with permission validation.
 */
export function safeReaddir(dirPath: string): string[] {
  assertSensitiveMetadataAllowed(dirPath, isSensitivePathMediated());
  const resolved = pathResolver.resolve(dirPath);
  // A relative path resolves against the project root, not the cwd: judge that
  // too, since the descriptor opened at the authorized canonical is not re-judged.
  assertSensitiveMetadataAllowed(resolved, isSensitivePathMediated());
  const check = validateReadPermission(resolved);
  if (!check.allowed) {
    throw new Error(
      `[ROLE_VIOLATION] Role is NOT authorized to read directory '${dirPath}'. ${check.reason || ''} See knowledge/product/governance/security-policy.json for allowed paths.`
    );
  }
  // A listing is metadata: the descriptor opened at the canonical path the
  // checks above authorized is not re-judged as a content read.
  const canonical = assertCanonicalReadable(resolved, dirPath, 'follow');
  return readdirVetted(resolved, dirPath, canonical);
}

/**
 * Safely get file status with permission validation.
 */
export function safeStat(filePath: string): fs.Stats {
  assertSensitivePathAllowed(filePath, 'read', isSensitivePathMediated());
  const resolved = pathResolver.resolve(filePath);
  const check = validateReadPermission(resolved, 'metadata');
  if (!check.allowed) {
    throw new Error(
      `[ROLE_VIOLATION] Role is NOT authorized to stat path '${filePath}'. ${check.reason || ''} See knowledge/product/governance/security-policy.json for allowed paths.`
    );
  }
  assertCanonicalReadable(resolved, filePath, 'follow', 'metadata');
  // Pinned to what was stat'ed (and hard-link checked), like a read.
  return statVetted(resolved, filePath, 'metadata');
}

/**
 * Safely get symbolic-link-aware file status with permission validation.
 */
export function safeLstat(filePath: string): fs.Stats {
  const resolved = guardReadPath(
    filePath,
    (reason) =>
      `[ROLE_VIOLATION] Role is NOT authorized to lstat path '${filePath}'. ${reason || ''} See knowledge/product/governance/security-policy.json for allowed paths.`,
    'leaf',
    'metadata'
  );
  // `resolved` passed validateReadPermission + assertCanonicalReadable above;
  // this wrapper IS the path-injection sanitizer boundary.
  return fs.lstatSync(resolved);
}

/**
 * Safely read a symbolic link target with permission validation.
 */
export function safeReadlink(filePath: string): string {
  assertSensitivePathAllowed(filePath, 'read', isSensitivePathMediated());
  const resolved = pathResolver.resolve(filePath);
  const check = validateReadPermission(resolved);
  if (!check.allowed) {
    throw new Error(
      `[ROLE_VIOLATION] Role is NOT authorized to readlink path '${filePath}'. ${check.reason || ''} See knowledge/product/governance/security-policy.json for allowed paths.`
    );
  }
  assertCanonicalReadable(resolved, filePath, 'leaf');
  return fs.readlinkSync(resolved);
}

/**
 * Read-only filesystem capacity for the volume holding `targetPath`.
 * Used by the WS-06 workspace disk budget to enforce a free-space floor.
 */
export function safeStatfs(targetPath: string): { freeBytes: number; totalBytes: number } {
  assertSensitivePathAllowed(targetPath, 'read', isSensitivePathMediated());
  const resolved = pathResolver.resolve(targetPath);
  const check = validateReadPermission(resolved);
  if (!check.allowed) {
    throw new Error(
      `[ROLE_VIOLATION] Role is NOT authorized to statfs path '${targetPath}'. ${check.reason || ''} See knowledge/product/governance/security-policy.json for allowed paths.`
    );
  }
  assertCanonicalReadable(resolved, targetPath, 'follow');
  const stats = fs.statfsSync(resolved);
  return {
    freeBytes: Number(stats.bavail) * Number(stats.bsize),
    totalBytes: Number(stats.blocks) * Number(stats.bsize),
  };
}

registerEnvironmentRegistryReader(() =>
  secureLoadJsonIfPresent<{
    entries?: Array<{
      name: string;
      type: 'string' | 'boolean' | 'number' | 'enum' | 'path';
      enum?: string[];
    }>;
  }>(pathResolver.rootResolve('knowledge/product/governance/env-registry.json'))
);
registerFoundationIo({
  loadJson: secureLoadJson,
  loadJsonIfPresent: secureLoadJsonIfPresent,
  appendFile: (filePath, content) => safeAppendFileSync(filePath, content),
  createExclusiveFile: (filePath, content) => safeCreateExclusiveFileSync(filePath, content),
  exists: safeExistsSync,
  readFile: (filePath, options) =>
    safeReadFile(filePath, { ...options, encoding: 'utf8' }) as string,
  stat: safeStat,
  readRange: safeReadFileRange,
  openRangeReader: openSafeRangeReader,
  writeFile: (filePath, content, options) =>
    options ? safeWriteFile(filePath, content, options) : safeWriteFile(filePath, content),
});

// Test and plugin adapters may expose a deliberately reduced audit-chain
// surface. Optional chaining does not protect a Vitest namespace proxy from
// a missing named export, so resolve optional registrations behind a guarded
// lookup and keep secure-io initialization fail-closed but non-fragile.
function registerOptionalAuditIo(name: string, io: unknown): void {
  try {
    const register = (auditChainModule as unknown as Record<string, unknown>)[name];
    if (typeof register === 'function') (register as (value: unknown) => void)(io);
  } catch {
    // A reduced adapter simply has no corresponding integration seam.
  }
}

registerOptionalAuditIo('registerAuditChainIo', {
  read: (filePath) => safeReadFile(filePath, { encoding: 'utf8' }) as string,
  loadJson: secureLoadJson,
  exists: safeExistsSync,
  mkdir: (dirPath) => safeMkdir(dirPath, { recursive: true }),
  readdir: safeReaddir,
  append: (filePath, content) => safeAppendFileSync(filePath, content),
  assertSafePath: (filePath, options) => assertSafeRepositoryPath(filePath, options),
  // Range access keeps appends and seeding independent of the daily file size.
  size: (filePath) => (safeExistsSync(filePath) ? safeStat(filePath).size : undefined),
  readRange: safeReadFileRange,
});
registerOptionalAuditIo('registerChainIntegrityIo', {
  exists: safeExistsSync,
  read: (filePath) => safeReadFile(filePath, { encoding: 'utf8' }) as string,
  mkdir: (dirPath) => safeMkdir(dirPath, { recursive: true }),
  createExclusive: (filePath, content) => safeCreateExclusiveFileSync(filePath, content),
  chmod: safeChmodSync,
});
registerOptionalAuditIo('registerLockIo', {
  exists: safeExistsSync,
  mkdir: (dirPath) => safeMkdir(dirPath, { recursive: true }),
  createExclusive: (filePath, content) => safeCreateExclusiveFileSync(filePath, content),
  publishExclusive: (filePath, content) => safePublishExclusiveFileSync(filePath, content),
  ageMs: safeFileAgeMs,
  rename: safeMoveSync,
  linkExclusive: safeLinkExclusiveSync,
  readdir: safeReaddir,
  unlink: safeUnlinkSync,
  loadJson: secureLoadJson,
  sameFile: (a, b) => {
    const [x, y] = [safeLstat(a), safeLstat(b)];
    return x.ino !== 0 && x.dev === y.dev && x.ino === y.ino;
  },
});
secureIoInitialized = true;
