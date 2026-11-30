/**
 * WS-05 workspace ledger.
 *
 * Every per-session workspace (git worktree, scratch directory, private git
 * index) is recorded here before use. The ledger is the only source of
 * ownership: sweeps and budget reclaim delete exclusively paths recorded
 * here, never paths inferred from a directory layout.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { isPathInside, knowledge, rootDir, shared } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExecResult,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';
import { tryResolveOwnerScope, type OwnerScope } from '../governance/owner-scope.js';
import type { ScopeContext } from '../foundation/scope-context-validation.js';
import { withLockSync } from '../foundation/lock-utils.js';

export type WorkspaceKind = 'git-worktree' | 'scratch-dir' | 'git-index';

/**
 * SC-07: the workspace owner is the identity subset of the canonical scope
 * context — one type, shared with the envelope hierarchy.
 */
export type WorkspaceOwner = Pick<ScopeContext, 'mission_id' | 'task_id' | 'session_id'>;

/**
 * SC-07: resolve the owner's scope through the shared owner-scope
 * resolver. Owners without a mission anchor are unbound (system floor) —
 * the caller decides what unbound means for its purpose.
 */
export function workspaceOwnerScope(owner: WorkspaceOwner): OwnerScope | null {
  if (!owner.mission_id) return null;
  return tryResolveOwnerScope({ kind: 'mission', id: owner.mission_id });
}

export interface WorkspaceRecord {
  id: string;
  /** Absolute, symlink-free repository path; the ledger key. */
  path: string;
  kind: WorkspaceKind;
  owner: WorkspaceOwner;
  /** git-worktree only: repository the worktree belongs to (defaults to the Kyberion root). */
  repoRoot?: string;
  createdAt: string;
  live: boolean;
  releasedAt?: string;
  /** Cached size in bytes (set at register/release, refreshed by the sweep). */
  bytes?: number;
  /** Process that registered the workspace, with its start marker (pid-reuse guard). */
  pid?: number;
  pidStartedAt?: string;
  /** git-index only: the delegated child using the index; never deleted while it runs. */
  childPid?: number;
  /** Start marker of `childPid` (pid-reuse guard). */
  childStartedAt?: string;
  /**
   * git-index only: a shared-index reconcile that has not succeeded yet. The
   * record is kept (never reclaimed) until a later dispose or sweep completes it.
   */
  pendingReconcile?: PendingSharedIndexReconcile;
}

export interface PendingSharedIndexReconcile {
  /** Checkout whose shared index must follow HEAD. */
  repoRoot: string;
  /** HEAD the shared index was last reconciled to; null for a repository without commits. */
  fromSha: string | null;
}

export interface WorkspaceAnnotation {
  bytes?: number;
  /** Sets the child pid; `childStartedAt` is replaced (or cleared when absent). */
  childPid?: number;
  childStartedAt?: string;
  /** null clears a pending reconcile. */
  pendingReconcile?: PendingSharedIndexReconcile | null;
}

export interface RegisterWorkspaceInput {
  path: string;
  kind: WorkspaceKind;
  owner: WorkspaceOwner;
  repoRoot?: string;
  bytes?: number;
  pid?: number;
  pidStartedAt?: string;
}

/** Fields a caller decided on; the delete re-checks them under the ledger lock. */
export type WorkspaceRecordSnapshot = Pick<
  WorkspaceRecord,
  'live' | 'createdAt' | 'releasedAt' | 'childPid' | 'childStartedAt'
> & {
  /** Whether the record had a pending shared-index reconcile at snapshot time. */
  hasPendingReconcile: boolean;
};

export interface DeleteWorkspaceGuard {
  /** Refuse ([WORKSPACE_CHANGED]) unless the locked record still matches this snapshot. */
  expect?: WorkspaceRecordSnapshot;
  /** git-worktree only: refuse ([WORKSPACE_DIRTY]) when it has uncommitted or unreachable work. */
  requireCleanWorktree?: boolean;
}

export interface WorkspaceLedgerOptions {
  /** Test seam: ledger file location (defaults to active/shared/runtime/workspaces/ledger.json). */
  ledgerPath?: string;
  /** Test seam: directories under which registered workspaces may live. */
  allowedRoots?: string[];
  now?: () => Date;
}

export interface DeleteWorkspaceResult {
  record: WorkspaceRecord;
  /** false when the path was already gone; the record is dropped either way. */
  removedFromDisk: boolean;
  deletedAt: string;
}

