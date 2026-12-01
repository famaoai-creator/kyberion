import {
  digestDeliverable,
  hasCompleteAssetDeliveryVersions,
} from './deliverable-dependency-receipt.js';
export { verifyProjectDependencyAcceptance } from './deliverable-dependency-receipt.js';
import {
  resolveProjectDeliverableArtifact,
  snapshotDeliverableArtifact,
  type DeliverableArtifactVersion,
} from '../project/project-deliverable-artifact.js';
import {
  ProjectDeliverableDecisionError,
  validateProjectDeliverableAcceptance,
  type DeliverableCriterionEvidence,
} from '../project/project-deliverable.js';
import { loadProjectRecord } from '../project/project-registry.js';
import { loadProjectTrackRecord } from '../project/project-track-registry.js';
import { missionBelongsToPhase } from '../mission/mission-phase-scope.js';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { readJsonLines } from '../foundation/json.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import { isRecord } from '../foundation/text.js';
import { nowIso } from '../foundation/time.js';
import { pathResolver } from '../path-resolver.js';
import type { RejectionReasonCategory } from '../contracts/rejection-reason.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReadFile,
  safeWriteFile,
} from '../secure-io.js';
import { resolveRole } from '../authority.js';
import { DELIVERABLE_INBOX_WRITER_ROLE } from '../foundation/deliverable-inbox-writer-capability.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from '../knowledge/memory-scope.js';
import { physicalScopedPath } from '../storage/physical-namespace.js';
import { safeReaddir } from '../secure-io.js';
import { sha256Hex } from '../foundation/hash.js';

export { ProjectDeliverableDecisionError } from '../project/project-deliverable.js';

export type DeliverableInboxStatus =
  'unread' | 'read' | 'accepted' | 'rejected' | 'changes_requested';

export type DeliverableRole = 'implementer' | 'reviewer' | 'orchestrator';

export interface DeliverableRoleSection {
  role: DeliverableRole;
  summary: string;
  evidence_refs: string[];
}

export interface DeliverableInboxEntry {
  /** Original canonical custody and entity chain, retained for exact-lane mutations. */
  scope?: MemoryScopeEnvelope;
  entry_id: string;
  mission_id?: string;
  title: string;
  artifact_paths: string[];
  summary: string;
  created_at: string;
  updated_at: string;
  status: DeliverableInboxStatus;
  tenant_slug?: string;
  tier?: MemoryScopeEnvelope['tier'];
  owner_nhi?: string;
  organization_id?: string;
  project_id?: string;
  deliverable_id?: string;
  phase_id?: string;
  criterion_evidence?: DeliverableCriterionEvidence[];
  artifact_versions?: DeliverableArtifactVersion[];
  kind?: string;
  /** SU-03: reviewer note attached with a rejected / changes_requested verdict. */
  verdict_note?: string;
  /** LC-10: closed-vocabulary rejection reason (see rejection-reason.ts). */
  verdict_reason_category?: RejectionReasonCategory;
  /** SU-03: who recorded the latest verdict. */
  reviewed_by?: string;
  acceptance_receipt?: HumanAcceptanceReceipt;
  delivery_receipt?: HumanDeliveryReceipt;
  /** CE-07: claims are separated by role and bound to evidence references. */
  role_sections?: DeliverableRoleSection[];
  integrated_summary?: string;
}

export interface HumanAcceptanceReceipt {
  receipt_id: string;
  actor_id: string;
  actor_type: 'human';
  authenticated: true;
  auth_method: 'surface_session' | 'totp' | 'passkey';
  artifact_digest: string;
  responsibility_statement: string;
  accepted_at: string;
}

export interface HumanDeliveryReceipt {
  receipt_id: string;
  actor_id: string;
  actor_type: 'human';
  authenticated: true;
  auth_method: HumanAcceptanceReceipt['auth_method'];
  artifact_digest: string;
  destination: string;
  delivered_at: string;
}

export interface DeliverableInboxQuery {
  /** Exact durable identity, applied before sorting and result limits. */
  entryId?: string;
  query?: string;
  missionId?: string;
  tenant?: string;
  status?: DeliverableInboxStatus | DeliverableInboxStatus[] | string | string[];
  limit?: number;
  /** Exact server-owned scope, used for delivery reconciliation. */
  scope?: MemoryScopeEnvelope;
  /** An authenticated owner's private lane, never inferred from a tenant. */
  ownerNhi?: string;
}

const INBOX_PATH = pathResolver.shared(path.join('inbox', 'entries.jsonl'));
const LOCK_TIMEOUT_MS = 5000;
const INBOX_ENTRY_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/deliverable-inbox-entry.schema.json'
);
const inboxEntryFiles = new WeakMap<DeliverableInboxEntry, string>();

