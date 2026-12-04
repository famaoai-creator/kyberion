import { currentExecutionScope } from '../foundation/execution-scope.js';
import { executionAuthorityContext } from '../foundation/execution-authority-context.js';
import { createLogger } from '../logger.js';
import { isValidTenantSlug } from '../entity-scope.js';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { isVitestProcess } from '../foundation/env.js';
import { parseSafeJsonInput } from '../foundation/safe-json.js';
import { isRecord } from '../foundation/text.js';
import { nowIso } from '../foundation/time.js';
import { rootDir } from '../path-resolver.js';
import { TENANT_AUDIT_MIRROR_ROOT_PATH } from '../foundation/runtime-state-roots.js';
import { withLockSync } from '../foundation/lock-utils.js';
export { registerLockIo } from '../foundation/lock-utils.js';
import {
  computeAuditEntryHash,
  createChainAlgTracker,
  GENESIS_HASH,
  getAuditChainKeyId,
  resolveAuditChainKey,
  type ChainAlg,
  verifyAuditEntryHash,
} from './chain-integrity.js';
export { registerChainIntegrityIo } from './chain-integrity.js';
import {
  bindEventScopeToExecution,
  eventScopeMatches,
  normalizeEventScope,
  parseEventScopeFromRecord,
  type EventScope,
  type EventScopeFilter,
  type EventScopeInput,
} from '../event/event-scope.js';
import { parseActorRef, type ActorRef } from '../contracts/actor.js';
import {
  fileEndsWithNewline,
  readLastJsonLine,
  streamTextLines,
  type JsonlByteSource,
  type JsonlScanOptions,
} from '../storage/jsonl-read.js';

const logger = createLogger('audit-chain');

type AuditRecordInput = Omit<AuditEntry, 'id' | 'timestamp' | 'previousHash' | 'currentHash'>;

/** A record checked against the identity it was made under, ready to append. */
interface PreparedAuditRecord {
  entry: AuditRecordInput;
  requestedTenantSlug: string | undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Hash-Chained Audit Trail v1.0
 *
 * Keyed hash-chain (HMAC-SHA256) for tamper detection and continuous verification.
 * Note: Off-box notarization and WORM storage are not yet supported.
 */

export interface AuditEntry {
  id: string;
  timestamp: string;
  agentId: string;
  action: string;
  operation: string;
  result: 'allowed' | 'denied' | 'error' | 'completed' | 'failed';
  reason?: string;
  correlationId?: string;
  metadata?: Record<string, any>;
  compliance?: {
    framework: string;
    control: string;
  };
  /**
   * Tenant slug — populated when the active execution is bound to a
   * specific tenant. Used by audit-forwarder filter stages to route
   * tenant-scoped events to per-tenant SIEMs without leakage. Empty /
   * undefined = tenant-agnostic (cross-tenant tooling).
   * Schema-additive: legacy entries without this field remain valid.
   */
  tenantSlug?: string;
  /** Canonical system/tenant/entity scope; tenantSlug is a legacy flat alias. */
  scope?: EventScope;
  /**
   * FD-10: "who did this" in the one actor vocabulary (`actor.ts`).
   * Additive — `agentId` remains the free-string identifier every existing
   * caller and reader already relies on; `actor` is populated only by
   * callers that have a structured {@link ActorRef} on hand. Entries without
   * it (every entry recorded before FD-10, and any caller that still only
   * has a string) hash exactly as before: the field is omitted from the
   * object entirely rather than set to `undefined`, so `JSON.stringify`
   * produces byte-identical output for the hash chain.
   */
  actor?: ActorRef;
  chain_alg?: ChainAlg;
  chain_key_id?: string;
  previousHash: string;
  currentHash: string;
}

function persistedString(
  record: Record<string, unknown>,
  key: string,
  options: { nullable?: boolean; optional?: boolean } = {}
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    if (options.optional) return undefined;
    throw new Error(`audit.${key} must be a non-empty string`);
  }
  if (options.nullable && value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`audit.${key} must be a non-empty string`);
  }
  return value;
}

/**
 * Validate the persisted shape before a mirror or projection treats JSON as
 * an AuditEntry. Hash verification remains the caller's responsibility; this
 * boundary only prevents malformed records from becoming typed evidence.
 */