export const WORKSPACE_LEDGER_SUBPATH = 'runtime/workspaces/ledger.json';
export const WORKSPACES_ROOT_SUBPATH = 'runtime/workspaces';
export const GIT_INDEXES_ROOT_SUBPATH = 'runtime/git-indexes';
export const WORKTREES_ROOT_REPO_PATH = '.worktrees';

const WORKSPACE_LEDGER_SCHEMA_PATH = knowledge('product/schemas/workspace-ledger.schema.json');

function workspaceLedgerCatalog(filePath: string) {
  return defineCatalog<WorkspaceRecord[]>({
    id: 'workspace-ledger',
    path: filePath,
    schema: WORKSPACE_LEDGER_SCHEMA_PATH,
  });
}

/** Directory under which ledger-allocated scratch workspaces are materialised. */
export function workspacesRootDir(): string {
  return shared(WORKSPACES_ROOT_SUBPATH);
}

/** The only directories a registered workspace may live under. */
export function defaultWorkspaceRoots(): string[] {
  return [
    shared(WORKSPACES_ROOT_SUBPATH),
    path.join(rootDir(), WORKTREES_ROOT_REPO_PATH),
    shared(GIT_INDEXES_ROOT_SUBPATH),
  ];
}

function ledgerPathOf(options: WorkspaceLedgerOptions): string {
  return assertSafeRepositoryPath(options.ledgerPath ?? shared(WORKSPACE_LEDGER_SUBPATH), {
    allowMissingLeaf: true,
  });
}

function rootsOf(options: WorkspaceLedgerOptions): string[] {
  return (options.allowedRoots ?? defaultWorkspaceRoots()).map((root) => path.resolve(root));
}

function nowIsoOf(options: WorkspaceLedgerOptions): string {
  return (options.now ? options.now() : new Date()).toISOString();
}

function lockIdOf(ledgerPath: string): string {
  return `workspace-ledger-${createHash('sha256').update(ledgerPath, 'utf8').digest('hex')}`;
}

function isStrictlyInside(root: string, candidate: string): boolean {
  return isPathInside(root, candidate);
}

/**
 * Canonicalise a workspace path and enforce the location invariants: inside
 * the repository, no symlink anywhere on the path (including the leaf),
 * strictly below one of the allowed roots, and never the ledger file itself.
 */
function resolveWorkspacePath(rawPath: string, options: WorkspaceLedgerOptions): string {
  const resolved = assertSafeRepositoryPath(rawPath, { allowMissingLeaf: true });
  if (resolved === ledgerPathOf(options)) {
    throw new Error(`[WORKSPACE_PATH] the ledger file cannot be a workspace: ${rawPath}`);
  }
  if (!rootsOf(options).some((root) => isStrictlyInside(root, resolved))) {
    throw new Error(`[WORKSPACE_PATH] workspace path is outside the allowed roots: ${rawPath}`);
  }
  return resolved;
}

function readLedger(options: WorkspaceLedgerOptions): WorkspaceRecord[] {
  const filePath = ledgerPathOf(options);
  if (!safeExistsSync(filePath)) return [];
  if (!safeLstat(filePath).isFile()) {
    throw new Error(`[WORKSPACE_LEDGER_INVALID] ledger must be a regular file: ${filePath}`);
  }
  return workspaceLedgerCatalog(filePath).load();
}

function writeLedger(records: WorkspaceRecord[], options: WorkspaceLedgerOptions): void {
  const filePath = ledgerPathOf(options);
  const validated = workspaceLedgerCatalog(filePath).validate(records, filePath);
  safeMkdir(path.dirname(filePath), { recursive: true });
  safeWriteFile(filePath, JSON.stringify(validated, null, 2), { encoding: 'utf8' });
}

function mutateLedger<T>(
  options: WorkspaceLedgerOptions,
  fn: (records: WorkspaceRecord[]) => { records: WorkspaceRecord[] | null; result: T }
): T {
  return withLockSync(lockIdOf(ledgerPathOf(options)), () => {
    const { records, result } = fn(readLedger(options));
    if (records) writeLedger(records, options);
    return result;
  });
}

function newWorkspaceId(): string {
  return `ws-${randomUUID()}`;
}

function cleanOwner(owner: WorkspaceOwner): WorkspaceOwner {
  const cleaned: WorkspaceOwner = {};
  if (owner.mission_id) cleaned.mission_id = owner.mission_id;
  if (owner.task_id) cleaned.task_id = owner.task_id;
  if (owner.session_id) cleaned.session_id = owner.session_id;
  return cleaned;
}