/** Existing shared history plus physically isolated lanes; symlinks are never followed. */
function inboxFiles(base = path.dirname(INBOX_PATH)): string[] {
  const visit = (dir: string): string[] => {
    if (!safeExistsSync(dir)) return [];
    const stat = safeLstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    return safeReaddir(dir).flatMap((name) => {
      const file = assertSafeRepositoryPath(path.join(dir, name), { allowMissingLeaf: true });
      const entry = safeLstat(file);
      if (entry.isSymbolicLink()) return [];
      return name === 'entries.jsonl' ? [file] : entry.isDirectory() ? visit(file) : [];
    });
  };
  return visit(base);
}

function inboxPath(scope?: MemoryScopeEnvelope): string {
  const file = scope
    ? pathResolver.rootResolve(
        physicalScopedPath(
          'active/shared/inbox',
          { ...scope, nhi_id: scope.owner_nhi ?? scope.nhi_id },
          'entries.jsonl'
        )
      )
    : INBOX_PATH;
  return assertSafeRepositoryPath(file, { allowMissingLeaf: true });
}

function ensureInboxDir(filePath = inboxPath()): void {
  // mkdir only when missing: a writer granted just the entries file
  // (infrastructure_sentinel delivering a dot digest) may not mkdir the inbox root.
  if (!safeExistsSync(path.dirname(filePath)))
    safeMkdir(path.dirname(filePath), { recursive: true });
}

function inboxEntryCatalog(filePath: string): GovernedCatalog<DeliverableInboxEntry> {
  return defineCatalog<DeliverableInboxEntry>({
    id: 'deliverable-inbox-entry',
    path: filePath,
    schema: INBOX_ENTRY_SCHEMA_PATH,
  });
}

function withInboxLock<T>(fn: () => T): T {
  const resource = `deliverable-inbox-${sha256Hex(inboxPath())}`;
  return withLockSync(resource, fn, LOCK_TIMEOUT_MS);
}

function normalizeEntry(value: unknown): DeliverableInboxEntry | null {
  if (!isRecord(value)) return null;
  const parsed = { ...value } as Partial<DeliverableInboxEntry>;
  if (typeof parsed.entry_id !== 'string') return null;
  return parsed as DeliverableInboxEntry;
}

function readInboxEntries(filePath?: string): DeliverableInboxEntry[] {
  if (!filePath) return inboxFiles().flatMap((file) => readInboxEntries(file));
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(`[DELIVERABLE_INBOX] entries must be a regular file: ${filePath}`);
  }
  const catalog = inboxEntryCatalog(filePath);
  return readJsonLines<DeliverableInboxEntry | null>(filePath, {
    onMalformed: (error) => {
      if (
        error instanceof Error &&
        (error.message.startsWith('Invalid catalog deliverable-inbox-entry') ||
          error.message.startsWith('[DELIVERABLE_INBOX]'))
      ) {
        throw error;
      }
    },
    map: (value, lineNumber) => {
      const normalized = normalizeEntry(value);
      if (!normalized) return null;
      const entry = catalog.validate(normalized, `${filePath}:${lineNumber}`);
      if (entry.scope) {
        const scope = assertMemoryScope(entry.scope);
        if (scope.tier === 'personal' && !scope.owner_nhi)
          throw new Error('[DELIVERABLE_INBOX] Personal entry requires owner_nhi');
        for (const key of [
          'tier',
          'tenant_slug',
          'owner_nhi',
          'organization_id',
          'project_id',
        ] as const) {
          if (entry[key] !== scope[key])
            throw new Error('[DELIVERABLE_INBOX] Stored scope differs from its custody projection');
        }
        if (path.resolve(inboxPath(scope)) !== path.resolve(filePath))
          throw new Error('[DELIVERABLE_INBOX] Stored scope differs from its physical lane');
      }
      validateDeliverableRoleSections(entry);
      inboxEntryFiles.set(entry, filePath);
      return entry;
    },
  }).filter((entry): entry is DeliverableInboxEntry => Boolean(entry));
}

function writeInboxEntries(entries: DeliverableInboxEntry[], filePath?: string): void {
  if (!filePath) {
    const groups = new Map<string, DeliverableInboxEntry[]>();
    for (const entry of entries) {
      const target =
        inboxEntryFiles.get(entry) ||
        inboxPath(
          entry.scope ||
            (entry.tier
              ? {
                  tier: entry.tier,
                  tenant_slug: entry.tenant_slug,
                  owner_nhi: entry.owner_nhi,
                  organization_id: entry.organization_id,
                  project_id: entry.project_id,
                }
              : undefined)
        );
      groups.set(target, [...(groups.get(target) || []), entry]);
    }
    for (const [target, rows] of groups) writeInboxEntries(rows, target);
    return;
  }
  ensureInboxDir(filePath);
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(`[DELIVERABLE_INBOX] entries must be a regular file: ${filePath}`);
  }
  const catalog = inboxEntryCatalog(filePath);
  const serialized = entries
    .map((entry) => JSON.stringify(catalog.validate(entry, filePath)))
    .join('\n');
  writeInboxText(filePath, serialized ? `${serialized}\n` : '');
}

