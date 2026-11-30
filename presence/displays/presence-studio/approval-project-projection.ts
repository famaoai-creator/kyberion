import type { ApprovalRequestRecord } from '@agent/core/governance/approval-store';
import { listProjectRecords } from '@agent/core/project/project-registry';

export function inferProjectIdForApprovalRecord(
  record: Pick<ApprovalRequestRecord, 'scope' | 'requestedByContext'>,
  readProjects = listProjectRecords
): string | undefined {
  const scope = record.scope;
  const missionId = scope?.mission_id ?? record.requestedByContext?.missionId;
  if (!scope?.tier || (!scope.project_id && !missionId)) return undefined;
  const matches = readProjects().filter((project) =>
    project.tier === scope.tier &&
    project.tenant_slug === scope.tenant_slug &&
    project.organization_id === scope.organization_id &&
    (scope.project_id
      ? project.project_id === scope.project_id
      : Boolean(missionId && project.active_missions?.includes(missionId)))
  );
  return matches.length === 1 ? matches[0]?.project_id : undefined;
}