function processFields(input: RegisterWorkspaceInput): Partial<WorkspaceRecord> {
  if (!input.pid || !Number.isInteger(input.pid) || input.pid <= 0) return {};
  return { pid: input.pid, ...(input.pidStartedAt ? { pidStartedAt: input.pidStartedAt } : {}) };
}

function registerWithId(
  id: string,
  input: RegisterWorkspaceInput,
  options: WorkspaceLedgerOptions
): WorkspaceRecord {
  const resolved = resolveWorkspacePath(input.path, options);
  const repoRoot =
    input.kind === 'git-worktree' && input.repoRoot
      ? assertSafeRepositoryPath(input.repoRoot)
      : undefined;
  return mutateLedger(options, (records) => {
    const existing = records.find((record) => record.path === resolved);
    if (existing) {
      if (existing.kind !== input.kind) {
        throw new Error(
          `[WORKSPACE_KIND_CONFLICT] ${resolved} is already registered as ${existing.kind}`
        );
      }
      // Re-registration reactivates the same ledger entry for the new owner.
      const reactivated: WorkspaceRecord = {
        ...existing,
        owner: cleanOwner(input.owner),
        live: true,
        ...(repoRoot ? { repoRoot } : {}),
        ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
      };
      delete reactivated.releasedAt;
      delete reactivated.pid;
      delete reactivated.pidStartedAt;
      delete reactivated.childPid;
      delete reactivated.childStartedAt;
      Object.assign(reactivated, processFields(input));
      return {
        records: records.map((record) => (record.id === existing.id ? reactivated : record)),
        result: reactivated,
      };
    }
    const record: WorkspaceRecord = {
      id,
      path: resolved,
      kind: input.kind,
      owner: cleanOwner(input.owner),
      ...(repoRoot ? { repoRoot } : {}),
      createdAt: nowIsoOf(options),
      live: true,
      ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
      ...processFields(input),
    };
    return { records: [...records, record], result: record };
  });
}

/** Record a workspace path as owned. Idempotent per path (re-registering reactivates it). */
export function registerWorkspace(
  input: RegisterWorkspaceInput,
  options: WorkspaceLedgerOptions = {}
): WorkspaceRecord {
  return registerWithId(newWorkspaceId(), input, options);
}

/**
 * Allocate and register a fresh scratch directory at
 * `active/shared/runtime/workspaces/<id>/` (never under shared tmp, whose
 * generic TTL sweep would delete a workspace still in use).
 */
export function createScratchWorkspace(
  owner: WorkspaceOwner,
  options: WorkspaceLedgerOptions & { root?: string } = {}
): WorkspaceRecord {
  const id = newWorkspaceId();
  const dir = path.join(options.root ?? workspacesRootDir(), id);
  const record = registerWithId(id, { path: dir, kind: 'scratch-dir', owner }, options);
  safeMkdir(record.path, { recursive: true });
  return record;
}

/** Execute a workspace operation while release and reclamation are excluded. */
export function withLiveScratchWorkspace<T>(
  id: string,
  owner: WorkspaceOwner,
  operate: (record: Readonly<WorkspaceRecord>) => T,
  options: WorkspaceLedgerOptions = {}
): T {
  return mutateLedger(options, (records) => {
    const record = requireLiveScratchWorkspace(records, id, owner, options);
    return { records: null, result: operate(record) };
  });
}

function requireLiveScratchWorkspace(
  records: WorkspaceRecord[],
  id: string,
  owner: WorkspaceOwner,
  options: WorkspaceLedgerOptions
): WorkspaceRecord {
  const record = records.find((candidate) => candidate.id === id);
  if (
    !record?.live ||
    record.kind !== 'scratch-dir' ||
    (!owner.mission_id && !owner.session_id) ||
    record.owner.mission_id !== owner.mission_id ||
    record.owner.task_id !== owner.task_id ||
    record.owner.session_id !== owner.session_id
  ) {
    throw new Error('[SCRATCH_WORKSPACE_DENIED] Live scratch workspace ownership is required');
  }
  if (resolveWorkspacePath(record.path, options) !== record.path) {
    throw new Error('[SCRATCH_WORKSPACE_DENIED] Workspace path changed');
  }
  return record;
}

