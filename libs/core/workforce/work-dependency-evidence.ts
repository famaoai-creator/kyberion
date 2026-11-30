import { workItemProjectId } from './work-item-hierarchy.js';
import { coordinationRootOverride } from './work-coordination-ledger.js';
import { missionBelongsToPhase } from '../mission/mission-phase-scope.js';
import { loadProjectRecord } from '../project/project-registry.js';
import {
  createDependencyReceiptReader,
  readProjectDependencyHandoff,
  verifyProjectDependencyAcceptance,
  type DependencyReceiptReader,
} from '../task/deliverable-dependency-receipt.js';
import {
  readMissionConvergenceImplementation,
  readProjectDevelopmentConvergence,
  verifyProjectDevelopmentConvergence,
} from '../mission/mission-development-convergence.js';
import type { WorkDependency, WorkItem } from './work-coordination-types.js';
import { assertWorkDependenciesReady, workDependencyWaitReason } from './work-graph.js';

function matchesMissionPhase(
  scope: NonNullable<WorkItem['context']>,
  tier: NonNullable<ReturnType<typeof loadProjectRecord>>['tier']
) {
  return (phaseId: string) => missionBelongsToPhase({ ...scope, tier }, phaseId);
}

export function verifyWorkDependencyEvidence(
  project: ReturnType<typeof loadProjectRecord>,
  current: WorkItem,
  edge: WorkDependency,
  predecessor: WorkItem,
  lookup?: (itemId: string) => WorkItem | null,
  readReceipts?: DependencyReceiptReader
): boolean {
  const handoff = edge.handoff;
  const context = predecessor.context;
  if (
    !project ||
    !context ||
    !handoff ||
    project.project_id !== current.context?.project_id ||
    project.tenant_slug !== current.context.tenant_slug ||
    project.organization_id !== current.context.organization_id ||
    project.project_id !== context.project_id ||
    project.tenant_slug !== context.tenant_slug ||
    project.organization_id !== context.organization_id
  )
    return false;
  const convergenceItem =
    edge.condition === 'accepted_and_converged' && lookup
      ? (readMissionConvergenceImplementation(predecessor, project.tier, lookup) ?? predecessor)
      : predecessor;
  const verifiesAcceptance = (scope: typeof context) =>
    verifyProjectDependencyAcceptance(
      {
        scope: { ...scope, tier: project.tier },
        acceptanceRef: handoff.acceptance_ref,
        deliverableId: edge.deliverable_id,
        matchesPhase: matchesMissionPhase(scope, project.tier),
        artifactRefs: handoff.accepted_artifact_refs,
        evidenceRefs: handoff.evidence_refs,
      },
      readReceipts
    );
  return (
    (verifiesAcceptance(context) ||
      (convergenceItem !== predecessor &&
        convergenceItem.context !== undefined &&
        verifiesAcceptance(convergenceItem.context))) &&
    (edge.condition !== 'accepted_and_converged' ||
      (workDependencyWaitReason(edge, convergenceItem) === undefined &&
        verifyProjectDevelopmentConvergence(
          convergenceItem,
          project.tier,
          handoff.merge_commit ?? '',
          handoff.convergence_ref ?? ''
        )))
  );
}

export function resolveWorkDependencyHandoff(
  project: ReturnType<typeof loadProjectRecord>,
  current: WorkItem,
  edge: WorkDependency,
  predecessor: WorkItem,
  lookup?: (itemId: string) => WorkItem | null,
  readReceipts?: DependencyReceiptReader
): WorkDependency {
  const context = predecessor.context;
  if (
    edge.handoff ||
    !edge.deliverable_id ||
    workDependencyWaitReason(edge, predecessor) !== 'acceptance_missing' ||
    !project ||
    !context ||
    project.project_id !== current.context?.project_id ||
    project.tenant_slug !== current.context.tenant_slug ||
    project.organization_id !== current.context.organization_id ||
    project.project_id !== context.project_id ||
    project.tenant_slug !== context.tenant_slug ||
    project.organization_id !== context.organization_id
  )
    return edge;
  const implementation =
    edge.condition === 'accepted_and_converged' && lookup
      ? readMissionConvergenceImplementation(predecessor, project.tier, lookup, true)
      : undefined;
  const handoff =
    readProjectDependencyHandoff(
      { ...context, tier: project.tier },
      edge.deliverable_id,
      readReceipts,
      matchesMissionPhase(context, project.tier)
    ) ??
    (implementation?.context
      ? readProjectDependencyHandoff(
          { ...implementation.context, tier: project.tier },
          edge.deliverable_id,
          readReceipts,
          matchesMissionPhase(implementation.context, project.tier)
        )
      : undefined);
  if (!handoff) return edge;
  const convergence =
    edge.condition === 'accepted_and_converged'
      ? readProjectDevelopmentConvergence(implementation ?? predecessor, project.tier)
      : undefined;
  return { ...edge, handoff: { ...handoff, ...convergence } };
}

/** Resolve evidence from the canonical predecessor lane before acquiring execution ownership. */
export function assertVerifiedWorkDependenciesReady(
  current: WorkItem,
  lookup: (itemId: string) => WorkItem | null
): void {
  if (!current.depends_on?.length) return;
  let project: ReturnType<typeof loadProjectRecord> = null;
  try {
    project = loadProjectRecord(workItemProjectId(current), {
      rootDir: coordinationRootOverride ?? undefined,
    });
  } catch {
    // An unavailable Project cannot authorize a receipt from any lane.
  }
  const receipts = createDependencyReceiptReader();
  assertWorkDependenciesReady(
    current,
    lookup,
    (edge, predecessor) =>
      verifyWorkDependencyEvidence(project, current, edge, predecessor, lookup, receipts),
    (edge, predecessor) =>
      resolveWorkDependencyHandoff(project, current, edge, predecessor, lookup, receipts)
  );
}