/** The inbox is a JSONL ledger (not JSON state): every whole-file write goes through here. */
function writeInboxText(filePath: string, text: string): void {
  safeWriteFile(filePath, text);
}

function normalizeStatusFilter(
  status?: DeliverableInboxQuery['status']
): Set<DeliverableInboxStatus> | null {
  if (!status) return null;
  const values = Array.isArray(status) ? status : [status];
  return new Set(
    values
      .map((value) => String(value).trim().toLowerCase())
      .filter(
        (value): value is DeliverableInboxStatus =>
          value === 'unread' ||
          value === 'read' ||
          value === 'accepted' ||
          value === 'rejected' ||
          value === 'changes_requested'
      )
  );
}

function collectSearchText(entry: DeliverableInboxEntry): string {
  return [
    entry.entry_id,
    entry.mission_id,
    entry.title,
    entry.summary,
    entry.tenant_slug,
    entry.kind,
    ...entry.artifact_paths,
    entry.status,
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ')
    .toLowerCase();
}

export function addInboxEntry(input: {
  missionId?: string;
  title: string;
  artifactPaths?: string[];
  summary?: string;
  tenantSlug?: string;
  scope?: MemoryScopeEnvelope;
  deliverableId?: string;
  phaseId?: string;
  criterionEvidence?: DeliverableCriterionEvidence[];
  kind?: string;
  status?: DeliverableInboxStatus;
  entryId?: string;
  /** Atomically return an existing entry with this explicit identity. */
  ifAbsent?: boolean;
  createdAt?: string;
  roleSections?: DeliverableRoleSection[];
  integratedSummary?: string;
}): DeliverableInboxEntry {
  const scope = input.scope ? assertMemoryScope(input.scope) : undefined;
  if (scope?.tier === 'personal' && !scope.owner_nhi?.trim())
    throw new Error('[DELIVERABLE_INBOX] Personal inbox requires owner_nhi');
  if (scope && input.tenantSlug && scope.tenant_slug !== input.tenantSlug)
    throw new Error('[DELIVERABLE_INBOX] Conflicting tenant scope');
  if (scope?.mission_id && input.missionId && scope.mission_id !== input.missionId.trim())
    throw new Error('[DELIVERABLE_INBOX] Conflicting mission scope');
  if (input.deliverableId && !scope?.project_id) {
    throw new Error('[DELIVERABLE_INBOX] A project deliverable requires a scoped project');
  }
  if (input.phaseId && !input.deliverableId)
    throw new Error('[DELIVERABLE_INBOX] Phase submission requires a Project Deliverable');
  const filePath = inboxPath(scope);
  const now = nowIso();
  // Persisted paths are repo-relative and portable: an absolute path embeds
  // the operator's machine layout in the shared store and dies on any host
  // whose checkout lives elsewhere. Non-path refs (trace:, receipt:, …) pass
  // through unchanged.
  const normalizeStoredRef = (ref: unknown): string =>
    pathResolver.toRepoRelative(String(ref).trim()).split(path.sep).join('/');
  const entry: DeliverableInboxEntry = {
    entry_id: input.entryId || `INBOX-${randomUUID().slice(0, 8).toUpperCase()}`,
    mission_id: input.missionId?.trim() || scope?.mission_id || undefined,
    title: input.title.trim() || input.missionId?.trim() || 'Deliverable',
    artifact_paths: Array.from(
      new Set((input.artifactPaths || []).map(normalizeStoredRef).filter(Boolean))
    ),
    summary: input.summary?.trim() || '',
    created_at: input.createdAt || now,
    updated_at: input.createdAt || now,
    status: input.status || 'unread',
    tenant_slug: scope?.tenant_slug || input.tenantSlug?.trim() || undefined,
    ...(scope
      ? {
          scope,
          tier: scope.tier,
          ...(scope.owner_nhi ? { owner_nhi: scope.owner_nhi } : {}),
          ...(scope.organization_id ? { organization_id: scope.organization_id } : {}),
          ...(scope.project_id ? { project_id: scope.project_id } : {}),
        }
      : {}),
    deliverable_id: input.deliverableId,
    ...(input.phaseId ? { phase_id: input.phaseId } : {}),
    criterion_evidence: input.criterionEvidence?.map((entry) => ({
      criterion: entry.criterion.trim(),
      evidence_refs: entry.evidence_refs.map(normalizeStoredRef),
    })),
    kind: input.kind?.trim() || undefined,
    ...(input.roleSections?.length
      ? {
          role_sections: input.roleSections.map((section) => ({
            ...section,
            evidence_refs: section.evidence_refs.map(normalizeStoredRef),
          })),
        }
      : {}),
    ...(input.integratedSummary?.trim()
      ? { integrated_summary: input.integratedSummary.trim() }
      : {}),
  };
  validateDeliverableRoleSections(entry);

  return withInboxLock(() => {
    // The narrow inbox writer (a shared store, every tenant's entries) may only
    // append: keep every existing byte, whatever an older or odd line holds.
    if (resolveRole() === DELIVERABLE_INBOX_WRITER_ROLE)
      return appendInboxEntryRaw(entry, input, filePath);
    const entries = readInboxEntries(filePath);
    const existing =
      input.ifAbsent && input.entryId
        ? entries.find((item) => item.entry_id === input.entryId)
        : undefined;
    if (existing) {
      assertSameInboxIdentity(existing, entry);
      return existing;
    }
    entries.push(entry);
    writeInboxEntries(entries, filePath);
    return entry;
  });
}

function assertSameInboxIdentity(
  existing: DeliverableInboxEntry,
  entry: DeliverableInboxEntry
): void {
  if (
    existing.title !== entry.title ||
    existing.summary !== entry.summary ||
    existing.kind !== entry.kind ||
    existing.deliverable_id !== entry.deliverable_id ||
    existing.phase_id !== entry.phase_id ||
    JSON.stringify(existing.criterion_evidence) !== JSON.stringify(entry.criterion_evidence) ||
    existing.mission_id !== entry.mission_id ||
    existing.tenant_slug !== entry.tenant_slug ||
    JSON.stringify(existing.scope) !== JSON.stringify(entry.scope) ||
    existing.tier !== entry.tier ||
    existing.owner_nhi !== entry.owner_nhi ||
    existing.organization_id !== entry.organization_id ||
    existing.project_id !== entry.project_id ||
    JSON.stringify(existing.artifact_paths) !== JSON.stringify(entry.artifact_paths) ||
    JSON.stringify(existing.role_sections) !== JSON.stringify(entry.role_sections) ||
    existing.integrated_summary !== entry.integrated_summary
  ) {
    throw new Error('[DELIVERABLE_INBOX] idempotency identity conflicts with existing entry');
  }
}

/**
 * Append one schema-validated entry to the raw entries file, keeping every
 * existing line verbatim (malformed or older-format lines included). An
 * `ifAbsent` id is looked up tolerantly: only lines that parse are compared.
 * Call holding the inbox lock.
 */
function appendInboxEntryRaw(
  entry: DeliverableInboxEntry,
  input: { entryId?: string; ifAbsent?: boolean },
  filePath = inboxPath()
): DeliverableInboxEntry {
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(`[DELIVERABLE_INBOX] entries must be a regular file: ${filePath}`);
  }
  const raw = safeExistsSync(filePath)
    ? (safeReadFile(filePath, { encoding: 'utf8' }) as string)
    : '';
  if (input.ifAbsent && input.entryId) {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let parsed: DeliverableInboxEntry | null = null;
      try {
        parsed = normalizeEntry(JSON.parse(line));
      } catch {
        continue;
      }
      if (parsed?.entry_id !== input.entryId) continue;
      assertSameInboxIdentity(parsed, entry);
      return parsed;
    }
  }
  const validated = inboxEntryCatalog(filePath).validate(entry, filePath);
  ensureInboxDir(filePath);
  const separator = raw === '' || raw.endsWith('\n') ? '' : '\n';
  // Appended by rewriting the whole text: the writer-role guard compares full content with the file.
  writeInboxText(filePath, `${raw}${separator}${JSON.stringify(validated)}\n`);
  return validated;
}