/** Mark a workspace as no longer in use; it becomes eligible for reclaim. */
export function releaseWorkspace(
  id: string,
  options: WorkspaceLedgerOptions = {},
  update: { bytes?: number; scratchOwner?: WorkspaceOwner } = {}
): WorkspaceRecord | null {
  return mutateLedger(options, (records) => {
    const existing = update.scratchOwner
      ? requireLiveScratchWorkspace(records, id, update.scratchOwner, options)
      : records.find((record) => record.id === id);
    if (!existing) return { records: null, result: null };
    if (!existing.live) return { records: null, result: existing };
    const released: WorkspaceRecord = {
      ...existing,
      live: false,
      releasedAt: nowIsoOf(options),
      ...(update.bytes !== undefined ? { bytes: update.bytes } : {}),
    };
    return {
      records: records.map((record) => (record.id === id ? released : record)),
      result: released,
    };
  });
}

/** Update cached bookkeeping (size, child process, pending reconcile) of a registered workspace. */
export function annotateWorkspace(
  id: string,
  update: WorkspaceAnnotation,
  options: WorkspaceLedgerOptions = {}
): WorkspaceRecord | null {
  return mutateLedger(options, (records) => {
    const existing = records.find((record) => record.id === id);
    if (!existing) return { records: null, result: null };
    const annotated: WorkspaceRecord = { ...existing };
    if (update.bytes !== undefined && Number.isFinite(update.bytes) && update.bytes >= 0) {
      annotated.bytes = update.bytes;
    }
    if (update.childPid !== undefined && Number.isInteger(update.childPid) && update.childPid > 0) {
      annotated.childPid = update.childPid;
      if (update.childStartedAt) annotated.childStartedAt = update.childStartedAt;
      else delete annotated.childStartedAt;
    }
    if (update.pendingReconcile === null) delete annotated.pendingReconcile;
    else if (update.pendingReconcile) annotated.pendingReconcile = { ...update.pendingReconcile };
    return {
      records: records.map((record) => (record.id === id ? annotated : record)),
      result: annotated,
    };
  });
}

export function listWorkspaces(options: WorkspaceLedgerOptions = {}): WorkspaceRecord[] {
  const records = readLedger(options);
  // SC-07: tenant-scoped visibility — a viewer tenant sees only workspaces
  // whose owner resolves to it. Unbound owners (no mission anchor) stay
  // visible: they are not tenant data.
  const viewerTenant = getRegisteredEnvText('KYBERION_TENANT')?.trim();
  if (!viewerTenant) return records;
  return records.filter((record) => {
    // Owners with no mission anchor are unbound (system floor) — not tenant
    // data. A mission-owned workspace whose scope will not resolve for this
    // bound process cannot be proven to belong to the viewer — hide it.
    if (!record.owner.mission_id) return true;
    const scope = workspaceOwnerScope(record.owner);
    return Boolean(scope) && (scope!.tenant === 'shared' || scope!.tenant === viewerTenant);
  });
}

/** Snapshot of the fields `deleteRegisteredWorkspace`'s `guard.expect` re-checks under the lock. */
export function workspaceRecordSnapshot(record: WorkspaceRecord): WorkspaceRecordSnapshot {
  return {
    live: record.live,
    createdAt: record.createdAt,
    releasedAt: record.releasedAt,
    childPid: record.childPid,
    childStartedAt: record.childStartedAt,
    hasPendingReconcile: Boolean(record.pendingReconcile),
  };
}

export interface PendingReconcileAbandonOptions {
  /**
   * Maximum time (ms) a pending reconcile is kept before it is abandoned on
   * age alone; 0/undefined never abandons on age (but an unresolvable
   * `fromSha` is still abandoned immediately).
   */
  maxAgeMs?: number;
  now?: () => number;
}

function isReconcileBaseResolvable(repoRoot: string, fromSha: string): boolean {
  return (
    safeExecResult('git', ['cat-file', '-e', `${fromSha}^{commit}`], {
      cwd: repoRoot,
      timeoutMs: 10_000,
    }).status === 0
  );
}

/**
 * Reason a `git-index` record's pending shared-index reconcile should be
 * given up on instead of retried again, or null while it should still be
 * retried. A `fromSha` that no longer resolves to a commit (history
 * rewritten, checkout gone) can never reconcile and is abandoned
 * immediately; otherwise a reconcile still pending `maxAgeMs` after the
 * workspace was released has had every sweep's worth of retries and is
 * abandoned so the record does not block reclaim forever.
 */