export function normalizePersistedAuditEntry(value: unknown): AuditEntry {
  if (!isRecord(value)) throw new Error('audit entry must be a JSON object');

  const id = persistedString(value, 'id');
  const timestamp = persistedString(value, 'timestamp');
  const agentId = persistedString(value, 'agentId');
  const action = persistedString(value, 'action');
  const operation = persistedString(value, 'operation');
  const previousHash = persistedString(value, 'previousHash');
  const currentHash = persistedString(value, 'currentHash');
  const result = value.result;
  if (
    result !== 'allowed' &&
    result !== 'denied' &&
    result !== 'error' &&
    result !== 'completed' &&
    result !== 'failed'
  ) {
    throw new Error('audit.result is invalid');
  }

  const reason = persistedString(value, 'reason', { nullable: true, optional: true });
  const correlationId = persistedString(value, 'correlationId', { nullable: true, optional: true });
  const tenantSlug = persistedString(value, 'tenantSlug', { nullable: true, optional: true });
  const chainKeyId = persistedString(value, 'chain_key_id', { nullable: true, optional: true });

  const metadata = value.metadata;
  if (metadata !== undefined && !isRecord(metadata)) {
    throw new Error('audit.metadata must be an object');
  }
  const compliance = value.compliance;
  if (value.compliance !== undefined) {
    if (!isRecord(compliance)) throw new Error('audit.compliance must be an object');
    persistedString(compliance, 'framework');
    persistedString(compliance, 'control');
  }
  const scope = value.scope;
  if (scope !== undefined && !isRecord(scope)) {
    throw new Error('audit.scope must be an object');
  }
  // FD-10: additive and tolerant — a malformed/unparseable `actor` must not
  // fail an otherwise-valid legacy entry (it is advisory "who did this"
  // metadata, not part of the hash-chain integrity contract). Absent or
  // unparseable both normalize to "no actor", same as any entry recorded
  // before this field existed.
  const actor = value.actor !== undefined ? (parseActorRef(value.actor) ?? undefined) : undefined;
  if (
    value.chain_alg !== undefined &&
    value.chain_alg !== 'sha256' &&
    value.chain_alg !== 'hmac-sha256'
  ) {
    throw new Error('audit.chain_alg is invalid');
  }

  return {
    id: id!,
    timestamp: timestamp!,
    agentId: agentId!,
    action: action!,
    operation: operation!,
    result,
    ...(reason ? { reason } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(compliance !== undefined ? { compliance: compliance as AuditEntry['compliance'] } : {}),
    ...(tenantSlug ? { tenantSlug } : {}),
    ...(scope !== undefined ? { scope: scope as AuditEntry['scope'] } : {}),
    ...(actor ? { actor } : {}),
    ...(value.chain_alg !== undefined
      ? { chain_alg: value.chain_alg as AuditEntry['chain_alg'] }
      : {}),
    ...(chainKeyId ? { chain_key_id: chainKeyId } : {}),
    previousHash: previousHash!,
    currentHash: currentHash!,
  };
}

export interface AuditVerifyOptions {
  since?: string;
  /** Treat every unkeyed (`sha256`) entry as a finding, not only a downgrade. */
  requireKeyed?: boolean;
}

export interface AuditVerifyResult {
  valid: number;
  corrupted: string[];
  total: number;
  checkedFiles?: string[];
  boundaryLimited?: boolean;
  /** Unkeyed (`sha256`) entries checked: a legacy prefix anyone could recompute. */
  unkeyed?: number;
}

/** Secure I/O capabilities supplied by the secure-io boundary. */
/**
 * Append one record as its own line. A file whose tail lacks a newline (a torn
 * append, or a planted fragment) would otherwise swallow this record into one
 * unparseable line; the fragment stays its own invalid line for verify.
 */
function appendRecordLine(io: AuditChainIo, filePath: string, entry: AuditEntry): void {
  let separator = '';
  try {
    // Last byte only: the append cost never grows with the daily file.
    if (io.exists(filePath) && !fileEndsWithNewline(filePath, auditScan(io))) separator = '\n';
  } catch {
    // An unreadable tail must not cost the record: readers skip blank lines.
    separator = '\n';
  }
  io.append(filePath, `${separator}${JSON.stringify(entry)}\n`);
}

export interface AuditChainIo {
  read(filePath: string): string;
  /**
   * Size in bytes, undefined when missing. With {@link AuditChainIo.readRange}
   * it lets the chain read a daily file's tail in fixed chunks (secure-io
   * `safeStat` / `safeReadFileRange`). A reduced adapter without them falls
   * back to `read` — correct, but its cost grows with the file.
   */
  size?(filePath: string): number | undefined;
  readRange?(filePath: string, position: number, length: number): Buffer;
  loadJson<T>(filePath: string): T;
  exists(filePath: string): boolean;
  mkdir(dirPath: string): void;
  readdir(dirPath: string): string[];
  append(filePath: string, content: string): void;
  assertSafePath(
    filePath: string,
    options?: { allowMissingLeaf?: boolean; rootDir?: string }
  ): string;
}

let auditIo: AuditChainIo | undefined;

/** Range-read options for tail / stream scans (tests inject a small chunk size). */
let auditScanOptions: JsonlScanOptions = {};

/** Test seam: override the chain's range-read options (pass `{}` to reset). */
export function setAuditChainScanOptionsForTests(options: JsonlScanOptions): void {
  auditScanOptions = { ...options };
}

/**
 * Byte source over the registered audit I/O. Range reads when the adapter has
 * them; otherwise one cached `read` per scan (reduced test/plugin adapters).
 */
function auditByteSource(io: AuditChainIo): JsonlByteSource {
  if (io.size && io.readRange) {
    const { size, readRange } = io;
    return {
      size: (filePath) => (io.exists(filePath) ? size.call(io, filePath) : undefined),
      readRange: (filePath, position, length) => readRange.call(io, filePath, position, length),
    };
  }
  const cache = new Map<string, Buffer>();
  const bytes = (filePath: string): Buffer | undefined => {
    if (!cache.has(filePath)) {
      if (!io.exists(filePath)) return undefined;
      cache.set(filePath, Buffer.from(io.read(filePath), 'utf8'));
    }
    return cache.get(filePath);
  };
  return {
    size: (filePath) => bytes(filePath)?.length,
    readRange: (filePath, position, length) =>
      bytes(filePath)?.subarray(position, position + length) ?? Buffer.alloc(0),
  };
}

function auditScan(io: AuditChainIo): JsonlScanOptions {
  return { ...auditScanOptions, source: auditByteSource(io) };
}

/**
 * A refusal by the caller's own access scope (role grant, request resource
 * ceiling, store capability) — secure-io's governed denial, not a property of
 * the file. OS-level errors (EACCES, EIO) carry an errno code and are not this.
 */
function isAccessDenial(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException | undefined)?.code) return false;
  // Only secure-io's own scope denials — any other coded fault must refuse.
  return /\[SECURITY\] Read access denied|\[ROLE_VIOLATION\]/u.test(errorMessage(error));
}

/**
 * Last record of one daily file plus the count of malformed lines skipped to
 * reach it. The range reader refuses a symlinked daily file, which appends
 * (and the pre-range reader) follow; such a file is read whole through `read`
 * instead of being treated as unreadable.
 */
function readSeedTail(
  io: AuditChainIo,
  filePath: string
): { last: AuditEntry | null; skipped: number } {
  const scan = (options: JsonlScanOptions) => {
    let skipped = 0;
    const last = readLastJsonLine<AuditEntry>(filePath, {
      ...options,
      map: (value) => normalizePersistedAuditEntry(value),
      onMalformed: () => {
        skipped++;
      },
    });
    return { last, skipped };
  };
  try {
    return scan(auditScan(io));
  } catch (err) {
    if (!/Refusing to read symbolic link/u.test(errorMessage(err))) throw err;
    const bytes = Buffer.from(io.read(filePath), 'utf8');
    return scan({
      ...auditScanOptions,
      source: {
        size: () => bytes.length,
        readRange: (_file, position, length) => bytes.subarray(position, position + length),
      },
    });
  }
}

/**
 * {@link readSeedTail}, or undefined when the file is gone — deleted or
 * rotated between the directory listing and the read (ENOENT, or a scan that
 * saw it disappear). A file replaced mid-scan is read once more.
 */
function readSeedTailUnlessGone(
  io: AuditChainIo,
  filePath: string
): { last: AuditEntry | null; skipped: number } | undefined {
  for (let attempt = 0; ; attempt++) {
    try {
      return readSeedTail(io, filePath);
    } catch (err) {
      const code = (err as { code?: unknown } | undefined)?.code;
      if (code === 'ENOENT') return undefined;
      if (code !== 'JSONL_SOURCE_CHANGED') throw err;
      if (!io.exists(filePath)) return undefined;
      if (attempt > 0) throw err;
    }
  }
}

