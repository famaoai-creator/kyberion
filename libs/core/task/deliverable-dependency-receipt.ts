import { createHash } from 'node:crypto';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { streamJsonLines } from '../storage/jsonl-read.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from '../knowledge/memory-scope.js';
import { pathResolver } from '../path-resolver.js';
import { assertSafeRepositoryPath, safeExistsSync, safeLstat } from '../secure-io.js';
import { physicalScopedPath } from '../storage/physical-namespace.js';
import type { DeliverableInboxEntry } from './deliverable-inbox.js';

export function digestDeliverable(entry: DeliverableInboxEntry): string {
  const payload = JSON.stringify({
    entry_id: entry.entry_id,
    mission_id: entry.mission_id || null,
    title: entry.title,
    summary: entry.summary,
    artifact_paths: [...entry.artifact_paths].sort(),
    ...(entry.artifact_versions ? { artifact_versions: entry.artifact_versions } : {}),
    ...(entry.phase_id ? { phase_id: entry.phase_id } : {}),
    ...(entry.deliverable_id
      ? { deliverable_id: entry.deliverable_id, criterion_evidence: entry.criterion_evidence }
      : {}),
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function scopedDeliveryReceiptPath(scope: MemoryScopeEnvelope): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(physicalScopedPath('active/shared/inbox', scope, 'entries.jsonl')),
    { allowMissingLeaf: true }
  );
}

function* readScopedDeliveryEntries(file: string): Iterable<DeliverableInboxEntry> {
  if (!safeExistsSync(file) || !safeLstat(file).isFile()) return;
  const catalog = defineCatalog<DeliverableInboxEntry>({
    id: 'deliverable-dependency-receipt',
    path: file,
    schema: pathResolver.knowledge('product/schemas/deliverable-inbox-entry.schema.json'),
  });
  yield* streamJsonLines<DeliverableInboxEntry>(file, {
    map: (value, line) => catalog.validate(value, `${file}:${line}`),
  });
}

function findUniqueDeliveryEntry(
  entries: Iterable<DeliverableInboxEntry>,
  matches: (entry: DeliverableInboxEntry) => boolean
): DeliverableInboxEntry | undefined {
  let match: DeliverableInboxEntry | undefined;
  for (const entry of entries) {
    if (!matches(entry)) continue;
    if (match) return undefined;
    match = entry;
  }
  return match;
}

type ReceiptIndex = Map<string, DeliverableInboxEntry[]>;

export function createDependencyReceiptReader() {
  const files = new Map<string, { byReceipt: ReceiptIndex; byDeliverable: ReceiptIndex }>();
  function add(index: ReceiptIndex, key: string, entry: DeliverableInboxEntry) {
    const matches = index.get(key);
    if (matches) matches.push(entry);
    else index.set(key, [entry]);
  }
  return (scope: MemoryScopeEnvelope, field: 'byReceipt' | 'byDeliverable', key: string) => {
    const file = scopedDeliveryReceiptPath(scope);
    let index = files.get(file);
    if (!index) {
      index = { byReceipt: new Map(), byDeliverable: new Map() };
      for (const entry of readScopedDeliveryEntries(file)) {
        if (entry.acceptance_receipt)
          add(index.byReceipt, entry.acceptance_receipt.receipt_id, entry);
        if (entry.status === 'accepted' && entry.deliverable_id)
          add(index.byDeliverable, entry.deliverable_id, entry);
      }
      files.set(file, index);
    }
    return index[field].get(key) ?? [];
  };
}

export type DependencyReceiptReader = ReturnType<typeof createDependencyReceiptReader>;

/** A handover must pin every delivered artifact and its acceptance evidence. */
export function hasCompleteAssetDeliveryVersions(entry: DeliverableInboxEntry): boolean {
  const versions = entry.artifact_versions ?? [];
  const refs = new Set(versions.map((version) => version.artifact_ref));
  const expected = new Set([
    ...entry.artifact_paths,
    ...(entry.criterion_evidence?.flatMap((criterion) => criterion.evidence_refs) ?? []),
  ]);
  return (
    entry.artifact_paths.length > 0 &&
    versions.length === refs.size &&
    refs.size === expected.size &&
    [...expected].every((ref) => refs.has(ref))
  );
}

export function readProjectAssetDelivery(
  scopeInput: MemoryScopeEnvelope,
  receiptId: string,
  assetId: string
) {
  const scope = assertMemoryScope(scopeInput);
  if (
    scope.tier !== 'confidential' ||
    !scope.tenant_slug ||
    !scope.organization_id ||
    !scope.project_id
  )
    return undefined;
  const entry = findUniqueDeliveryEntry(
    readScopedDeliveryEntries(scopedDeliveryReceiptPath(scope)),
    (entry) => entry.delivery_receipt?.receipt_id === receiptId
  );
  if (!entry) return undefined;
  const delivery = entry.delivery_receipt!;
  const acceptance = entry.acceptance_receipt;
  if (
    entry.status !== 'accepted' ||
    !entry.deliverable_id ||
    !hasCompleteAssetDeliveryVersions(entry) ||
    !acceptance?.authenticated ||
    acceptance.actor_type !== 'human' ||
    !delivery.authenticated ||
    delivery.actor_type !== 'human' ||
    delivery.destination !== `asset:${assetId}` ||
    entry.scope?.tier !== scope.tier ||
    entry.scope.tenant_slug !== scope.tenant_slug ||
    entry.scope.organization_id !== scope.organization_id ||
    entry.scope.project_id !== scope.project_id ||
    entry.scope.mission_id !== scope.mission_id ||
    entry.scope.task_id !== scope.task_id ||
    acceptance.artifact_digest !== delivery.artifact_digest ||
    delivery.artifact_digest !== digestDeliverable(entry)
  )
    return undefined;
  return {
    project_id: scope.project_id,
    deliverable_id: entry.deliverable_id,
    delivery_receipt_id: delivery.receipt_id,
    acceptance_receipt_id: acceptance.receipt_id,
    artifact_digest: delivery.artifact_digest,
    artifact_refs: [...new Set(entry.artifact_paths)].sort(),
    ...(entry.artifact_versions ? { artifact_versions: entry.artifact_versions } : {}),
    delivered_at: delivery.delivered_at,
  };
}

function exactDependencyReceipt(
  entry: DeliverableInboxEntry,
  scope: MemoryScopeEnvelope,
  deliverableId?: string,
  matchesPhase?: (phaseId: string) => boolean
): boolean {
  const receipt = entry.acceptance_receipt;
  return !(
    entry.status !== 'accepted' ||
    !entry.deliverable_id ||
    (deliverableId !== undefined && entry.deliverable_id !== deliverableId) ||
    (entry.phase_id !== undefined && !matchesPhase?.(entry.phase_id)) ||
    entry.mission_id !== scope.mission_id ||
    entry.scope?.tier !== scope.tier ||
    entry.scope.tenant_slug !== scope.tenant_slug ||
    entry.scope.organization_id !== scope.organization_id ||
    entry.scope.project_id !== scope.project_id ||
    entry.scope.mission_id !== scope.mission_id ||
    entry.scope.task_id !== scope.task_id ||
    receipt?.actor_type !== 'human' ||
    receipt.authenticated !== true ||
    receipt.artifact_digest !== digestDeliverable(entry)
  );
}

/** Read an unambiguous accepted Deliverable in the exact predecessor lane. */
export function readProjectDependencyHandoff(
  scopeInput: MemoryScopeEnvelope,
  deliverableId: string,
  read?: DependencyReceiptReader,
  matchesPhase?: (phaseId: string) => boolean
) {
  const scope = assertMemoryScope(scopeInput);
  if (!scope.tenant_slug || !scope.organization_id || !scope.project_id)
    return undefined;
  const entries = read
    ? read(scope, 'byDeliverable', deliverableId)
    : readScopedDeliveryEntries(scopedDeliveryReceiptPath(scope));
  const entry = findUniqueDeliveryEntry(entries, (entry) =>
    exactDependencyReceipt(entry, scope, deliverableId, matchesPhase)
  );
  if (!entry) return undefined;
  const evidence = entry.criterion_evidence?.flatMap((criterion) => criterion.evidence_refs);
  if (!entry.artifact_paths.length || !evidence?.length) return undefined;
  return {
    acceptance_ref: `receipt:${entry.acceptance_receipt!.receipt_id}`,
    accepted_artifact_refs: [...new Set(entry.artifact_paths)],
    evidence_refs: [...new Set(evidence)],
  };
}

/** Resolve a receipt in the predecessor's exact Project, Mission, or task lane. */
export function verifyProjectDependencyAcceptance(
  input: {
    scope: MemoryScopeEnvelope;
    acceptanceRef: string;
    deliverableId?: string;
    matchesPhase?: (phaseId: string) => boolean;
    artifactRefs: readonly string[];
    evidenceRefs: readonly string[];
  },
  read?: DependencyReceiptReader
): boolean {
  const scope = assertMemoryScope(input.scope);
  if (!scope.tenant_slug || !scope.organization_id || !scope.project_id ||
      (!scope.mission_id && !input.deliverableId))
    return false;
  const receiptId = input.acceptanceRef.replace(/^receipt:/u, '');
  const entries = read
    ? read(scope, 'byReceipt', receiptId)
    : readScopedDeliveryEntries(scopedDeliveryReceiptPath(scope));
  const entry = findUniqueDeliveryEntry(
    entries,
    (entry) => entry.acceptance_receipt?.receipt_id === receiptId
  );
  if (!entry) return false;
  if (!exactDependencyReceipt(entry, scope, input.deliverableId, input.matchesPhase)) return false;
  const submitted = new Set(entry.artifact_paths);
  const evidence = new Set(
    entry.criterion_evidence?.flatMap((criterion) => criterion.evidence_refs)
  );
  return (
    submitted.size > 0 &&
    submitted.size === new Set(input.artifactRefs).size &&
    input.artifactRefs.every((ref) => submitted.has(ref)) &&
    input.evidenceRefs.length > 0 &&
    input.evidenceRefs.every((ref) => evidence.has(ref))
  );
}