export function describePendingReconcileAbandon(
  record: WorkspaceRecord,
  options: PendingReconcileAbandonOptions = {}
): string | null {
  const pending = record.pendingReconcile;
  if (!pending) return null;
  if (pending.fromSha && !isReconcileBaseResolvable(pending.repoRoot, pending.fromSha)) {
    return `base commit ${pending.fromSha} no longer resolves in ${pending.repoRoot}`;
  }
  const maxAgeMs = options.maxAgeMs;
  if (!maxAgeMs || !record.releasedAt) return null;
  const releasedMs = Date.parse(record.releasedAt);
  if (!Number.isFinite(releasedMs)) return null;
  const now = (options.now ?? Date.now)();
  return releasedMs + maxAgeMs <= now
    ? `pending reconcile still unresolved ${maxAgeMs}ms after release`
    : null;
}

/** Delegated worker CLIs run with KYBERION_DELEGATION_DEPTH >= 1; the owner path is depth 0. */
function isOwnerPath(): boolean {
  const depth = Number(getRegisteredEnvText('KYBERION_DELEGATION_DEPTH'));
  return !(Number.isFinite(depth) && depth > 0);
}

function assertSnapshotMatches(record: WorkspaceRecord, expected: WorkspaceRecordSnapshot): void {
  if (
    record.live !== expected.live ||
    record.createdAt !== expected.createdAt ||
    record.releasedAt !== expected.releasedAt ||
    record.childPid !== expected.childPid ||
    record.childStartedAt !== expected.childStartedAt ||
    Boolean(record.pendingReconcile) !== expected.hasPendingReconcile
  ) {
    throw new Error(
      `[WORKSPACE_CHANGED] ${record.id} changed since it was selected for deletion (live=${String(record.live)}); skipped`
    );
  }
}

/** Upper bound for each git call of the worktree cleanliness probe. */
export const WORKTREE_PROBE_TIMEOUT_MS = 15_000;

/**
 * Uncommitted changes, or commits HEAD has that no branch, tag or remote
 * reaches (a detached worktree's own commits), in a git worktree. Ignored
 * files do not count: a worktree whose only extra content is ignored (build
 * output, node_modules) is clean, and removing it deletes those files.
 */
export function describeUnsavedWorktreeWork(
  worktreePath: string,
  timeoutMs = WORKTREE_PROBE_TIMEOUT_MS
): string | null {
  const status = safeExecResult('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: worktreePath,
    timeoutMs,
  });
  if (status.status !== 0) return `git status failed: ${status.stderr.trim()}`;
  if (status.stdout.trim().length > 0) return 'uncommitted changes';
  const unreachable = safeExecResult(
    'git',
    ['rev-list', '-n', '1', 'HEAD', '--not', '--branches', '--tags', '--remotes'],
    { cwd: worktreePath, timeoutMs }
  );
  if (unreachable.status !== 0) return `git rev-list failed: ${unreachable.stderr.trim()}`;
  return unreachable.stdout.trim().length > 0 ? 'commits not reachable from any ref' : null;
}

function removeWorkspaceFromDisk(record: WorkspaceRecord, resolved: string): boolean {
  if (!safeExistsSync(resolved)) return false;
  if (safeLstat(resolved).isSymbolicLink()) {
    throw new Error(`[WORKSPACE_SYMLINK] refusing to delete a symbolic link: ${resolved}`);
  }
  if (record.kind === 'git-worktree') {
    if (!isOwnerPath()) {
      throw new Error(
        `[WORKSPACE_OWNER_ONLY] git worktrees are removed only by the mission owner: ${resolved}`
      );
    }
    const result = safeExecResult('git', ['worktree', 'remove', '--force', resolved], {
      cwd: record.repoRoot ?? rootDir(),
      // Agent worktrees carry node_modules + dist: recursive deletion takes
      // minutes, so 60s always ended in ETIMEDOUT before the tree was gone.
      timeoutMs: 600_000,
    });
    if (result.status !== 0) {
      throw new Error(
        `[WORKSPACE_GIT_WORKTREE] git worktree remove failed for ${resolved}: ${result.stderr.trim() || result.error?.message || `exit ${String(result.status)}`}`
      );
    }
    return true;
  }
  safeRmSync(resolved, { recursive: true, force: true });
  return true;
}