/** Numeric suffix of an `AUD-<time>-<n>` id: the writer's entry counter at that record. */
function auditIdCounter(id: string): number | undefined {
  const match = id.match(/-(\d+)$/);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

type AuditForwarderPublisher = (entry: AuditEntry) => Promise<void> | void;
let auditForwarderPublisher: AuditForwarderPublisher | undefined;

/**
 * Register the optional SIEM publisher without making the audit chain import
 * the forwarder implementation. The forwarder depends on network redaction,
 * which depends on secure-io; keeping this seam here preserves the one-way
 * foundation dependency graph.
 */
export function registerAuditForwarderPublisher(publisher: AuditForwarderPublisher): () => void {
  auditForwarderPublisher = publisher;
  return () => {
    if (auditForwarderPublisher === publisher) auditForwarderPublisher = undefined;
  };
}

/**
 * Inter-process lock every append holds while it writes the master chain and
 * the tenant mirror. A writer that must see no append in between (mirror
 * reconcile, tenant rename, retention archive) holds it too, through
 * {@link withAuditChainLock}.
 */
export const AUDIT_CHAIN_LOCK_ID = 'audit-chain-global';

let auditLockDepth = 0;
let deferredAppends: Array<() => void> = [];
let flushingDeferred = false;

/**
 * Runs `fn` holding the audit chain lock. The lock is not reentrant: a plain
 * `record()` inside fails at once with AUDIT_REENTRANT instead of waiting out
 * the lock timeout on itself. `recordDeferrable()` inside is queued and
 * appended right after the lock is released.
 */
export function withAuditChainLock<T>(fn: () => T): T {
  if (auditLockDepth > 0) {
    throw new Error(
      '[AUDIT_REENTRANT] this process already holds the audit chain lock — record the entry after the locked section ends'
    );
  }
  try {
    return withLockSync(AUDIT_CHAIN_LOCK_ID, () => {
      auditLockDepth++;
      try {
        return fn();
      } finally {
        auditLockDepth--;
      }
    });
  } finally {
    flushDeferredAppends();
  }
}

/** Whether this process is inside {@link withAuditChainLock}. */
export function holdsAuditChainLock(): boolean {
  return auditLockDepth > 0;
}

function flushDeferredAppends(): void {
  if (flushingDeferred || auditLockDepth > 0 || deferredAppends.length === 0) return;
  flushingDeferred = true;
  try {
    const pending = deferredAppends;
    deferredAppends = [];
    for (const append of pending) {
      try {
        append();
      } catch (err) {
        logger.warn(
          `[AUDIT_CHAIN] deferred audit entry failed — ${errorMessage(err)} | the entry was not appended`
        );
      }
    }
    // An append that defers again would loop (a mirror write denied on every
    // try); that entry is dropped, and the master already holds the first one.
    if (deferredAppends.length > 0) {
      logger.warn(
        `[AUDIT_CHAIN] dropped ${deferredAppends.length} audit entr${deferredAppends.length === 1 ? 'y' : 'ies'} deferred while flushing — deferral does not nest`
      );
      deferredAppends = [];
    }
  } finally {
    flushingDeferred = false;
  }
}

/**
 * Runs audit-owned persistence as its existing writer, bound to the captured tenant.
 * The exported seam keeps its legacy mirror name for bootstrap compatibility.
 * authority.ts registers it (the audit chain sits below authority in the
 * import graph, so it cannot import withExecutionContext itself).
 */
export type TenantMirrorWriterContext = <T>(tenantSlug: string, fn: () => T) => T;
let tenantMirrorWriterContext: TenantMirrorWriterContext | undefined;

/**
 * G17: the tenant mirror (active/shared/runtime/audit-mirror/confidential/{slug}/) is part of the chain's own
 * persistence, like the master file. Writing it under the caller's identity
 * failed whenever the caller was inside a narrow store-writer assumption (e.g.
 * work coordination as infrastructure_sentinel), which left the mirror short
 * of the master chain (tenant_mirror_count_mismatch).
 */
export function registerTenantMirrorWriterContext(context: TenantMirrorWriterContext): void {
  tenantMirrorWriterContext = context;
}

function asAuditStoreWriter<T>(tenantSlug: string, fn: () => T): T {
  if (!tenantMirrorWriterContext) return fn();
  const context = executionAuthorityContext.getStore();
  return tenantMirrorWriterContext(tenantSlug, () =>
    executionAuthorityContext.run({ ...context, auditStorePersistence: true }, fn)
  );
}

/**
 * Read-side counterpart of the writer seam. The mirror is the chain's own
 * store in both directions, so verification must not depend on the caller's
 * own grants either: authority.ts binds this to `audit_mirror_reader`, the
 * declared tenant-bound reader grant of the mirror store. Tenant-bound like
 * `tenant_ledger_store` (D9): a caller bound to another tenant cannot bind it
 * ([ROLE_TENANT_SCOPE_MISMATCH]), and the verifier withholds that partition
 * rather than reading it.
 */
export type TenantMirrorReaderContext = <T>(tenantSlug: string, fn: () => T) => T;
let tenantMirrorReaderContext: TenantMirrorReaderContext | undefined;

/**
 * Registers the reader seam and returns a restore function. An unregistered
 * seam is fail-closed: `asAuditStoreReader` refuses rather than falling back
 * to the caller's identity — a mirror verify must never borrow whatever
 * grants the caller happens to hold.
 */
export function registerTenantMirrorReaderContext(
  context: TenantMirrorReaderContext | undefined
): () => void {
  const previous = tenantMirrorReaderContext;
  tenantMirrorReaderContext = context;
  return () => {
    tenantMirrorReaderContext = previous;
  };
}

function asAuditStoreReader<T>(tenantSlug: string, fn: () => T): T {
  if (!tenantMirrorReaderContext) {
    throw new Error(
      '[TENANT_MIRROR_READER_UNAVAILABLE] tenant mirror reader seam is not registered — this build cannot bind the audit_mirror_reader grant'
    );
  }
  return tenantMirrorReaderContext(tenantSlug, fn);
}

/**
 * A mirror-verify error that means "this process may not verify that
 * partition": the tenant binding was refused (bound caller, another tenant),
 * the process may not issue the reader grant, or this build never registered
 * the reader seam (fail-closed — never read under the caller's identity).
 * Inside the reader grant the reads are always authorized, so any other
 * error is a real fault and propagates. The partition is counted as withheld
 * and never read, like the D9 tenant-ledger semantics.
 */
function isMirrorVerifyScopeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ROLE_TENANT_SCOPE_(MISMATCH|REQUIRED)|ROLE_ASSUMPTION_DENIED|STORE_GRANT_UNKNOWN|TENANT_MIRROR_READER_UNAVAILABLE/u.test(
    message
  );
}

function testAuditChainIo(): AuditChainIo | undefined {
  if (!isVitestProcess()) return undefined;
  return (
    globalThis as typeof globalThis & {
      __kyberionVitestIo?: { auditIo?: AuditChainIo };
    }
  ).__kyberionVitestIo?.auditIo;
}
let auditChainInstance: AuditChainImpl | undefined;

/**
 * Install the secure persistence boundary after both modules have initialized.
 * Returns a restore function that reinstalls the previous boundary (if `io` is
 * still the installed one), so a suite that swaps in a fixture can undo it.
 */
