import { isDeepStrictEqual } from 'node:util';
import { assetsFromProjectReferences } from '../information-assets/project-asset-migration.js';
import type { ManagedInformationAsset } from '../information-assets/types.js';
import { withEntityLifecycleLock } from '../organization/entity-lifecycle-lock.js';
import { assertProjectLifecycleOwner } from './project-lifecycle-guards.js';
import { loadProjectRecord, mergeScopedProjectAssetIds, saveProjectRecord } from './project-registry.js';

/** Called with an authorized, locked organization catalog snapshot. */
export function cutoverProjectAssetReferences(
  projectId: string,
  scope: { tenantSlug: string; organizationId: string },
  assets: readonly ManagedInformationAsset[],
  options: { rootDir?: string }
): string[] {
  return withEntityLifecycleLock(() => {
    assertProjectLifecycleOwner();
    const project = loadProjectRecord(projectId, options);
    if (!project) throw new Error('Project not found in the organization asset scope.');
    const legacy = assetsFromProjectReferences(project);
    const catalog = new Map(assets.map((asset) => [asset.asset_id, asset]));
    const ids = mergeScopedProjectAssetIds(project, scope, legacy.map((asset) => asset.asset_id))
      ?? project.asset_ids ?? [];
    if (ids.some((id) => !catalog.has(id)) || legacy.some((asset) => {
      const existing = catalog.get(asset.asset_id);
      return existing?.kind !== asset.kind ||
        !isDeepStrictEqual(existing.resource_refs, asset.resource_refs);
    })) throw new Error('Project Asset cutover requires matching catalog entries. Run migration first.');
    if (project.repositories || project.service_bindings || project.vault_refs) {
      const { repositories, service_bindings, vault_refs, ...rest } = project;
      saveProjectRecord({ ...rest, asset_ids: ids }, options);
    }
    return ids;
  });
}
