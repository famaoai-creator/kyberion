import { isWithinProjectSchedule } from './project-plan.js';
import {
  assertFactoryProjectGrantCurrent,
  createFactoryDeliveryEnvelope,
  type FactoryDeliveryEnvelope,
  type FactoryMergeMode,
} from '../governance/factory-delivery-envelope.js';
import { validateTaskSourcePaths } from '../foundation/task-tool-grant-validation.js';
import type { MissionState } from '../mission/mission-types.js';
import { loadProjectRecord, type ProjectRecord } from './project-registry.js';
import { loadProjectTrackRecord, type ProjectTrackRecord } from './project-track-registry.js';

function limitMergeMode(mode: FactoryMergeMode, phase?: ProjectTrackRecord): FactoryMergeMode {
  if (phase?.track_type === 'incident' || phase?.track_type === 'compliance') return 'human_only';
  if (phase?.track_type === 'release' && mode === 'auto_low_risk') return 'veto_window';
  return mode;
}

/** Compile the approved Brief's Deliverable selection into one mission envelope. */
export function issueProjectDeliveryEnvelope(input: {
  project: ProjectRecord;
  mission: MissionState;
  phase?: ProjectTrackRecord;
  deliverableIds: readonly string[];
  grantId: string;
  principalId: string;
  developmentBranch: string;
  mergeMode: FactoryMergeMode;
}): FactoryDeliveryEnvelope {
  const { project, mission, phase } = input;
  const plan = project.plan;
  const tenant = project.tenant_slug;
  const organization = project.organization_id;
  if (
    !plan ||
    !tenant ||
    !organization ||
    project.status !== 'active' ||
    project.tier !== 'confidential' ||
    mission.tier !== project.tier ||
    mission.tenant_slug !== tenant ||
    mission.organization_id !== organization ||
    mission.relationships?.project?.project_id !== project.project_id ||
    !plan.resources.nhi_ids.includes(input.principalId)
  )
    throw new Error(
      'Factory delivery requires the exact bounded Project and a planned execution principal.'
    );

  const linkedPhase = mission.relationships?.track?.track_id;
  if (
    linkedPhase !== phase?.track_id ||
    (phase &&
      (phase.project_id !== project.project_id ||
        phase.tier !== project.tier ||
        phase.tenant_slug !== tenant ||
        phase.status !== 'active'))
  )
    throw new Error('Factory delivery requires the mission’s active Phase in the same Project.');

  if (!input.deliverableIds.length)
    throw new Error('Factory delivery requires at least one approved Deliverable.');
  const defined = new Map(project.deliverables?.map((entry) => [entry.deliverable_id, entry]));
  const selectedPaths = [
    ...new Set(
      input.deliverableIds.flatMap((id) => {
        const entry = defined.get(id);
        if (!entry?.source_edit_paths?.length)
          throw new Error(`Deliverable has no declared source paths: ${id}`);
        return entry.source_edit_paths;
      })
    ),
  ];
  const allowedPaths = validateTaskSourcePaths(selectedPaths);
  const envelope = createFactoryDeliveryEnvelope({
    mission_id: mission.mission_id,
    tenant_slug: tenant,
    authority_kind: 'project_grant',
    project_grant: {
      grant_id: input.grantId,
      organization_id: organization,
      project_id: project.project_id,
      principal_id: input.principalId,
      phase_id: linkedPhase,
    },
    development_branch: input.developmentBranch,
    scope_in: allowedPaths,
    allowed_paths: allowedPaths,
    merge_mode: limitMergeMode(input.mergeMode, phase),
  });
  assertFactoryProjectGrantCurrent(envelope);
  return envelope;
}

/** Grant terms and the current Project resource plan both constrain a live turn. */
export function assertProjectDeliveryResourcesCurrent(
  envelope: FactoryDeliveryEnvelope,
  now: Date = new Date()
): void {
  const use = envelope.project_grant;
  if (!use) return;
  const project = loadProjectRecord(use.project_id);
  if (
    !project?.plan ||
    project.status !== 'active' ||
    project.tier !== 'confidential' ||
    project.project_id !== use.project_id ||
    project.tenant_slug !== envelope.tenant_slug ||
    project.organization_id !== use.organization_id ||
    !project.plan.resources.nhi_ids.includes(use.principal_id) ||
    !isWithinProjectSchedule(project.plan, now)
  )
    throw new Error('Factory delivery is outside the current Project schedule or resource plan.');
  if (!use.phase_id) return;
  const phase = loadProjectTrackRecord(use.phase_id);
  if (
    !phase ||
    phase.track_id !== use.phase_id ||
    phase.status !== 'active' ||
    phase.project_id !== project.project_id ||
    phase.tier !== project.tier ||
    phase.tenant_slug !== project.tenant_slug ||
    limitMergeMode(envelope.merge_mode, phase) !== envelope.merge_mode
  )
    throw new Error('Factory delivery is outside the current Phase or its merge policy.');
}