export function registerAuditChainIo(io: AuditChainIo): () => void {
  const previous = auditIo;
  auditIo = io;
  auditChainInstance?.initializeFromDisk();
  return () => {
    if (auditIo !== io) return;
    auditIo = previous;
    if (previous) auditChainInstance?.initializeFromDisk();
  };
}

/** Mirrors are confidential: tenant audit entries never land in a public partition. */
function tenantMirrorRoot(root: string): string {
  const mirror = path.join(root, TENANT_AUDIT_MIRROR_ROOT_PATH, 'confidential');
  return typeof pathResolver.vitestLivePath === 'function'
    ? pathResolver.vitestLivePath(mirror)
    : mirror;
}

function safeAuditPath(
  filePath: string,
  options: { allowMissingLeaf?: boolean } = {}
): string | null {
  if (!auditIo) return null;
  try {
    return auditIo.assertSafePath(filePath, options);
  } catch {
    return null;
  }
}

class AuditChainImpl {
  private lastHash: string = GENESIS_HASH;
  private entryCount: number = 0;
  /** Why the newest daily file could not be read at the last seed (appends refuse). */
  private seedFault: string | undefined;
  /** Why the caller's own access scope denied the last seed read (appends refuse). */
  private seedDenied: string | undefined;
  private auditDir: string;
  private static readonly AUDIT_FILE_RE = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/;

  constructor() {
    auditIo ||= testAuditChainIo();
    // Under Vitest this resolves into the vitest-live sandbox (path-resolver),
    // so test events never land in the operator's real audit evidence.
    // (Suites that partially mock path-resolver lack vitestLivePath; they
    // already point rootDir at a fixture tree, so the plain path is correct.)
    const auditDir = path.join(pathResolver.rootDir(), 'active', 'shared', 'logs', 'audit');
    this.auditDir =
      typeof pathResolver.vitestLivePath === 'function'
        ? pathResolver.vitestLivePath(auditDir)
        : auditDir;
  }

  initializeFromDisk(): void {
    this.seedFromDisk();
  }

  /**
   * Append a new audit entry to the chain.
   * Auto-populates `tenantSlug` from the active identity context unless
   * the caller has already supplied one.
   */
  record(entry: AuditRecordInput): AuditEntry {
    return this.append(this.prepare(entry));
  }

  /**
   * `record()` whose master-chain write must land: a failed persistence throws
   * (`[AUDIT_CHAIN_PERSIST_FAILED]`) instead of only being logged. For a caller
   * that refuses its action when the record is lost (a store grant disclosure,
   * S4 / scope model P4). The tenant mirror stays best effort, as for `record()`.
   * The entry is checked against the caller's identity and scope here; only the
   * append runs inside `persistence` (the disclosure writer's ceiling exit).
   */
  recordDurable(
    entry: AuditRecordInput,
    persistence: <T>(append: () => T) => T = (append) => append()
  ): AuditEntry {
    const prepared = this.prepare(entry);
    return persistence(() => this.append(prepared, true));
  }

  /**
   * `record()` for a caller that may run inside {@link withAuditChainLock}
   * (a policy denial raised by a write the locked section makes). Inside the
   * lock the entry is checked now, against the current identity, and appended
   * once the lock is released; it returns undefined then. Outside, it records.
   */
  recordDeferrable(entry: AuditRecordInput): AuditEntry | undefined {
    const prepared = this.prepare(entry);
    if (!holdsAuditChainLock()) return this.append(prepared);
    deferredAppends.push(() => {
      this.append(prepared);
    });
    return undefined;
  }

  private prepare(entry: AuditRecordInput): PreparedAuditRecord {
    const activeTenantSlug = resolveCurrentTenantSlug();
    const fallbackTier = (getRegisteredEnvText('KYBERION_TIER') as EventScope['tier']) || 'public';
    // All caller-controlled getters, proxies and toJSON callbacks must finish
    // before persistence enters its own authority context or defers the entry.
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(JSON.stringify(entry));
    } catch {
      throw new Error('[AUDIT_INPUT_INVALID] audit record must be JSON serializable');
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
      throw new Error('[AUDIT_INPUT_INVALID] audit record must serialize to an object');
    entry = snapshot as AuditRecordInput;
    const tenantInput = (value: unknown): string | undefined => {
      if (value === undefined || value === null || value === '') return undefined;
      if (typeof value !== 'string')
        throw new Error('[AUDIT_SCOPE_INVALID] audit tenant identifiers must be strings');
      return value;
    };
    entry.tenantSlug = tenantInput(entry.tenantSlug);
    const scopeTenant = tenantInput(entry.scope?.tenant_slug);
    if (entry.scope) entry.scope = { ...entry.scope, tenant_slug: scopeTenant };
    if (entry.tenantSlug && activeTenantSlug && entry.tenantSlug !== activeTenantSlug) {
      throw new Error(
        `[AUDIT_SCOPE_DENIED] tenantSlug '${entry.tenantSlug}' conflicts with active tenant '${activeTenantSlug}'`
      );
    }
    if (
      entry.scope?.tenant_slug &&
      activeTenantSlug &&
      entry.scope.tenant_slug !== activeTenantSlug
    ) {
      throw new Error(
        `[AUDIT_SCOPE_DENIED] scope tenant '${entry.scope.tenant_slug}' conflicts with active tenant '${activeTenantSlug}'`
      );
    }
    if (
      entry.tenantSlug &&
      entry.scope?.tenant_slug &&
      entry.tenantSlug !== entry.scope.tenant_slug
    ) {
      throw new Error(
        `[AUDIT_SCOPE_DENIED] tenantSlug and scope.tenant_slug must identify the same tenant`
      );
    }
    const requestedTenant = entry.tenantSlug ?? entry.scope?.tenant_slug ?? activeTenantSlug;
    const requestedTenantSlug =
      requestedTenant && isValidTenantSlug(requestedTenant) ? requestedTenant : undefined;
    const boundScope = bindEventScopeToExecution(entry.scope, fallbackTier);
    const scope = resolveAuditScope(boundScope, requestedTenantSlug, fallbackTier);
    if (boundScope && !scope) {
      throw new Error('[AUDIT_SCOPE_INVALID] explicit audit scope failed validation');
    }
    return {
      entry: { ...entry, scope },
      requestedTenantSlug,
    };
  }

  /**
   * Throws whatever `record(entry)` would refuse before writing (scope checks
   * against the current identity, a missing chain key), without appending. A
   * multi-step change calls it before its first step, so a refused audit entry
   * cannot leave the change half done.
   */
  assertRecordable(entry: AuditRecordInput): void {
    const prepared = this.prepare(entry);
    asAuditStoreWriter(prepared.requestedTenantSlug ?? '', () => {
      if (!resolveAuditChainKey({ createIfMissing: true })) {
        throw new Error('missing_audit_chain_key');
      }
    });
  }

