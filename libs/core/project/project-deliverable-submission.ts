import { createHash } from 'node:crypto';
import { pathResolver } from '../path-resolver.js';
import { addInboxEntry } from '../task/deliverable-inbox.js';
import { resolveProjectDeliverableArtifact } from './project-deliverable-artifact.js';
import { assertProjectLifecycleOwner } from './project-lifecycle-guards.js';
import { assertManagedProjectId } from './project-managed-record.js';
import { loadProjectRecord } from './project-registry.js';
import { loadProjectTrackRecord } from './project-track-registry.js';
import { missionBelongsToPhase } from '../mission/mission-phase-scope.js';

export function submitProjectDeliverable(input: {
  projectId: string;
  deliverableId: string;
  missionId?: string;
  phaseId?: string;
  task?: { taskId: string; artifactPath: string };
  artifactIds: readonly string[];
  evidence: Readonly<Record<string, readonly string[]>>;
}) {
  assertProjectLifecycleOwner();
  const project = loadProjectRecord(assertManagedProjectId(input.projectId));
  const deliverable = project?.deliverables?.find(
    (entry) => entry.deliverable_id === input.deliverableId
  );
  if (!project || !deliverable || project.status !== 'active' || project.tier === 'personal') {
    throw new Error('[DELIVERABLE_SUBMISSION] An active project commitment is required');
  }
  if (input.task && !input.missionId) {
    throw new Error('[DELIVERABLE_SUBMISSION] A task submission requires its mission');
  }
  if (input.phaseId !== undefined) {
    const phase = loadProjectTrackRecord(input.phaseId);
    if (
      !phase ||
      phase.project_id !== project.project_id ||
      phase.tenant_slug !== project.tenant_slug ||
      phase.tier !== project.tier ||
      phase.status !== 'active' ||
      !phase.required_deliverable_ids?.includes(input.deliverableId)
    )
      throw new Error(
        '[DELIVERABLE_SUBMISSION] An active Phase requiring this Deliverable is required'
      );
  }
  const scope = {
    tier: project.tier,
    tenant_slug: project.tenant_slug,
    organization_id: project.organization_id,
    project_id: project.project_id,
    mission_id: input.missionId,
    task_id: input.task?.taskId,
  };
  if (
    input.phaseId !== undefined &&
    input.missionId &&
    !missionBelongsToPhase(scope, input.phaseId)
  )
    throw new Error('[DELIVERABLE_SUBMISSION] Mission must belong to the selected Phase');

  const resolved = new Map<string, ReturnType<typeof resolveProjectDeliverableArtifact>>();
  const artifactRef = (id: string): string => {
    const ref = `artifact:${id}`;
    if (!resolved.has(id)) {
      const artifact = resolveProjectDeliverableArtifact(ref, scope);
      if (input.phaseId !== undefined && artifact.track_id !== input.phaseId)
        throw new Error('[DELIVERABLE_SUBMISSION] Artifact must belong to the selected Phase');
      resolved.set(id, artifact);
    }
    return ref;
  };
  const artifactPaths = [...new Set(input.artifactIds)].sort().map((id) => {
    const ref = artifactRef(id);
    if (input.missionId && resolved.get(id)?.mission_id !== input.missionId) {
      throw new Error('[DELIVERABLE_SUBMISSION] Submitted artifact must belong to the mission');
    }
    return ref;
  });
  if (!artifactPaths.length) {
    throw new Error('[DELIVERABLE_SUBMISSION] Submit at least one artifact');
  }
  if (
    input.task &&
    ![...resolved.values()].some(
      (artifact) =>
        artifact.path && pathResolver.toRepoRelative(artifact.path) === input.task?.artifactPath
    )
  ) {
    throw new Error('[DELIVERABLE_SUBMISSION] Include the registered artifact for the task output');
  }
  const criteria = new Set(
    deliverable.outcome.success_criteria.map((criterion) => criterion.trim())
  );
  const criterionEvidence = Object.keys(input.evidence)
    .sort()
    .map((criterion) => {
      if (!criteria.has(criterion) || !input.evidence[criterion]?.length) {
        throw new Error('[DELIVERABLE_SUBMISSION] Invalid criterion evidence');
      }
      return {
        criterion,
        evidence_refs: [...new Set(input.evidence[criterion])].sort().map(artifactRef),
      };
    });

  const key = createHash('sha256')
    .update(
      JSON.stringify([
        scope,
        input.deliverableId,
        artifactPaths,
        criterionEvidence,
        ...(input.phaseId === undefined ? [] : [input.phaseId]),
      ])
    )
    .digest('hex');
  return addInboxEntry({
    entryId: `INBOX-DEL-${key}`,
    ifAbsent: true,
    scope,
    deliverableId: input.deliverableId,
    phaseId: input.phaseId,
    title: deliverable.outcome.requested_result,
    artifactPaths,
    criterionEvidence,
  });
}