/** Fail closed when a role section points to evidence outside this deliverable. */
export function validateDeliverableRoleSections(
  entry: Pick<DeliverableInboxEntry, 'artifact_paths' | 'role_sections'>
): void {
  const artifacts = new Set(entry.artifact_paths);
  for (const section of entry.role_sections || []) {
    if (!section.summary.trim() || section.evidence_refs.length === 0) {
      throw new Error(`[CE-07] ${section.role} section must contain summary and evidence_refs`);
    }
    for (const ref of section.evidence_refs) {
      if (
        !artifacts.has(ref) &&
        !ref.startsWith('trace:') &&
        !ref.startsWith('run-graph:') &&
        !ref.startsWith('receipt:')
      ) {
        throw new Error(`[CE-07] role section evidence is not bound to the deliverable: ${ref}`);
      }
    }
  }
}

export function listInboxEntries(query: DeliverableInboxQuery = {}): DeliverableInboxEntry[] {
  const statusFilter = normalizeStatusFilter(query.status);
  const missionFilter = query.missionId?.trim().toUpperCase() || '';
  const tenantFilter = query.tenant?.trim().toLowerCase() || '';
  const textFilter = query.query?.trim().toLowerCase() || '';
  const ownerHash = query.ownerNhi ? sha256Hex(query.ownerNhi) : undefined;
  const files = query.scope
    ? [inboxPath(assertMemoryScope(query.scope))]
    : inboxFiles().filter((file) => {
        const segments = path.relative(path.dirname(INBOX_PATH), file).split(path.sep);
        return (
          segments[0] !== 'personal' ||
          Boolean(ownerHash && segments[2] === 'owners' && segments[3] === ownerHash)
        );
      });
  const entries = files
    .flatMap((file) => readInboxEntries(file))
    .filter((entry) => {
      if (
        entry.tier === 'personal' &&
        (!query.ownerNhi || query.ownerNhi !== entry.owner_nhi) &&
        query.scope?.owner_nhi !== entry.owner_nhi
      )
        return false;
      if (query.entryId !== undefined && entry.entry_id !== query.entryId) return false;
      if (statusFilter && !statusFilter.has(entry.status)) return false;
      if (missionFilter && entry.mission_id?.toUpperCase() !== missionFilter) return false;
      if (
        tenantFilter &&
        !`${entry.tenant_slug || ''} ${entry.summary} ${entry.title}`
          .toLowerCase()
          .includes(tenantFilter)
      ) {
        return false;
      }
      if (textFilter && !collectSearchText(entry).includes(textFilter)) return false;
      return true;
    });

  return entries
    .sort((left, right) => {
      const leftTime = left.updated_at || left.created_at;
      const rightTime = right.updated_at || right.created_at;
      return rightTime.localeCompare(leftTime);
    })
    .slice(0, Math.max(1, query.limit || 50));
}

