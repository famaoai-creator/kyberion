import { readStoredInformationAssetCatalog } from '../information-assets/catalog-persistence.js';
import { assertCurrentInformationAssetScope } from '../information-assets/catalog-scope.js';
import { resolveProjectAssetReferences } from '../information-assets/project-asset-migration.js';
import { loadOrganizationOperationalState } from '../organization/organization-operating-model-persistence.js';
import type { ProjectRecord } from './project-registry.js';

export async function resolveLinkedProjectRoot(
  project: ProjectRecord
): Promise<string | undefined> {
  let repositories = project.repositories ?? [];
  if (project.asset_ids?.length) {
    if (project.tier !== 'confidential' || !project.tenant_slug || !project.organization_id)
      throw new Error('Linked repository Assets require an exact tenant and organization scope.');
    const scope = {
      tenant_slug: project.tenant_slug,
      organization_id: project.organization_id,
      project_id: project.project_id,
    };
    assertCurrentInformationAssetScope(scope);
    const organization = loadOrganizationOperationalState(scope.organization_id, {
      tier: 'confidential',
      tenantSlug: scope.tenant_slug,
    });
    if (
      organization?.status !== 'active' ||
      organization.tenant_slug !== scope.tenant_slug ||
      organization.organization_id !== scope.organization_id ||
      project.status !== 'active'
    )
      throw new Error('Linked repository Assets require an active Project and organization.');
    const catalog = readStoredInformationAssetCatalog(scope, {});
    repositories = resolveProjectAssetReferences(project, catalog.assets ?? []).repositories;
  }
  return (
    repositories.find((repo) => repo.kind === 'project-root' && repo.root_path)?.root_path ??
    repositories.find((repo) => Boolean(repo.root_path))?.root_path
  );
}
