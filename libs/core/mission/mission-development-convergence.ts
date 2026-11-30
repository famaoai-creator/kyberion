import { createHash } from 'node:crypto';
import { withLockSync } from '../foundation/lock-utils.js';
import { MissionEvidenceDoc } from './mission-evidence-doc.js';
import { loadStateAtPath, loadState } from './mission-state.js';
import { pathResolver } from '../path-resolver.js';
import { assertSafeRepositoryPath, safeExistsSync } from '../secure-io.js';
import { readJson, writeJson } from '../foundation/json.js';
import { projectOperationalStateDir } from '../project/project-operational-state-registry.js';
import * as path from 'node:path';
import type { MissionState } from './mission-types.js';
import type { WorkItem } from '../workforce/work-coordination-types.js';

interface ConvergenceReceipt {
  version: 1;
  mission_id: string;
  task_id: string;
  work_item_id: string;
  tier: MissionState['tier'];
  tenant_slug: string;
  organization_id: string;
  project_id: string;
  repository_url: string;
  pr_number: number;
  merge_commit: string;
  ci_policy_digest: string;
  invalidated?:
    | { reason: 'post_merge_ci_failed'; at: string }
    | { reason: 'published_revert'; at: string; revert_commit: string; publication_head: string };
}

const commitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const digest = /^[0-9a-f]{64}$/u;
const receiptFile = 'project-delivery-convergence.json';

function convergenceDoc(missionId: string) {
  return new MissionEvidenceDoc<ConvergenceReceipt>({
    mission_id: missionId,
    filename: receiptFile,
  });
}

function readDependencyConvergence(
  context: NonNullable<WorkItem['context']>,
  tier: MissionState['tier']
): ConvergenceReceipt | null {
  if (
    !context.mission_id ||
    !context.tenant_slug ||
    !context.organization_id ||
    !context.project_id
  )
    return null;
  const doc = convergenceDoc(context.mission_id);
  const active = doc.read();
  if (active || doc.exists()) return active;
  const directory = pathResolver.archivedMissionDir(context.mission_id, {
    tier,
    tenant: context.tenant_slug,
  });
  const statePath = assertSafeRepositoryPath(path.join(directory, 'mission-state.json'), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(statePath) || loadState(context.mission_id)) return null;
  const state = loadStateAtPath(statePath);
  if (
    state?.status !== 'archived' ||
    state.mission_id !== context.mission_id ||
    state.tier !== tier ||
    state.tenant_slug !== context.tenant_slug ||
    state.organization_id !== context.organization_id ||
    state.relationships?.project?.project_id !== context.project_id
  )
    return null;
  const evidence = assertSafeRepositoryPath(path.join(directory, 'evidence', receiptFile), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(evidence)) return null;
  const receipt = readJson<ConvergenceReceipt>(evidence);
  if (
    receipt.mission_id !== state.mission_id ||
    receipt.project_id !== context.project_id ||
    receipt.tier !== tier ||
    receipt.tenant_slug !== context.tenant_slug ||
    receipt.organization_id !== context.organization_id
  )
    return null;
  if (receipt.invalidated) return receipt;
  const revocation = archivedRevocationPath(receipt);
  return safeExistsSync(revocation)
    ? { ...receipt, invalidated: readArchivedRevocation(revocation) }
    : receipt;
}

type PublishedRevocation = Extract<
  NonNullable<ConvergenceReceipt['invalidated']>,
  { reason: 'published_revert' }
>;

function archivedRevocationPath(receipt: ConvergenceReceipt): string {
  return assertSafeRepositoryPath(
    path.join(
      projectOperationalStateDir(receipt.project_id, receipt.tier, receipt.tenant_slug),
      'convergence-revocations',
      convergenceRef(receipt).slice('convergence:'.length) + '.json'
    ),
    { allowMissingLeaf: true }
  );
}

function readArchivedRevocation(file: string): PublishedRevocation {
  const value = readJson<PublishedRevocation>(file);
  if (
    value?.reason !== 'published_revert' ||
    !commitSha.test(value.revert_commit) ||
    !commitSha.test(value.publication_head) ||
    !Number.isFinite(Date.parse(value.at))
  )
    throw new Error('Archived convergence revocation is unreadable.');
  return value;
}