/**
 * Rewrite one entry's stored refs through `map`; returns true when anything
 * changed. Covers both `artifact_paths` and role-section `evidence_refs` —
 * the two are bound by exact-match validation and must move together.
 */
function rewriteEntryRefs(entry: DeliverableInboxEntry, map: (ref: string) => string): boolean {
  let changed = false;
  const nextPaths = entry.artifact_paths.map((ref) => {
    const next = map(ref);
    if (next !== ref) changed = true;
    return next;
  });
  if (changed) entry.artifact_paths = nextPaths;
  if (entry.role_sections?.length) {
    const nextSections = entry.role_sections.map((section) => {
      let sectionChanged = false;
      const evidence_refs = section.evidence_refs.map((ref) => {
        const next = map(ref);
        if (next !== ref) sectionChanged = true;
        return next;
      });
      if (sectionChanged) changed = true;
      return sectionChanged ? { ...section, evidence_refs } : section;
    });
    entry.role_sections = nextSections;
  }
  return changed;
}

/**
 * The stored path form is repo-relative: older entries persisted
 * machine-absolute paths, which break on other hosts. Rewrites any absolute
 * stored ref that resolves under the repository root. Idempotent.
 */
export function normalizeStoredInboxPaths(): number {
  return withInboxLock(() => {
    const entries = readInboxEntries();
    const changed = entries.filter((entry) =>
      rewriteEntryRefs(entry, (ref) =>
        path.isAbsolute(String(ref || '').trim())
          ? pathResolver.toRepoRelative(String(ref).trim()).split(path.sep).join('/')
          : ref
      )
    ).length;
    if (changed > 0) writeInboxEntries(entries);
    return changed;
  });
}

/**
 * Mission finish moves `<…>/missions/…/<id>` under `active/archive/missions/`:
 * refs pointing into the moved tree are rewritten to the archived location so
 * the entry keeps resolving (its owner's files still exist — just elsewhere).
 */
export function repointMissionInboxPaths(
  missionId: string,
  fromDir: string,
  toDir: string
): number {
  const upperId = String(missionId || '')
    .trim()
    .toUpperCase();
  const normalize = (value: string) => {
    // No trailing-slash regex: stored values are untrusted input and a
    // `\/+$` pattern is a CodeQL polynomial-ReDoS flag; a loop is linear.
    let normalized = pathResolver
      .toRepoRelative(String(value || '').trim())
      .split(path.sep)
      .join('/');
    while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    return normalized;
  };
  const from = normalize(fromDir);
  const to = normalize(toDir);
  if (!upperId || !from || !to || from === to) return 0;
  const repoint = (ref: string) =>
    ref === from ? to : ref.startsWith(`${from}/`) ? `${to}${ref.slice(from.length)}` : ref;
  return withInboxLock(() => {
    const entries = readInboxEntries();
    const changed = entries.filter(
      (entry) => entry.mission_id?.toUpperCase() === upperId && rewriteEntryRefs(entry, repoint)
    ).length;
    if (changed > 0) writeInboxEntries(entries);
    return changed;
  });
}

