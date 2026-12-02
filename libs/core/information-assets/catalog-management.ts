import * as path from 'node:path';
import { safeMkdir } from '../secure-io.js';
import { writeJson } from '../foundation/json.js';
import {
  fail,
  type SurfaceManagementAuthorization,
} from '../surface/surface-management-contract.js';
import {
  verifyOrganizationPeople,
  withOrganizationPeopleMutation,
  recordPeopleManagementAudit,
} from '../organization/organization-people-access.js';
import { organizationOperationalStatePath } from '../organization/organization-operating-model-persistence.js';
import { projectRecordPath } from '../project/project-registry.js';
import {
  assertInformationAssetCatalogAuthorization,
  assertInformationAssetParents,
  authorizeInformationAssetManagement,
  withInformationAssetResources,
  assertInformationAssetRegularPath,
  type InformationAssetOptions,
} from './access.js';
import {
  informationAssetCatalogPath,
  readStoredInformationAssetCatalog as read,
  validateInformationAssetCatalog as validate,
  assertAssetHierarchy,
} from './catalog-persistence.js';
import type {
  InformationAssetCatalog,
  InformationAssetScope,
  ManagedAssetDelivery,
} from './types.js';

export function parentResources(
  scope: InformationAssetScope,
  options: InformationAssetOptions
): string[] {
  return [
    organizationOperationalStatePath(
      scope.organization_id,
      'confidential',
      scope.tenant_slug,
      options.rootDir
    ),
    ...(scope.project_id ? [projectRecordPath(scope.project_id, options.rootDir)] : []),
  ];
}
export function visible(
  catalog: InformationAssetCatalog,
  scope: InformationAssetScope,
  auth?: SurfaceManagementAuthorization,
  assetIds?: readonly string[]
): InformationAssetCatalog {
  const { assets, inventory, ...locations } = catalog;
  const inScope = (entryScope: InformationAssetScope) =>
    scope.project_id
      ? entryScope.project_id === scope.project_id
      : !auth ||
        !entryScope.project_id ||
        auth.allowedProjectIds === 'all' ||
        auth.allowedProjectIds.includes(entryScope.project_id);
  const visibleInventory = inventory?.filter((entry) => inScope(entry.scope));
  const visibleAssets = (
    scope.project_id
      ? assets?.filter((asset) => assetIds?.includes(asset.asset_id))
      : !auth || auth.allowedProjectIds === 'all'
        ? assets
        : undefined
  )?.map((asset) => {
    if (!asset.deliveries) return asset;
    const deliveries = scope.project_id
      ? asset.deliveries.filter((delivery) => delivery.project_id === scope.project_id)
      : asset.deliveries;
    const current = deliveries.reduce<ManagedAssetDelivery | undefined>(
      (previous, delivery) =>
        delivery.artifact_versions?.length &&
        (!previous || Date.parse(delivery.delivered_at) > Date.parse(previous.delivered_at))
          ? delivery
          : previous,
      undefined
    );
    return { ...asset, deliveries, ...(current ? { current_delivery: current } : {}) };
  });
  return {
    ...locations,
    ...(visibleAssets?.length ? { assets: visibleAssets } : {}),
    ...(visibleInventory?.length ? { inventory: visibleInventory } : {}),
    scope: { ...scope },
    locations: catalog.locations.filter((loc) => inScope(loc.scope)),
  };
}
export async function mutate(
  auth: SurfaceManagementAuthorization,
  scope: InformationAssetScope,
  expectedVersion: number,
  options: InformationAssetOptions,
  change: (catalog: InformationAssetCatalog, auth: SurfaceManagementAuthorization) => void | false,
  additionalReads: string[] = [],
  dryRun = false,
  additionalWrites: string[] = []
) {
  const resolved = await authorizeInformationAssetManagement(auth, scope, true);
  return withOrganizationPeopleMutation(async () => {
    await verifyOrganizationPeople(resolved);
    assertInformationAssetCatalogAuthorization(true);
    withInformationAssetResources(resolved, scope, parentResources(scope, options), false, () =>
      assertInformationAssetParents(scope, options)
    );
    const file = informationAssetCatalogPath(scope, options);
    const result = withInformationAssetResources(
      resolved,
      scope,
      [file, ...additionalWrites],
      !dryRun,
      () => {
        const catalog = read(scope, options);
        if (catalog.version !== expectedVersion)
          fail('version_conflict', 409, 'Information asset catalog changed. Refresh and retry.');
        if (change(catalog, resolved) === false) return visible(catalog, scope, resolved);
        catalog.version++;
        validate(catalog);
        assertAssetHierarchy(catalog.assets ?? []);
        if (dryRun) return visible(catalog, scope, resolved);
        assertInformationAssetRegularPath(file);
        safeMkdir(path.dirname(file), { recursive: true });
        writeJson(file, catalog);
        return visible(catalog, scope, resolved);
      },
      additionalReads
    );
    if (dryRun) return result;
    await recordPeopleManagementAudit(resolved, 'information-assets', 'update', {
      organization_id: scope.organization_id,
      version: result.version,
    });
    return result;
  });
}