  /**
   * Records an entry from inside {@link withAuditChainLock}, as one step of the
   * locked section, so it lands in the chain right where the section put it
   * (a tenant rename marks where its mirror moved). Throws outside the lock.
   */
  recordHeld(entry: AuditRecordInput): AuditEntry {
    if (!holdsAuditChainLock()) {
      throw new Error('[AUDIT_LOCK_NOT_HELD] recordHeld runs only inside withAuditChainLock');
    }
    const prepared = this.prepare(entry);
    const fullEntry = asAuditStoreWriter(prepared.requestedTenantSlug ?? '', () =>
      this.appendUnderLock(prepared)
    );
    void this.fanOutToForwarder(fullEntry);
    return fullEntry;
  }

  private append(prepared: PreparedAuditRecord, durable = false): AuditEntry {
    const fullEntry = asAuditStoreWriter(prepared.requestedTenantSlug ?? '', () =>
      withAuditChainLock(() => this.appendUnderLock(prepared, durable))
    );

    // Fan-out to the optional audit forwarder (SIEM / log sink). The
    // publisher is registered by audit-forwarder when that optional module is
    // loaded, so the audit chain remains independent of network code.
    void this.fanOutToForwarder(fullEntry);

    return fullEntry;
  }

  private appendUnderLock(
    { entry, requestedTenantSlug }: PreparedAuditRecord,
    durable = false
  ): AuditEntry {
    // Refresh the in-memory cursor while holding the inter-process lock;
    // another process may have appended since this module was loaded.
    this.seedFromDisk();
    if (this.seedFault) {
      throw new Error(
        `[AUDIT_CHAIN_TAIL_UNREADABLE] audit chain tail cannot be read — appending would fork the chain | next: restore read access to the newest audit file or repair it | evidence: ${this.seedFault}`
      );
    }
    if (this.seedDenied) {
      // The caller's scope cannot read the chain tail. Appending would chain
      // from a stale cursor and fork; dropping the record silently would hide
      // it. Fail closed — callers that tolerate a lost audit record catch.
      throw new Error(
        `[AUDIT_SCOPE_DENIED] audit record not written — the caller's access scope cannot read the chain tail, so appending could fork the chain | next: record this action outside the narrow role / request scope, or grant it read on active/shared/logs/audit/ | evidence: ${this.seedDenied}`
      );
    }
    this.entryCount++;
    const id = `AUD-${Date.now().toString(36).toUpperCase()}-${this.entryCount}`;
    const timestamp = nowIso();

    const tenantSlug =
      requestedTenantSlug && isValidTenantSlug(requestedTenantSlug)
        ? requestedTenantSlug
        : undefined;
    const chainKey = resolveAuditChainKey({ createIfMissing: true });
    if (!chainKey) throw new Error('missing_audit_chain_key');

    // Do not let an invalid caller-supplied tenantSlug survive through the
    // object spread below. In particular, `public`/`shared` must not remain
    // in the master chain merely because their mirror is skipped.
    const entryWithoutTenantSlug = { ...entry };
    delete entryWithoutTenantSlug.tenantSlug;
    delete entryWithoutTenantSlug.scope;

    const scope = entry.scope;

    // Hash the same field order the persisted reader reconstructs. Otherwise
    // additive actor/scope fields supplied in a different order corrupt a
    // freshly written chain on its first verification. Existing history is
    // never changed; only new entries use this canonical construction.
    const nextEntry: AuditEntry = normalizePersistedAuditEntry({
      id,
      timestamp,
      ...entryWithoutTenantSlug,
      correlationId:
        entry.correlationId ??
        (typeof entry.metadata?.correlationId === 'string'
          ? entry.metadata.correlationId
          : undefined),
      ...(tenantSlug ? { tenantSlug } : {}),
      ...(scope ? { scope } : {}),
      chain_alg: 'hmac-sha256',
      chain_key_id: getAuditChainKeyId(chainKey),
      previousHash: this.lastHash,
      currentHash: 'pending', // validated placeholder; excluded from the hash below
    });

    nextEntry.currentHash = computeAuditEntryHash(
      nextEntry as unknown as Record<string, unknown>,
      this.lastHash,
      {
        alg: 'hmac-sha256',
        key: chainKey,
      }
    );
    this.lastHash = nextEntry.currentHash;

    this.appendToFile(nextEntry, durable);
    return nextEntry;
  }

  private fanOutToForwarder(entry: AuditEntry): void {
    const publisher = auditForwarderPublisher;
    if (!publisher) return;
    Promise.resolve()
      .then(() => publisher(entry))
      .catch((err: unknown) => {
        logger.warn(`[audit-chain] forwarder failed for ${entry.id}: ${errorMessage(err)}`);
      });
  }

  /**
   * Record a policy decision.
   */
  recordPolicyDecision(
    agentId: string,
    operation: string,
    result: 'allowed' | 'denied',
    policyName?: string,
    message?: string
  ): AuditEntry {
    return this.record({
      agentId,
      action: 'policy_evaluation',
      operation,
      result,
      reason: message,
      metadata: { policy: policyName },
    });
  }

  /**
   * Record an agent lifecycle event.
   */
  recordLifecycle(
    agentId: string,
    event: 'spawn' | 'shutdown' | 'error' | 'delegation'
  ): AuditEntry {
    return this.record({
      agentId,
      action: 'lifecycle',
      operation: event,
      result: event === 'error' ? 'error' : 'completed',
    });
  }

  /**
   * Record a trust score change.
   */
  recordTrustChange(
    agentId: string,
    oldScore: number,
    newScore: number,
    reason: string
  ): AuditEntry {
    return this.record({
      agentId,
      action: 'trust_update',
      operation: 'score_change',
      result: newScore >= oldScore ? 'completed' : 'failed',
      reason,
      metadata: { oldScore, newScore, delta: newScore - oldScore },
    });
  }