function assertProjectSubmissionScope(
  entry: DeliverableInboxEntry,
  requested: MemoryScopeEnvelope | undefined
): void {
  if (!entry.deliverable_id) return;
  const scope = entry.scope;
  if (
    !scope?.project_id ||
    !requested ||
    requested.tier !== scope.tier ||
    requested.tenant_slug !== scope.tenant_slug ||
    requested.organization_id !== scope.organization_id ||
    requested.project_id !== scope.project_id ||
    requested.mission_id !== scope.mission_id ||
    requested.task_id !== scope.task_id ||
    requested.session_id !== scope.session_id
  ) {
    throw new ProjectDeliverableDecisionError('scope', 'Submission is unavailable in this scope');
  }
}

export function markInboxEntry(
  entryId: string,
  status: DeliverableInboxStatus,
  options: {
    scope?: MemoryScopeEnvelope;
    verdictNote?: string;
    reviewedBy?: string;
    verdictReasonCategory?: RejectionReasonCategory;
  } = {}
): DeliverableInboxEntry | null {
  const normalizedId = String(entryId || '').trim();
  if (!normalizedId) return null;
  if (status === 'accepted') {
    throw new Error(
      '[POLICY_VIOLATION] Use acceptInboxEntryWithHumanReceipt for final deliverable acceptance'
    );
  }
  return withInboxLock(() => {
    const filePath = inboxPath(options.scope ? assertMemoryScope(options.scope) : undefined);
    const entries = readInboxEntries(filePath).filter(
      (entry) =>
        entry.tier !== 'personal' ||
        Boolean(options.scope?.owner_nhi && entry.owner_nhi === options.scope.owner_nhi)
    );
    const index = entries.findIndex((entry) => entry.entry_id === normalizedId);
    if (index < 0) return null;
    const entry = entries[index];
    assertProjectSubmissionScope(entry, options.scope);
    if (entry.deliverable_id && entry.status === 'accepted') {
      if (status === 'read') return entry;
      throw new ProjectDeliverableDecisionError(
        'closed',
        'An accepted project deliverable cannot be revised'
      );
    }
    const verdictNote = options.verdictNote?.trim();
    const reviewedBy = options.reviewedBy?.trim();
    if (entry.deliverable_id && (status === 'changes_requested' || status === 'rejected')) {
      const { deliverable } = resolveProjectSubmissionCommitment(entry);
      if (!reviewedBy || reviewedBy !== deliverable.accepting_actor_id) {
        throw new ProjectDeliverableDecisionError(
          'accepting_party',
          'The Project deliverable verdict requires its designated accepting party'
        );
      }
    }
    const verdictReasonCategory = options.verdictReasonCategory;
    entries[index] = {
      ...entry,
      status,
      ...(verdictNote ? { verdict_note: verdictNote } : {}),
      ...(verdictReasonCategory ? { verdict_reason_category: verdictReasonCategory } : {}),
      ...(reviewedBy ? { reviewed_by: reviewedBy } : {}),
      updated_at: nowIso(),
    };
    writeInboxEntries(entries, filePath);
    return entries[index];
  });
}

function resolveProjectSubmissionCommitment(entry: DeliverableInboxEntry) {
  const scope = entry.scope;
  const project = scope?.project_id ? loadProjectRecord(scope.project_id) : null;
  if (
    !scope ||
    !project ||
    project.tier !== scope.tier ||
    project.tenant_slug !== scope.tenant_slug ||
    project.organization_id !== scope.organization_id
  ) {
    throw new ProjectDeliverableDecisionError(
      'scope',
      'Project commitment is unavailable in this scope'
    );
  }
  const deliverable = project.deliverables?.find(
    (commitment) => commitment.deliverable_id === entry.deliverable_id
  );
  if (!deliverable)
    throw new ProjectDeliverableDecisionError('requirements', 'Unknown project commitment');
  return { scope, project, deliverable };
}

/** Read accepted commitments in the project lane and its mission sublanes. */
export function readProjectDeliverableAcceptances(
  scope: MemoryScopeEnvelope
): ReadonlyMap<string | undefined, ReadonlySet<string>> {
  const project = assertMemoryScope(scope);
  const accepted = new Map<string | undefined, Set<string>>();
  if (!project.project_id || project.tier === 'personal') return accepted;
  const projectFile = inboxPath(project);
  const files = project.tenant_slug ? inboxFiles(path.dirname(projectFile)) : [projectFile];
  for (const file of files) {
    for (const entry of readInboxEntries(file)) {
      if (
        entry.status === 'accepted' &&
        entry.deliverable_id &&
        entry.scope?.project_id === project.project_id &&
        entry.scope.tier === project.tier &&
        entry.scope.tenant_slug === project.tenant_slug &&
        entry.scope.organization_id === project.organization_id &&
        entry.acceptance_receipt?.authenticated === true &&
        entry.acceptance_receipt.actor_type === 'human' &&
        entry.acceptance_receipt.artifact_digest === digestDeliverable(entry)
      ) {
        const phase = accepted.get(entry.phase_id);
        if (phase) phase.add(entry.deliverable_id);
        else accepted.set(entry.phase_id, new Set([entry.deliverable_id]));
      }
    }
  }
  return accepted;
}