function convergenceRef(receipt: ConvergenceReceipt): string {
  return `convergence:${createHash('sha256')
    .update(
      JSON.stringify([
        receipt.version,
        receipt.mission_id,
        receipt.task_id,
        receipt.work_item_id,
        receipt.tier,
        receipt.tenant_slug,
        receipt.organization_id,
        receipt.project_id,
        receipt.repository_url,
        receipt.pr_number,
        receipt.merge_commit,
        receipt.ci_policy_digest,
      ])
    )
    .digest('hex')}`;
}

export function recordProjectDevelopmentConvergence(input: {
  mission: MissionState;
  item: WorkItem;
  repositoryUrl: string;
  prNumber: number;
  baseBranch: string;
  mergeCommit: string;
  policyDigest: string;
}): string {
  const { mission, item, repositoryUrl, prNumber, baseBranch, mergeCommit, policyDigest } = input;
  const context = item.context;
  if (
    !context?.task_id ||
    context.mission_id !== mission.mission_id ||
    !mission.tenant_slug ||
    context.tenant_slug !== mission.tenant_slug ||
    !mission.organization_id ||
    context.organization_id !== mission.organization_id ||
    !context.project_id ||
    context.project_id !== mission.relationships?.project?.project_id ||
    baseBranch !== 'main' ||
    !commitSha.test(mergeCommit) ||
    !digest.test(policyDigest) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1
  )
    throw new Error(
      'Project development convergence requires exact mission and immutable main CI evidence.'
    );
  const receipt: ConvergenceReceipt = {
    version: 1,
    mission_id: mission.mission_id,
    task_id: context.task_id,
    work_item_id: item.item_id,
    tier: mission.tier,
    tenant_slug: mission.tenant_slug,
    organization_id: mission.organization_id,
    project_id: context.project_id,
    repository_url: repositoryUrl,
    pr_number: prNumber,
    merge_commit: mergeCommit,
    ci_policy_digest: policyDigest,
  };
  const doc = convergenceDoc(mission.mission_id);
  const ref = convergenceRef(receipt);
  return withLockSync(`project-convergence:${mission.mission_id}`, () => {
    const archived = mission.status === 'archived';
    const prior = archived ? readDependencyConvergence(context, mission.tier) : doc.read();
    if (prior) {
      if (prior.invalidated) throw new Error('Project development convergence was invalidated.');
      if (convergenceRef(prior) !== ref)
        throw new Error('Project development convergence receipt conflicts.');
    } else {
      if (archived) throw new Error('Archived Project development has no readable convergence receipt.');
      if (doc.exists()) throw new Error('Project development convergence receipt is unreadable.');
      doc.write(receipt);
    }
    return ref;
  });
}

/** A reproduced failure invalidates an already-issued proof for the same merge. */
export function invalidateProjectDevelopmentConvergence(
  mission: MissionState,
  item: WorkItem,
  mergeCommit: string
): void {
  invalidateConvergence(mission, item, mergeCommit, {
    reason: 'post_merge_ci_failed',
    at: new Date().toISOString(),
  });
}

export function invalidateConvergence(
  mission: MissionState,
  item: WorkItem,
  mergeCommit: string,
  invalidated: NonNullable<ConvergenceReceipt['invalidated']>
): ConvergenceReceipt['invalidated'] {
  return withLockSync(`project-convergence:${mission.mission_id}`, () => {
    const doc = convergenceDoc(mission.mission_id);
    const archived = mission.status === 'archived' && invalidated.reason === 'published_revert';
    if (archived && doc.exists())
      throw new Error(
        'Cannot reconcile an archived revert while active convergence evidence exists.'
      );
    const receipt =
      archived && item.context ? readDependencyConvergence(item.context, mission.tier) : doc.read();
    if (!receipt) {
      if (doc.exists()) throw new Error('Project development convergence receipt is unreadable.');
      return;
    }
    if (
      receipt.merge_commit !== mergeCommit ||
      !matchesConvergenceScope(receipt, item, mission.tier) ||
      receipt.mission_id !== mission.mission_id ||
      receipt.project_id !== mission.relationships?.project?.project_id ||
      receipt.tenant_slug !== mission.tenant_slug ||
      receipt.organization_id !== mission.organization_id
    )
      throw new Error('Project development convergence invalidation scope conflicts.');
    if (receipt.invalidated) return receipt.invalidated;
    if (archived) {
      writeJson(archivedRevocationPath(receipt), invalidated);
      return invalidated;
    }
    doc.write({
      ...receipt,
      invalidated,
    });
    return invalidated;
  });
}

