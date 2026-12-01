import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync } from '../secure-io.js';
import { readJson } from '../foundation/json.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { fail } from '../surface/surface-management-contract.js';
import {
  assertInformationAssetScope,
  assertInformationAssetRegularPath,
  type InformationAssetOptions,
} from './catalog-scope.js';
import type {
  InformationAssetScope,
  InformationAssetCatalog,
  ManagedInformationAsset,
} from './types.js';

const schema = () =>
  path.join(
    pathResolver.rootDir(),
    'knowledge/product/schemas/information-asset-catalog.schema.json'
  );
export function informationAssetCatalogPath(
  scope: InformationAssetScope,
  options: InformationAssetOptions = {}
): string {
  assertInformationAssetScope(scope);
  return path.join(
    pathResolver.organizationStateDir(
      scope.organization_id,
      'confidential',
      scope.tenant_slug,
      options.rootDir
    ),
    'information-assets.json'
  );
}
export function validateInformationAssetCatalog(value: unknown): InformationAssetCatalog {
  return defineCatalog<InformationAssetCatalog>({
    id: 'information-assets',
    path: 'unused',
    schema: schema(),
  }).validate(value);
}
export function assertAssetHierarchy(assets: readonly ManagedInformationAsset[]): void {
  const byId = new Map(assets.map((asset) => [asset.asset_id, asset]));
  if (byId.size !== assets.length) fail('invalid_catalog', 409, 'Duplicate information asset.');
  const checked = new Set<string>();
  for (const asset of assets) {
    const visiting = new Set<string>();
    let current: ManagedInformationAsset | undefined = asset;
    while (current && !checked.has(current.asset_id)) {
      if (visiting.has(current.asset_id)) fail('invalid_catalog', 409, 'Information asset cycle.');
      visiting.add(current.asset_id);
      const parentId = current.parent_asset_id;
      current = parentId ? byId.get(parentId) : undefined;
      if (parentId && !current)
        fail('invalid_catalog', 409, 'Information asset parent is missing.');
    }
    for (const id of visiting) checked.add(id);
  }
}

export function readStoredInformationAssetCatalog(
  scope: InformationAssetScope,
  options: InformationAssetOptions
): InformationAssetCatalog {
  const file = informationAssetCatalogPath(scope, options);
  assertInformationAssetRegularPath(file);
  if (!safeExistsSync(file))
    return {
      version: 0,
      scope: { tenant_slug: scope.tenant_slug, organization_id: scope.organization_id },
      locations: [],
    };
  const catalog = validateInformationAssetCatalog(readJson<unknown>(file));
  if (
    catalog.scope.tenant_slug !== scope.tenant_slug ||
    catalog.scope.organization_id !== scope.organization_id ||
    catalog.scope.project_id
  )
    fail('invalid_catalog', 409, 'Information asset catalog scope mismatch.');
  const ids = new Set<string>();
  for (const loc of catalog.locations) {
    if (
      ids.has(loc.location_id) ||
      loc.scope.tenant_slug !== scope.tenant_slug ||
      loc.scope.organization_id !== scope.organization_id
    )
      fail(
        'invalid_catalog',
        409,
        'Information asset catalog contains duplicate or foreign locations.'
      );
    ids.add(loc.location_id);
  }
  assertAssetHierarchy(catalog.assets ?? []);
  return catalog;
}