export function acceptedProjectDeliverableIds(
  scope: MemoryScopeEnvelope,
  phaseId?: string
): Set<string> {
  const accepted = readProjectDeliverableAcceptances(scope);
  return phaseId === undefined
    ? new Set([...accepted.values()].flatMap((ids) => [...ids]))
    : new Set([...(accepted.get(undefined) ?? []), ...(accepted.get(phaseId) ?? [])]);
}

/**
 * Record final acceptance only from an authenticated human principal. A plain
 * status update remains available for non-final review states, but accepted
 * deliverables must carry an immutable receipt that binds the reviewer to the
 * exact artifact set presented at acceptance time.
 */
export function acceptInboxEntryWithHumanReceipt(input: {
  scope?: MemoryScopeEnvelope;
  entryId: string;
  actorId: string;
  authenticated: boolean;
  authMethod: HumanAcceptanceReceipt['auth_method'];
  responsibilityStatement: string;
}): DeliverableInboxEntry | null {
  if (!input.authenticated) {
    throw new Error('[POLICY_VIOLATION] Deliverable acceptance requires an authenticated human');
  }
  if (!input.actorId.trim()) {
    throw new Error('[POLICY_VIOLATION] Deliverable acceptance requires a human actor id');
  }
  if (!input.responsibilityStatement.trim()) {
    throw new Error(
      '[POLICY_VIOLATION] Deliverable acceptance requires a responsibility statement'
    );
  }
  return withInboxLock(() => {
    const filePath = inboxPath(input.scope ? assertMemoryScope(input.scope) : undefined);
    const entries = readInboxEntries(filePath).filter(
      (entry) =>
        entry.tier !== 'personal' ||
        Boolean(input.scope?.owner_nhi && entry.owner_nhi === input.scope.owner_nhi)
    );
    const index = entries.findIndex((entry) => entry.entry_id === input.entryId.trim());
    if (index < 0) return null;
    const entry = entries[index];
    let versioned = entry;
    if (entry.deliverable_id) {
      assertProjectSubmissionScope(entry, input.scope);
      const { scope, project, deliverable } = resolveProjectSubmissionCommitment(entry);
      validateProjectDeliverableAcceptance({
        deliverable,
        actorId: input.actorId.trim(),
        artifactRefs: entry.artifact_paths,
        criterionEvidence: entry.criterion_evidence ?? [],
      });
      const refs = new Set([
        ...entry.artifact_paths,
        ...(entry.criterion_evidence ?? []).flatMap((item) => item.evidence_refs),
      ]);
      const artifacts = new Map(
        [...refs].map((ref) => [ref, resolveProjectDeliverableArtifact(ref, project)])
      );
      if (entry.phase_id) {
        const phase = loadProjectTrackRecord(entry.phase_id);
        if (
          !phase ||
          phase.project_id !== project.project_id ||
          phase.tier !== project.tier ||
          phase.tenant_slug !== project.tenant_slug ||
          !phase.required_deliverable_ids?.includes(entry.deliverable_id) ||
          (scope.mission_id && !missionBelongsToPhase(scope, entry.phase_id)) ||
          [...artifacts.values()].some((artifact) => artifact.track_id !== entry.phase_id)
        )
          throw new ProjectDeliverableDecisionError(
            'scope',
            'Submission no longer matches the selected Phase'
          );
      }
      const submitted = new Set(
        entry.artifact_paths.map((ref) => {
          const artifact = artifacts.get(ref)!;
          if (entry.mission_id && artifact.mission_id !== entry.mission_id) {
            throw new ProjectDeliverableDecisionError(
              'requirements',
              'Submitted artifact no longer belongs to the mission'
            );
          }
          return `${artifact.kind}:${artifact.storage_class}`;
        })
      );
      for (const expected of deliverable.outcome.expected_artifacts) {
        if (!submitted.has(`${expected.kind}:${expected.storage_class}`)) {
          throw new ProjectDeliverableDecisionError(
            'requirements',
            'A required artifact has not been submitted'
          );
        }
      }
      if (!entry.acceptance_receipt || entry.artifact_versions) {
        const versions = [...artifacts.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([ref, artifact]) => snapshotDeliverableArtifact(ref, artifact));
        versioned = { ...entry, artifact_versions: versions };
      }
    }
    const digest = digestDeliverable(versioned);
    const receipt = entry.acceptance_receipt;
    if (entry.status === 'accepted' && receipt) {
      if (
        receipt.actor_id !== input.actorId.trim() ||
        receipt.artifact_digest !== digest ||
        receipt.responsibility_statement !== input.responsibilityStatement.trim()
      ) {
        throw new Error(
          '[POLICY_VIOLATION] Deliverable already has a different acceptance receipt'
        );
      }
      return entry;
    }
    const now = nowIso();
    const updated: DeliverableInboxEntry = {
      ...versioned,
      status: 'accepted',
      updated_at: now,
      reviewed_by: input.actorId.trim(),
      acceptance_receipt: {
        receipt_id: `ACCEPT-${randomUUID().slice(0, 12).toUpperCase()}`,
        actor_id: input.actorId.trim(),
        actor_type: 'human',
        authenticated: true,
        auth_method: input.authMethod,
        artifact_digest: digest,
        responsibility_statement: input.responsibilityStatement.trim(),
        accepted_at: now,
      },
    };
    entries[index] = updated;
    writeInboxEntries(entries, filePath);
    return updated;
  });
}