export function readScopedDevelopmentConvergenceReceipt(mission: MissionState, item: WorkItem) {
  const receipt = item.context ? readDependencyConvergence(item.context, mission.tier) : null;
  return receipt &&
    matchesConvergenceScope(receipt, item, mission.tier) &&
    receipt.mission_id === mission.mission_id &&
    receipt.project_id === mission.relationships?.project?.project_id &&
    receipt.tenant_slug === mission.tenant_slug &&
    receipt.organization_id === mission.organization_id
    ? receipt
    : undefined;
}

function matchesConvergenceScope(
  receipt: ConvergenceReceipt,
  predecessor: WorkItem,
  tier: MissionState['tier']
): boolean {
  const context = predecessor.context;
  return (
    receipt.version === 1 &&
    receipt.mission_id === context?.mission_id &&
    receipt.task_id === context?.task_id &&
    receipt.work_item_id === predecessor.item_id &&
    receipt.tier === tier &&
    receipt.tenant_slug === context?.tenant_slug &&
    receipt.organization_id === context?.organization_id &&
    receipt.project_id === context?.project_id
  );
}

/** Resolve the implementation WorkItem named by a Mission's protected convergence record. */
export function readMissionConvergenceImplementation(
  mission: WorkItem,
  tier: MissionState['tier'],
  lookup: (itemId: string) => WorkItem | null,
  includeInvalidated = false
): WorkItem | undefined {
  const context = mission.context;
  if (
    !context?.mission_id ||
    context.task_id ||
    mission.project_id !== 'orchestrator-sessions' ||
    mission.item_id !== `mission-ownership:${context.mission_id}`
  )
    return undefined;
  const receipt = readDependencyConvergence(context, tier);
  if (!receipt || (receipt.invalidated && !includeInvalidated)) return undefined;
  const item = lookup(receipt.work_item_id);
  if (
    !item ||
    item.parent_item_id !== mission.item_id ||
    item.context?.mission_id !== context.mission_id ||
    item.context.project_id !== context.project_id ||
    item.context.tenant_slug !== context.tenant_slug ||
    item.context.organization_id !== context.organization_id ||
    !matchesConvergenceScope(receipt, item, tier)
  )
    return undefined;
  return item;
}

/** Display a verified revocation only for the matching predecessor and scope. */
export function hasPublishedDevelopmentRevert(
  predecessor: WorkItem,
  tier: MissionState['tier'],
  lookup: (itemId: string) => WorkItem | null
): boolean {
  const item = readMissionConvergenceImplementation(predecessor, tier, lookup, true) ?? predecessor;
  if (!item.context?.mission_id || !item.context.task_id) return false;
  const receipt = readDependencyConvergence(item.context, tier);
  return Boolean(
    receipt &&
    matchesConvergenceScope(receipt, item, tier) &&
    receipt.invalidated?.reason === 'published_revert' &&
    commitSha.test(receipt.invalidated.revert_commit) &&
    commitSha.test(receipt.invalidated.publication_head)
  );
}

export function readProjectDevelopmentConvergence(
  predecessor: WorkItem,
  tier: MissionState['tier']
): { merge_commit: string; convergence_ref: string } | undefined {
  const context = predecessor.context;
  if (!context?.mission_id || !context.task_id) return undefined;
  const receipt = readDependencyConvergence(context, tier);
  if (
    !receipt ||
    receipt.invalidated ||
    !matchesConvergenceScope(receipt, predecessor, tier) ||
    !commitSha.test(receipt.merge_commit) ||
    !digest.test(receipt.ci_policy_digest)
  )
    return undefined;
  return { merge_commit: receipt.merge_commit, convergence_ref: convergenceRef(receipt) };
}

export function verifyProjectDevelopmentConvergence(
  predecessor: WorkItem,
  tier: MissionState['tier'],
  mergeCommit: string,
  reference: string
): boolean {
  const evidence = readProjectDevelopmentConvergence(predecessor, tier);
  return evidence?.merge_commit === mergeCommit && evidence?.convergence_ref === reference;
}