  /**
   * Verify the integrity of the audit chain.
   * Returns the number of valid entries and any corrupted entry IDs.
   */
  verify(options: AuditVerifyOptions = {}): AuditVerifyResult {
    const allFiles = this.listAuditFiles();
    const inWindow = (fileName: string): boolean => {
      const fileDate = this.extractAuditDate(fileName);
      return !options.since || !fileDate || fileDate >= String(options.since);
    };
    const files = allFiles.filter(inWindow);
    const corrupted: string[] = [];
    let prevHash = GENESIS_HASH;
    let previousFileDate: string | null = null;
    let total = 0;
    let invalidEntryCount = 0;
    const algTracker = createChainAlgTracker({ requireKeyed: options.requireKeyed });

    // A --since window continues from the last readable entry before it: its
    // hash is the window's expected first link, and any keyed entry before the
    // window marks the chain keyed, so a rewritten window cannot restart
    // unkeyed from a real boundary hash. Files walked back over to find that
    // entry report their unreadable lines.
    let boundaryLimited = false;
    if (options.since) {
      const before = allFiles.filter((fileName) => !inWindow(fileName));
      let boundary: AuditEntry | undefined;
      for (let index = before.length - 1; index >= 0; index -= 1) {
        const read = this.readAuditFileForVerify(path.join(this.auditDir, before[index]));
        if (!boundary) {
          corrupted.push(...this.readFindings(before[index], read));
          boundary = read.entries[read.entries.length - 1];
          if (boundary) previousFileDate = this.extractAuditDate(before[index]);
        }
        const keyed = read.entries.find((entry) => entry.chain_alg === 'hmac-sha256');
        if (keyed) algTracker.seed(keyed.chain_alg);
        if (boundary && keyed) break;
      }
      if (boundary) prevHash = boundary.currentHash;
      else boundaryLimited = before.length > 0;
    }

    for (const fileName of files) {
      const fileDate = this.extractAuditDate(fileName);
      if (fileDate && previousFileDate && !this.isNextUtcDay(previousFileDate, fileDate)) {
        corrupted.push(`audit-gap:${previousFileDate}->${fileDate}`);
      }

      previousFileDate = fileDate ?? previousFileDate;

      const read = this.readAuditFileForVerify(path.join(this.auditDir, fileName));
      // An unreadable line is a finding, never a silently dropped file.
      corrupted.push(...this.readFindings(fileName, read));
      total += read.entries.length + read.invalidLines.length;
      invalidEntryCount += read.invalidLines.length;

      for (const entry of read.entries) {
        if (boundaryLimited && prevHash === GENESIS_HASH && entry.previousHash !== GENESIS_HASH) {
          prevHash = entry.previousHash;
        }
        const chainAlg = entry.chain_alg ?? 'sha256';
        const algFinding = algTracker.observe(chainAlg);
        const chainKey =
          chainAlg === 'hmac-sha256' ? resolveAuditChainKey({ createIfMissing: false }) : null;
        const check = verifyAuditEntryHash(entry as unknown as Record<string, unknown>, prevHash, {
          alg: chainAlg,
          ...(chainKey ? { key: chainKey } : {}),
        });
        if (algFinding) {
          corrupted.push(
            `${entry.id}:${algFinding}${check.ok ? '' : `+${check.reason ?? 'invalid'}`}`
          );
        } else if (!check.ok) corrupted.push(entry.id);
        if (!check.ok || algFinding) invalidEntryCount++;

        prevHash = entry.currentHash;
      }
    }

    const result = {
      valid: total - invalidEntryCount,
      corrupted,
      total,
      checkedFiles: files,
      boundaryLimited,
      unkeyed: algTracker.unkeyed,
    };

    if (corrupted.length > 0) {
      logger.error(
        `[AUDIT_CHAIN] Integrity check failed: ${invalidEntryCount}/${total} entries corrupted`
      );
    } else {
      logger.info(`[AUDIT_CHAIN] Integrity verified: ${total} entries OK`);
    }

    return result;
  }

  /**
   * Verify that tenant mirrors match the master chain exactly (SA-01 Task 4).
   * Checks counts and hashes of mirrored entries against the master record.
   *
   * Each tenant's partition is read under `audit_mirror_reader` bound to that
   * tenant — never under the caller's identity (D9 symmetry with the tenant
   * ledgers). A partition this process may not bind (another tenant than a
   * bound caller's, or no issuance right) is counted as `withheld`, never
   * read, and never named here.
   */
  verifyTenantMirrors(): { ok: boolean; findings: string[]; withheld?: number } {
    const findings: string[] = [];
    if (!auditIo) return { ok: false, findings: ['audit_io_not_registered'] };
    const masterEntries = this.loadAll();
    const masterByTenant = new Map<string, AuditEntry[]>();

    for (const entry of masterEntries) {
      if (entry.tenantSlug) {
        if (!masterByTenant.has(entry.tenantSlug)) {
          masterByTenant.set(entry.tenantSlug, []);
        }
        masterByTenant.get(entry.tenantSlug)!.push(entry);
      }
    }

    const mirrorRoot = tenantMirrorRoot(pathResolver.rootDir());
    const safeMirrorRoot = safeAuditPath(mirrorRoot, { allowMissingLeaf: true });
    if (!safeMirrorRoot) return { ok: false, findings: ['tenant_mirror_path_unsafe:root'] };

    let withheld = 0;
    // Tenant identity comes from the chained master entries, not from arbitrary
    // directory names under the mirror root.
    for (const slug of masterByTenant.keys()) {
      if (!isValidTenantSlug(slug)) continue;
      try {
        // Per-partition buffer: a partition that ends up withheld must leave
        // no trace in findings — merge only after the read block completes.
        const partitionFindings: string[] = [];
        asAuditStoreReader(slug, () => {
          const mirrorDir = path.join(safeMirrorRoot, slug);
          const safeMirrorDir = safeAuditPath(mirrorDir, { allowMissingLeaf: true });
          if (!safeMirrorDir) {
            partitionFindings.push(`tenant_mirror_path_unsafe:${slug}`);
            return;
          }
          if (!auditIo.exists(safeMirrorDir)) return;

          const mirrorFiles = auditIo
            .readdir(safeMirrorDir)
            .filter((fileName) => AuditChainImpl.AUDIT_FILE_RE.test(fileName))
            .sort((left, right) => left.localeCompare(right));

          const mirrorEntries: AuditEntry[] = [];
          for (const fileName of mirrorFiles) {
            const mirrorFile = safeAuditPath(path.join(safeMirrorDir, fileName));
            if (!mirrorFile) {
              partitionFindings.push(`tenant_mirror_path_unsafe:${slug}:${fileName}`);
              continue;
            }
            const read = this.readAuditFileForVerify(mirrorFile);
            mirrorEntries.push(...read.entries);
            partitionFindings.push(
              ...this.readFindings(fileName, read).map(
                (finding) => `tenant_mirror_unreadable:${slug}:${finding}`
              )
            );
          }

          const masterSet = masterByTenant.get(slug) || [];
          if (mirrorEntries.length !== masterSet.length) {
            partitionFindings.push(
              `tenant_mirror_count_mismatch:${slug} (master=${masterSet.length}, mirror=${mirrorEntries.length})`
            );
          } else {
            for (let i = 0; i < masterSet.length; i++) {
              if (
                masterSet[i].id !== mirrorEntries[i].id ||
                masterSet[i].currentHash !== mirrorEntries[i].currentHash
              ) {
                partitionFindings.push(`tenant_mirror_hash_mismatch:${slug}:${masterSet[i].id}`);
                break;
              }
            }
          }
        });
        findings.push(...partitionFindings);
      } catch (error) {
        if (!isMirrorVerifyScopeError(error)) throw error;
        withheld += 1;
        // Never name the other tenant to a bound caller; the refusal marker
        // distinguishes binding-refused from seam-unregistered for diagnosis.
        const marker =
          error instanceof Error ? error.message.match(/\[([A-Z_]+)\]/u)?.[1] : undefined;
        logger.debug(
          `tenant mirror verification skipped — this process may not bind that partition's tenant | next: verify from an unbound operator process or as that tenant | evidence: a confidential mirror partition: ${marker ?? 'verify scope denied'}`
        );
      }
    }

    return {
      ok: findings.length === 0,
      findings,
      ...(withheld > 0 ? { withheld } : {}),
    };
  }