/** Finalize an accepted artifact for an external or durable destination. */
export function finalizeAcceptedDeliverable(input: {
  scope?: MemoryScopeEnvelope;
  entryId: string;
  actorId: string;
  authenticated: boolean;
  authMethod: HumanDeliveryReceipt['auth_method'];
  destination: string;
}): DeliverableInboxEntry | null {
  if (!input.authenticated || !input.actorId.trim()) {
    throw new Error('[POLICY_VIOLATION] Deliverable delivery requires an authenticated human');
  }
  if (!input.destination.trim()) {
    throw new Error('[POLICY_VIOLATION] Deliverable delivery requires a destination');
  }
  return withInboxLock(() => {
    const filePath = inboxPath(input.scope ? assertMemoryScope(input.scope) : undefined);
    const entries = readInboxEntries(filePath).filter(
      (entry) =>
        entry.tier !== 'personal' ||
        Boolean(input.scope?.owner_nhi && entry.owner_nhi === input.scope.owner_nhi)
    );
    const index = entries.findIndex((entry) => entry.entry_id === input.entryId.trim());
    if (index < 0) return null;
    const entry = entries[index];
    assertProjectSubmissionScope(entry, input.scope);
    if (entry.status !== 'accepted' || !entry.acceptance_receipt) {
      throw new Error('[POLICY_VIOLATION] Deliverable must have a human acceptance receipt first');
    }
    const digest = digestDeliverable(entry);
    if (digest !== entry.acceptance_receipt.artifact_digest) {
      throw new Error('[POLICY_VIOLATION] Deliverable changed after human acceptance');
    }
    const receipt = entry.delivery_receipt;
    const assetDelivery = input.destination.trim().startsWith('asset:');
    if (assetDelivery && (!entry.deliverable_id || !hasCompleteAssetDeliveryVersions(entry)))
      throw new Error(
        '[POLICY_VIOLATION] Asset delivery requires complete accepted Artifact versions'
      );
    if (entry.deliverable_id && receipt) {
      if (
        receipt.artifact_digest !== digest ||
        receipt.destination !== input.destination.trim() ||
        receipt.actor_id !== input.actorId.trim()
      ) {
        throw new Error('[POLICY_VIOLATION] Deliverable already has a different delivery receipt');
      }
      if (!assetDelivery) return entry;
    }
    if (entry.artifact_versions) {
      const scope = entry.scope;
      if (!scope?.project_id) throw new Error('Accepted artifact version has no Project scope.');
      for (const version of entry.artifact_versions) {
        const current = snapshotDeliverableArtifact(
          version.artifact_ref,
          resolveProjectDeliverableArtifact(version.artifact_ref, {
            ...scope,
            project_id: scope.project_id,
          })
        );
        if (
          current.record_sha256 !== version.record_sha256 ||
          current.content_sha256 !== version.content_sha256
        )
          throw new Error('[POLICY_VIOLATION] Artifact version changed after human acceptance');
      }
    }
    if (entry.deliverable_id && receipt) return entry;
    const now = nowIso();
    const updated: DeliverableInboxEntry = {
      ...entry,
      updated_at: now,
      delivery_receipt: {
        receipt_id: `DELIVER-${randomUUID().slice(0, 12).toUpperCase()}`,
        actor_id: input.actorId.trim(),
        actor_type: 'human',
        authenticated: true,
        auth_method: input.authMethod,
        artifact_digest: digest,
        destination: input.destination.trim(),
        delivered_at: now,
      },
    };
    entries[index] = updated;
    writeInboxEntries(entries, filePath);
    return updated;
  });
}