/**
 * `guard.requireCleanWorktree`: probe the worktree before taking the ledger
 * lock (git status on a large tree must not block every other ledger writer)
 * and return the snapshot the probe vouched for; the locked delete refuses
 * anything else. Returns null when no probe applies.
 */
function probeWorktreeBeforeLock(
  id: string,
  options: WorkspaceLedgerOptions,
  guard: DeleteWorkspaceGuard
): WorkspaceRecordSnapshot | null {
  if (!guard.requireCleanWorktree) return null;
  const record = readLedger(options).find((candidate) => candidate.id === id);
  if (!record || record.kind !== 'git-worktree') return null;
  if (guard.expect) assertSnapshotMatches(record, guard.expect);
  const resolved = resolveWorkspacePath(record.path, options);
  if (resolved === record.path && safeExistsSync(resolved)) {
    const unsaved = describeUnsavedWorktreeWork(resolved);
    if (unsaved) throw new Error(`[WORKSPACE_DIRTY] ${resolved} kept: ${unsaved}`);
  }
  return workspaceRecordSnapshot(record);
}

/**
 * Delete a registered workspace from disk and drop its ledger record.
 * Re-validates every location invariant at deletion time; git worktrees go
 * through `git worktree remove --force` on the owner path only, never rm.
 * Callers that decided on an earlier snapshot pass `guard.expect` so a record
 * re-registered (or re-released) in between is refused instead of deleted.
 * `guard.requireCleanWorktree` probes outside the ledger lock and re-checks
 * the probed snapshot under it; work written into the worktree between the
 * probe and the removal, and ignored files, are removed with it.
 */
export function deleteRegisteredWorkspace(
  id: string,
  options: WorkspaceLedgerOptions = {},
  guard: DeleteWorkspaceGuard = {}
): DeleteWorkspaceResult {
  const probed = probeWorktreeBeforeLock(id, options, guard);
  // The disk delete runs OUTSIDE the ledger lock: `git worktree remove` on a
  // node_modules-bearing agent worktree takes minutes, and holding the 5s-
  // acquisition ledger lock across it would LOCK_TIMEOUT every concurrent
  // writer. Phase 1 only validates; the record stays so a failed delete is
  // retryable. Phase 2 drops the record, keyed on id+path so a record
  // re-registered at a different path in between is left alone.
  const staged = mutateLedger(options, (records) => {
    const record = records.find((candidate) => candidate.id === id);
    if (!record) throw new Error(`[WORKSPACE_NOT_REGISTERED] no workspace with id ${id}`);
    if (guard.expect) assertSnapshotMatches(record, guard.expect);
    if (guard.requireCleanWorktree && record.kind === 'git-worktree') {
      if (!probed) {
        throw new Error(
          `[WORKSPACE_CHANGED] ${record.id} appeared after the clean-tree probe; skipped`
        );
      }
      assertSnapshotMatches(record, probed);
    }
    const resolved = resolveWorkspacePath(record.path, options);
    if (resolved !== record.path) {
      throw new Error(`[WORKSPACE_PATH] ledger path is not canonical: ${record.path}`);
    }
    return { records: null, result: { record, resolved } };
  });
  const removedFromDisk = removeWorkspaceFromDisk(staged.record, staged.resolved);
  return mutateLedger(options, (records) => ({
    records: records.filter(
      (candidate) => !(candidate.id === id && candidate.path === staged.record.path)
    ),
    result: { record: staged.record, removedFromDisk, deletedAt: nowIsoOf(options) },
  }));
}

/**
 * Directories directly under the allowed roots that no ledger record covers.
 * Reported only — unregistered paths are never deleted.
 */
export function listUnregisteredWorkspaceDirs(options: WorkspaceLedgerOptions = {}): string[] {
  const records = readLedger(options);
  const ledgerPath = ledgerPathOf(options);
  const unregistered: string[] = [];
  for (const root of rootsOf(options)) {
    if (!safeExistsSync(root)) continue;
    let names: string[];
    try {
      names = safeReaddir(root);
    } catch {
      continue;
    }
    for (const name of [...names].sort()) {
      const candidate = path.join(root, name);
      if (candidate === ledgerPath) continue;
      try {
        if (!safeLstat(candidate).isDirectory()) continue;
      } catch {
        continue;
      }
      const covered = records.some(
        (record) => record.path === candidate || isStrictlyInside(candidate, record.path)
      );
      if (!covered) unregistered.push(candidate);
    }
  }
  return unregistered;
}