  /**
   * Load all audit entries from every audit file in chronological order.
   */
  loadAll(): AuditEntry[] {
    return this.loadEntriesFromFiles(this.listAuditFiles());
  }

  /**
   * Entries from the daily files dated `since` (YYYY-MM-DD, UTC) or later, in
   * chain order — a cross-check of a recent event without reading the whole chain.
   */
  loadSince(since: string): AuditEntry[] {
    return this.loadEntriesFromFiles(
      this.listAuditFiles().filter((fileName) => {
        const fileDate = this.extractAuditDate(fileName);
        return !fileDate || fileDate >= since;
      })
    );
  }

  /** UTC day of the oldest retained daily audit file, or null when there is none. */
  earliestAuditDate(): string | null {
    for (const fileName of this.listAuditFiles()) {
      const fileDate = this.extractAuditDate(fileName);
      if (fileDate) return fileDate;
    }
    return null;
  }

  /** Read only records visible to an explicit system/entity scope filter. */
  loadForScope(filter: EventScopeFilter): AuditEntry[] {
    return this.loadAll().filter((entry) => {
      const scope = scopeForAuditEntry(entry);
      if (scope === null) return false;
      return eventScopeMatches(scope, filter);
    });
  }

  private loadEntriesFromFiles(files: string[]): AuditEntry[] {
    const entries: AuditEntry[] = [];
    for (const fileName of files) {
      entries.push(...this.readAuditFileEntries(path.join(this.auditDir, fileName)));
    }
    return entries;
  }

  /**
   * Seed the cursor from the last readable record of the newest non-empty
   * daily file — its tail only, read backward in chunks, so the cost does not
   * grow with the chain. Older files are read only while newer ones hold no
   * record: a missing file (deleted or rotated between the listing and the
   * read), an empty one, or one holding only a torn first append. A junk line
   * after a readable entry is skipped (the writer chains from that entry;
   * verify reports the junk). Falling back to an older file when the newest
   * one exists but cannot be read — or holds lines but no readable record —
   * would fork the chain, so that fault is logged and {@link appendUnderLock}
   * refuses to append, like `missing_audit_chain_key`. A read the caller's own
   * access scope denies is not a damaged chain, but appending would still fork
   * it: {@link appendUnderLock} refuses with [AUDIT_SCOPE_DENIED].
   */
  private seedFromDisk(): void {
    this.seedFault = undefined;
    this.seedDenied = undefined;
    if (!auditIo) return;
    // Disk is the only source of truth for the cursor: with no readable
    // record the next entry starts the chain, never from a stale in-memory hash.
    this.lastHash = GENESIS_HASH;
    this.entryCount = 0;
    const io = auditIo;
    let files: string[];
    try {
      files = this.listAuditFiles();
    } catch (err) {
      if (!isAccessDenial(err)) throw err;
      this.seedDenied = `${this.auditDir}: ${errorMessage(err)}`;
      return;
    }
    for (let index = files.length - 1; index >= 0; index -= 1) {
      const filePath = path.join(this.auditDir, files[index]);
      let tail: { last: AuditEntry | null; skipped: number } | undefined;
      try {
        tail = readSeedTailUnlessGone(io, filePath);
        if (!tail) continue; // deleted or rotated away after the listing
      } catch (err) {
        if (isAccessDenial(err)) {
          this.seedDenied = `${filePath}: ${errorMessage(err)}`;
          return;
        }
        this.refuseSeed(`${filePath}: ${errorMessage(err)}`, 'cannot be read');
        return;
      }
      const { last, skipped } = tail;
      if (!last) {
        if (skipped === 0) continue; // empty, or only a torn first append
        this.refuseSeed(
          `${filePath}: ${skipped} line(s), none a valid audit record`,
          'holds no readable record'
        );
        return;
      }
      if (skipped > 0) {
        logger.warn(
          `[AUDIT_CHAIN] skipped ${skipped} unreadable line(s) at the tail of ${files[index]} — chaining from the last readable entry | next: run the audit verify to locate them | evidence: ${filePath}`
        );
      }
      if (last.currentHash) this.lastHash = last.currentHash;
      const counter = auditIdCounter(last.id);
      if (counter !== undefined && counter > this.entryCount) this.entryCount = counter;
      return;
    }
  }

  private refuseSeed(fault: string, why: string): void {
    this.seedFault = fault;
    logger.warn(
      `[AUDIT_CHAIN_TAIL_UNREADABLE] newest audit file ${why} — chaining from an older file would fork the chain, so appends are refused | next: restore read access to the file or repair it, then run the audit verify | evidence: ${fault}`
    );
  }

