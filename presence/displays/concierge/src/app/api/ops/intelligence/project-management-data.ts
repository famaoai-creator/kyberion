import {
  strictViewerScopeOrganizationIds,
  strictViewerScopeProjectIds,
  type ViewerContext,
} from '../../../../lib/ops/ops-viewer';
import { withExecutionContext } from '@agent/core/authority';
import { readScopedProjectAssetReferences } from '@agent/core/information-assets/catalog';
import { getProjectManagementView } from '@agent/core/project/project-management';
import type { ProjectRecord } from '@agent/core/project/project-registry';
import type { ProjectTrackRecord } from '@agent/core/project/project-track-registry';
import type { MissionSeedRecord } from '@agent/core/mission/mission-seed-registry';

export interface IntelligenceProjectManagement {
  project: ReturnType<typeof getProjectManagementView>['project'];
  lineage: ReturnType<typeof getProjectManagementView>['lineage'];
  dependency_waits?: ReturnType<typeof getProjectManagementView>['dependency_waits'];
}

export function filterIntelligenceProjects(
  projects: readonly ProjectRecord[],
  viewer: ViewerContext
): ProjectRecord[] {
  const organizations = strictViewerScopeOrganizationIds(viewer);
  const projectIds = strictViewerScopeProjectIds(viewer);
  return projects.filter(
    (project) =>
      Boolean(project.tenant_slug) &&
      (viewer.tenantSlugs === 'all' || viewer.tenantSlugs.includes(project.tenant_slug!)) &&
      (organizations === 'all' ||
        Boolean(project.organization_id && organizations.includes(project.organization_id))) &&
      (projectIds === 'all' || projectIds.includes(project.project_id))
  );
}

export function filterIntelligenceProjectChildren(
  projects: readonly ProjectRecord[],
  tracks: readonly ProjectTrackRecord[],
  seeds: readonly MissionSeedRecord[]
) {
  const byProject = new Map(projects.map((project) => [project.project_id, project]));
  const projectTracks = tracks.filter((track) => {
    const project = byProject.get(track.project_id);
    return Boolean(project && intelligencePhaseMatchesProject(track, project));
  });
  const phaseProjects = new Map(projectTracks.map((track) => [track.track_id, track.project_id]));
  return {
    projectTracks,
    missionSeeds: seeds.filter(
      (seed) =>
        byProject.has(seed.project_id) &&
        (!seed.track_id || phaseProjects.get(seed.track_id) === seed.project_id)
    ),
  };
}

export function readIntelligenceProjectAssets(
  project: ProjectRecord,
  readReferences = readScopedProjectAssetReferences
): ProjectRecord {
  if (project.tier !== 'confidential' || project.status !== 'active' ||
    !project.tenant_slug || !project.organization_id || !project.asset_ids?.length)
    return project;
  const scope = {
    tenant_slug: project.tenant_slug,
    organization_id: project.organization_id,
    project_id: project.project_id,
  };
  const { repositories, service_bindings } = withExecutionContext(
    'sovereign_concierge',
    () => readReferences(scope),
    undefined,
    scope.tenant_slug,
    scope.organization_id,
    { projectId: scope.project_id, missionId: null }
  );
  return { ...project, repositories, service_bindings };
}

export function intelligencePhaseMatchesProject(track: ProjectTrackRecord, project: ProjectRecord) {
  return (
    track.project_id === project.project_id &&
    track.tier === project.tier &&
    track.tenant_slug === project.tenant_slug
  );
}

/**
 * Project management views for projects the route already narrowed to the
 * viewer's tenants and tiers (server-side `ViewerContext`).
 *
 * The server runs with `KYBERION_BASE_ROLE=worker`, and `getProjectManagementView`
 * fences worker processes to their own `KYBERION_PROJECT_ID`
 * (`assertWorkerProjectScope`), so reading it under the ambient persona always
 * failed with [PROJECT_SCOPE_MISSING] and the project lineage stayed empty.
 * The read runs as `sovereign_concierge`, as the server's other read-only
 * mission/state reads do (lib/hygiene-server.ts), bound to the project's own
 * tenant, so the view never reaches beyond the already-authorized project.
 */
export function readProjectManagementForViewer(
  projects: readonly ProjectRecord[],
  readView: typeof getProjectManagementView = getProjectManagementView,
  viewer?: ViewerContext
): IntelligenceProjectManagement[] {
  if (!viewer) return [];
  return filterIntelligenceProjects(projects, viewer).flatMap((project) => {
    const view = withExecutionContext(
      'sovereign_concierge',
      () => readView(project.project_id),
      undefined,
      project.tenant_slug ?? ''
    );
    if (
      view.project.project_id !== project.project_id ||
      view.project.tenant_slug !== project.tenant_slug ||
      view.project.organization_id !== project.organization_id ||
      view.project.tier !== project.tier
    )
      return [];
    return [
      {
        project: view.project,
        lineage: view.lineage,
        ...(view.dependency_waits?.length ? { dependency_waits: view.dependency_waits } : {}),
      },
    ];
  });
}
