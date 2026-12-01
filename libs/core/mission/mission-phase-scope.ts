import { loadMissionStateIncludingArchive } from './mission-state.js';
import type { MemoryScopeEnvelope } from '../knowledge/memory-scope.js';

export function missionBelongsToPhase(
  scope: Pick<
    MemoryScopeEnvelope,
    'mission_id' | 'project_id' | 'tier' | 'tenant_slug' | 'organization_id'
  >,
  phaseId: string
): boolean {
  if (!scope.mission_id || !scope.project_id) return false;
  const mission = loadMissionStateIncludingArchive(scope.mission_id, {
    tenantSlug: scope.tenant_slug,
  });
  return (
    mission?.mission_id === scope.mission_id &&
    mission.tier === scope.tier &&
    mission.tenant_slug === scope.tenant_slug &&
    mission.organization_id === scope.organization_id &&
    mission.relationships?.project?.project_id === scope.project_id &&
    mission.relationships.track?.track_id === phaseId
  );
}