  private listAuditFiles(): string[] {
    if (!auditIo || !auditIo.exists(this.auditDir)) return [];
    let fileNames: string[];
    try {
      fileNames = auditIo.readdir(this.auditDir);
    } catch (err) {
      // The directory can vanish between the exists check and the readdir
      // (janitor sweeps, tests mocking existsSync). A missing dir simply
      // means no persisted chain yet.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return fileNames
      .filter((fileName) => AuditChainImpl.AUDIT_FILE_RE.test(fileName))
      .sort((left, right) => left.localeCompare(right));
  }

  private extractAuditDate(fileName: string): string | null {
    const match = fileName.match(AuditChainImpl.AUDIT_FILE_RE);
    return match ? match[1] : null;
  }

  private isNextUtcDay(previous: string, current: string): boolean {
    const previousDate = new Date(`${previous}T00:00:00.000Z`);
    if (Number.isNaN(previousDate.getTime())) return true;
    previousDate.setUTCDate(previousDate.getUTCDate() + 1);
    return previousDate.toISOString().slice(0, 10) === current;
  }

  private readFindings(
    fileName: string,
    read: { invalidLines: number[]; unreadable?: boolean }
  ): string[] {
    return [
      ...(read.unreadable ? [`${fileName}:unreadable`] : []),
      ...read.invalidLines.map((line) => `${fileName}:line:${line}:invalid_record`),
    ];
  }

  /** Line-by-line read for verification: unreadable lines are reported, not dropped. */
  private readAuditFileForVerify(filePath: string): {
    entries: AuditEntry[];
    invalidLines: number[];
    unreadable?: boolean;
  } {
    const entries: AuditEntry[] = [];
    const invalidLines: number[] = [];
    if (!auditIo || !auditIo.exists(filePath)) return { entries, invalidLines };
    // Forward stream in fixed chunks: no whole-file size cap, so a large day
    // is verified rather than reported unreadable.
    try {
      for (const { text, lineNumber } of streamTextLines(filePath, {
        ...auditScan(auditIo),
        onOversized: (line) => invalidLines.push(line.lineNumber),
      })) {
        if (!text.trim()) continue;
        try {
          entries.push(normalizePersistedAuditEntry(parseSafeJsonInput(text, 'audit chain entry')));
        } catch {
          invalidLines.push(lineNumber);
        }
      }
    } catch {
      return { entries: [], invalidLines: [], unreadable: true };
    }
    return { entries, invalidLines };
  }

  /**
   * Readable entries of one file. One unparseable line never hides the rest:
   * the writer seeds from the last readable entry (so a junk line cannot fork
   * the chain) and verify reports the junk line itself.
   */
  private readAuditFileEntries(filePath: string): AuditEntry[] {
    return this.readAuditFileForVerify(filePath).entries;
  }

  private appendToFile(entry: AuditEntry, durable = false): void {
    if (!auditIo) {
      logger.error('[AUDIT_CHAIN] Secure audit I/O is not registered; refusing to persist');
      if (durable)
        throw new Error(
          '[AUDIT_CHAIN_PERSIST_FAILED] secure audit I/O is not registered | register the audit I/O before recording'
        );
      return;
    }
    try {
      if (!auditIo.exists(this.auditDir)) {
        auditIo.mkdir(this.auditDir);
      }
      appendRecordLine(auditIo, this.getFilePath(entry.timestamp), entry);
    } catch (err: any) {
      logger.error(`[AUDIT_CHAIN] Failed to persist: ${err.message}`);
      if (durable)
        throw new Error(
          `[AUDIT_CHAIN_PERSIST_FAILED] the audit entry was not persisted — ${err.message} | restore audit chain persistence and retry`
        );
    }

    // Per-tenant mirror: copy to the tenant's partition of the audit mirror store
    // (active/shared/runtime/audit-mirror/confidential/{slug}/) when slug is present.
    // The partition is the mirror's own store: creating it never makes a tenant
    // appear anywhere else (EG-14), and only audit_mirror_writer may write it.
    if (entry.tenantSlug && isValidTenantSlug(entry.tenantSlug)) {
      const tenantSlug = entry.tenantSlug;
      const io = auditIo;
      try {
        // G17: the mirror is the chain's own store, written under its
        // tenant-bound store-writer role, never under the caller's identity.
        asAuditStoreWriter(tenantSlug, () => this.appendTenantMirror(io, tenantSlug, entry));
      } catch (err: any) {
        logger.warn(`[AUDIT_CHAIN] Tenant mirror failed for ${tenantSlug}: ${err.message}`);
      }
    }
  }

  private appendTenantMirror(io: AuditChainIo, tenantSlug: string, entry: AuditEntry): void {
    const tenantAuditDir = path.join(tenantMirrorRoot(rootDir()), tenantSlug);
    const safeTenantAuditDir = safeAuditPath(tenantAuditDir, { allowMissingLeaf: true });
    if (!safeTenantAuditDir) return;
    if (!io.exists(safeTenantAuditDir)) {
      io.mkdir(safeTenantAuditDir);
    }
    const date = entry.timestamp.slice(0, 10);
    const mirrorFile = safeAuditPath(path.join(safeTenantAuditDir, `audit-${date}.jsonl`), {
      allowMissingLeaf: true,
    });
    if (!mirrorFile) return;
    appendRecordLine(io, mirrorFile, entry);
  }

  private getFilePath(timestamp: string): string {
    const date = timestamp.slice(0, 10);
    return path.join(this.auditDir, `audit-${date}.jsonl`);
  }
}

function resolveAuditScope(
  scope: EventScopeInput | undefined,
  tenantSlug: string | undefined,
  fallbackTier: EventScope['tier'] = (getRegisteredEnvText(
    'KYBERION_TIER'
  ) as EventScope['tier']) || 'public'
): EventScope | undefined {
  try {
    return normalizeEventScope({
      ...(scope || {}),
      ...(tenantSlug && !scope?.tenant_slug ? { tenant_slug: tenantSlug } : {}),
      tier: scope?.tier || fallbackTier,
    });
  } catch {
    return undefined;
  }
}

function scopeForAuditEntry(entry: AuditEntry): EventScope | null | undefined {
  const parsedResult = parseEventScopeFromRecord(entry as unknown as Record<string, unknown>);
  if (parsedResult.invalid) return null;
  const parsed = parsedResult.scope;
  if (parsed) return parsed;
  if (entry.scope) return undefined;
  if (entry.tenantSlug && isValidTenantSlug(entry.tenantSlug)) {
    return resolveAuditScope(undefined, entry.tenantSlug);
  }
  return undefined;
}

/**
 * Request-local tenant binding wins, including an explicit empty binding.
 * Without a request binding, use the environment then the active mission.
 * The foundation scope reader avoids importing authority.ts here.
 */
function resolveCurrentTenantSlug(): string | undefined {
  const scope = currentExecutionScope();
  if (scope?.tenantBound) {
    const tenant = scope.tenantSlug?.trim();
    return tenant && isValidTenantSlug(tenant) ? tenant : undefined;
  }
  const fromEnv = (getRegisteredEnvText('KYBERION_TENANT') || '').trim();
  // A tier name is syntactically a valid slug, so the shape check alone lets
  // `KYBERION_TENANT=public` through and taints every audit entry it stamps.
  if (fromEnv && isValidTenantSlug(fromEnv)) {
    return fromEnv;
  }
  const missionId = getRegisteredEnvText('MISSION_ID');
  if (!missionId) return undefined;
  // Walk up looking for a mission-state.json with tenant_slug.
  const candidates = [
    path.join(pathResolver.rootDir(), 'active/missions/personal', missionId, 'mission-state.json'),
    path.join(
      pathResolver.rootDir(),
      'active/missions/confidential',
      missionId,
      'mission-state.json'
    ),
    path.join(pathResolver.rootDir(), 'active/missions/public', missionId, 'mission-state.json'),
  ];
  for (const candidate of candidates) {
    if (!auditIo || !auditIo.exists(candidate)) continue;
    try {
      const state = auditIo.loadJson<{ tenant_slug?: string }>(candidate);
      const slug = (state.tenant_slug || '').trim();
      if (slug && isValidTenantSlug(slug)) return slug;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

const GLOBAL_KEY = Symbol.for('@kyberion/audit-chain');
if (!(globalThis as any)[GLOBAL_KEY]) {
  (globalThis as any)[GLOBAL_KEY] = new AuditChainImpl();
}
auditChainInstance = (globalThis as any)[GLOBAL_KEY];
export const auditChain: AuditChainImpl = auditChainInstance;
