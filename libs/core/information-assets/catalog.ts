import { organizationOperationalStatePath } from '../organization/organization-operating-model-persistence.js';
import { createHash } from 'node:crypto';
import { cutoverProjectAssetReferences } from '../project/project-asset-cutover.js';
import { withEntityLifecycleLockAsync } from '../organization/entity-lifecycle-lock.js';
import { mutate, parentResources, visible } from './catalog-management.js';
import {
  informationAssetCatalogPath,
  readStoredInformationAssetCatalog as read,
  validateInformationAssetCatalog as validate,
} from './catalog-persistence.js';
export { informationAssetCatalogPath } from './catalog-persistence.js';
import {
  readProjectAssetDelivery,
  scopedDeliveryReceiptPath,
} from '../task/deliverable-dependency-receipt.js';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeMkdir, safeReadFileSnapshot, safeWriteFile } from '../secure-io.js';
import { serviceBindingRecordPath } from '../service/service-binding-reader.js';
import { PARTITIONED_RUNTIME_STATE_ROOTS } from '../storage-layout.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import {
  fail,
  type SurfaceManagementAuthorization,
} from '../surface/surface-management-contract.js';
import { assetProvenanceRef, findAssetBySource } from './ingest-asset-ledger.js';
import {
  assertInformationAssetCatalogAuthorization,
  assertCurrentInformationAssetScope,
  assertInformationAssetParents,
  authorizeInformationAssetManagement,
  withInformationAssetResources,
  assertInformationAssetRegularPath,
  assertInformationAssetBinding,
  type InformationAssetOptions,
} from './access.js';
import type {
  InformationAssetCatalog,
  InformationAssetLocation,
  InformationAssetScope,
  InformationAssetDefinition,
  InformationAssetCoverage,
  ManagedInformationAsset,
} from './types.js';
import { loadProjectRecord, projectRecordPath } from '../project/project-registry.js';

import {
  assetsFromProjectReferences,
  resolveProjectAssetReferences,
} from './project-asset-migration.js';

export function readInformationAssetCatalog(
  scope: InformationAssetScope,
  options: InformationAssetOptions = {}
): InformationAssetCatalog {
  assertInformationAssetCatalogAuthorization();
  assertCurrentInformationAssetScope(scope);
  const project = assertInformationAssetParents(scope, options);
  return visible(read(scope, options), scope, undefined, project?.asset_ids);
}

/** Project references for callers already bound to the exact execution scope. */
export function readScopedProjectAssetReferences(scope: InformationAssetScope) {
  if (!scope.project_id) fail('invalid_scope', 400, 'Project resource reads require a Project.');
  assertInformationAssetCatalogAuthorization();
  assertCurrentInformationAssetScope(scope);
  const project = assertInformationAssetParents(scope);
  if (!project) fail('invalid_scope', 404, 'Project is unavailable.');
  return resolveProjectAssetReferences(project, read(scope, {}).assets ?? []);
}
export async function listManagedProjectAssetReferences(
  auth: SurfaceManagementAuthorization,
  scope: InformationAssetScope,
  options: InformationAssetOptions = {}
) {
  if (!scope.project_id) fail('invalid_scope', 400, 'Project resource reads require a Project.');
  const resolved = await authorizeInformationAssetManagement(auth, scope);
  return withInformationAssetResources(
    resolved,
    scope,
    [informationAssetCatalogPath(scope, options), ...parentResources(scope, options)],
    false,
    () => {
      const project = assertInformationAssetParents(scope, options);
      if (!project) fail('invalid_scope', 404, 'Project is unavailable.');
      const assets = read(scope, options).assets ?? [];
      return resolveProjectAssetReferences(project, assets);
    }
  );
}

export async function listManagedInformationAssetLocations(
  auth: SurfaceManagementAuthorization,
  scope: InformationAssetScope,
  options: InformationAssetOptions = {}
) {
  const resolved = await authorizeInformationAssetManagement(auth, scope);
  return withInformationAssetResources(
    resolved,
    scope,
    [informationAssetCatalogPath(scope, options), ...parentResources(scope, options)],
    false,
    () => {
      const project = assertInformationAssetParents(scope, options);
      return visible(read(scope, options), scope, resolved, project?.asset_ids);
    }
  );
}
export async function saveManagedInformationAsset(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    asset: ManagedInformationAsset;
    expectedVersion: number;
    dryRun?: boolean;
  },
  options: InformationAssetOptions = {}
) {
  if (input.scope.project_id) fail('invalid_scope', 400, 'Assets require organization scope.');
  if (input.asset.current_delivery !== undefined)
    fail('invalid_asset', 400, 'Current Asset delivery is a read-only projection.');
  validate({ version: 0, scope: input.scope, locations: [], assets: [input.asset] });
  return mutate(
    auth,
    input.scope,
    input.expectedVersion,
    options,
    (catalog, resolved) => {
      if (resolved.allowedProjectIds !== 'all') {
        fail('forbidden', 403, 'Asset management requires organization-wide access.');
      }
      const { deliveries, ...asset } = input.asset;
      if (deliveries !== undefined)
        fail('invalid_asset', 400, 'Asset delivery history is written through a verified receipt.');
      const prior = catalog.assets?.find((entry) => entry.asset_id === asset.asset_id);
      catalog.assets = (catalog.assets ?? [])
        .filter((item) => item.asset_id !== asset.asset_id)
        .concat({ ...asset, ...(prior?.deliveries ? { deliveries: prior.deliveries } : {}) });
    },
    [],
    input.dryRun
  );
}

const DATASET_VERSION_MAX_BYTES = 64 * 1024 * 1024;

function datasetVersionPath(
  scope: InformationAssetScope,
  assetId: string,
  receiptId: string,
  options: InformationAssetOptions,
  artifactRef?: string
): string {
  const key = createHash('sha256')
    .update(JSON.stringify(artifactRef ? [assetId, receiptId, artifactRef] : [assetId, receiptId]))
    .digest('hex');
  return path.join(
    path.dirname(informationAssetCatalogPath(scope, options)),
    'asset-versions',
    key + '.bin'
  );
}

/** Read an adopted Dataset version in its organization or linked Project scope. */
export async function readManagedDatasetVersion(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    assetId: string;
    receiptId?: string;
    artifactRef?: string;
  },
  options: InformationAssetOptions = {}
) {
  const { scope } = input;
  const catalog = await listManagedInformationAssetLocations(auth, scope, options);
  const asset = catalog.assets?.find((entry) => entry.asset_id === input.assetId);
  const delivery = input.receiptId
    ? asset?.deliveries?.find((entry) => entry.delivery_receipt_id === input.receiptId)
    : asset?.current_delivery;
  const artifactRef = input.artifactRef ?? delivery?.dataset_artifact_ref;
  const primary = artifactRef === delivery?.dataset_artifact_ref;
  const adopted =
    primary || delivery?.additional_dataset_artifact_refs?.includes(artifactRef ?? '');
  const version = delivery?.artifact_versions?.find((entry) => entry.artifact_ref === artifactRef);
  if (
    asset?.kind !== 'dataset' ||
    !delivery ||
    !artifactRef ||
    !adopted ||
    !version?.content_sha256
  )
    fail('invalid_asset', 404, 'The adopted Dataset version is unavailable.');
  const file = datasetVersionPath(
    scope,
    asset.asset_id,
    delivery.delivery_receipt_id,
    options,
    primary ? undefined : artifactRef
  );
  const bytes = withInformationAssetResources(auth, scope, [file], false, () => {
    assertInformationAssetRegularPath(file);
    if (!safeExistsSync(file))
      fail('invalid_asset', 404, 'The adopted Dataset content is missing.');
    const content = safeReadFileSnapshot(file, DATASET_VERSION_MAX_BYTES);
    if (createHash('sha256').update(content).digest('hex') !== version.content_sha256)
      fail(
        'conflict',
        409,
        'The stored Dataset content does not match the accepted Artifact version.'
      );
    return content;
  });
  return {
    asset_id: asset.asset_id,
    delivery_receipt_id: delivery.delivery_receipt_id,
    version,
    bytes,
  };
}

export async function recordManagedAssetDelivery(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    projectId: string;
    assetId: string;
    receiptId: string;
    missionId?: string;
    taskId?: string;
    expectedVersion: number;
    dryRun?: boolean;
    datasetContent?: { artifactRef: string; bytes: Buffer };
  },
  options: InformationAssetOptions = {}
) {
  if (input.scope.project_id)
    fail('invalid_scope', 400, 'Asset delivery requires organization scope.');
  const receiptScope = {
    tier: 'confidential' as const,
    ...input.scope,
    project_id: input.projectId,
    mission_id: input.missionId,
    task_id: input.taskId,
  };
  const dataset = input.datasetContent;
  if (dataset && dataset.bytes.byteLength > DATASET_VERSION_MAX_BYTES)
    fail('invalid_asset', 400, 'Dataset version exceeds the maximum Artifact size.');
  const bytes = dataset ? Buffer.from(dataset.bytes) : undefined;
  const primaryFile = dataset
    ? datasetVersionPath(input.scope, input.assetId, input.receiptId, options)
    : undefined;
  const additionalFile = dataset
    ? datasetVersionPath(input.scope, input.assetId, input.receiptId, options, dataset.artifactRef)
    : undefined;
  return mutate(
    auth,
    input.scope,
    input.expectedVersion,
    options,
    (catalog, resolved) => {
      if (resolved.allowedProjectIds !== 'all')
        fail('forbidden', 403, 'Asset delivery requires organization-wide access.');
      const project = loadProjectRecord(input.projectId, options);
      if (
        project?.tier !== 'confidential' ||
        project.project_id !== input.projectId ||
        project.organization_id !== input.scope.organization_id ||
        project.tenant_slug !== input.scope.tenant_slug ||
        !project.asset_ids?.includes(input.assetId)
      )
        fail('invalid_scope', 403, 'The Project does not have access to this Asset.');
      const asset = catalog.assets?.find((entry) => entry.asset_id === input.assetId);
      if (!asset) fail('invalid_asset', 404, 'Asset is unavailable.');
      const delivery = readProjectAssetDelivery(receiptScope, input.receiptId, input.assetId);
      if (
        !delivery ||
        !project.deliverables?.some((entry) => entry.deliverable_id === delivery.deliverable_id)
      )
        fail(
          'invalid_receipt',
          409,
          'The delivery receipt does not match a Project commitment and Asset.'
        );
      const prior = asset.deliveries?.find(
        (entry) => entry.delivery_receipt_id === delivery.delivery_receipt_id
      );
      if (prior) {
        const {
          dataset_artifact_ref: _primary,
          additional_dataset_artifact_refs: _additional,
          repository_proofs: _proofs,
          ...priorReceipt
        } = prior;
        if (!isDeepStrictEqual(priorReceipt, delivery))
          fail('conflict', 409, 'Asset delivery receipt conflicts.');
      }
      const isAdditional = Boolean(
        prior?.dataset_artifact_ref && prior.dataset_artifact_ref !== dataset?.artifactRef
      );
      const versionFile = isAdditional ? additionalFile : primaryFile;
      if (dataset && bytes && versionFile) {
        const contentDigest = createHash('sha256').update(bytes).digest('hex');
        if (
          asset.kind !== 'dataset' ||
          !delivery.artifact_refs.includes(dataset.artifactRef) ||
          !delivery.artifact_versions?.some(
            (version) =>
              version.artifact_ref === dataset.artifactRef &&
              version.content_sha256 === contentDigest
          )
        )
          fail('invalid_receipt', 409, 'Dataset bytes do not match the accepted Artifact version.');
        assertInformationAssetRegularPath(versionFile);
        if (safeExistsSync(versionFile)) {
          const current = safeReadFileSnapshot(versionFile, DATASET_VERSION_MAX_BYTES);
          if (!current.equals(bytes))
            fail(
              'conflict',
              409,
              'An immutable Dataset version already exists with different bytes.'
            );
        } else if (!input.dryRun) {
          safeMkdir(path.dirname(versionFile), { recursive: true });
          safeWriteFile(versionFile, bytes);
        }
      }
      if (
        prior &&
        (!dataset ||
          prior.dataset_artifact_ref === dataset.artifactRef ||
          prior.additional_dataset_artifact_refs?.includes(dataset.artifactRef))
      )
        return false;
      const adopted = !dataset
        ? delivery
        : isAdditional && prior
          ? {
              ...prior,
              additional_dataset_artifact_refs: [
                ...(prior.additional_dataset_artifact_refs ?? []),
                dataset.artifactRef,
              ],
            }
          : { ...delivery, dataset_artifact_ref: dataset.artifactRef };
      asset.deliveries = prior
        ? asset.deliveries!.map((entry) => (entry === prior ? adopted : entry))
        : [...(asset.deliveries ?? []), adopted];
    },
    [projectRecordPath(input.projectId, options.rootDir), scopedDeliveryReceiptPath(receiptScope)],
    input.dryRun,
    primaryFile && additionalFile ? [primaryFile, additionalFile] : []
  );
}

export async function migrateManagedProjectAssetReferences(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    projectId: string;
    expectedVersion: number;
    dryRun?: boolean;
    cutover?: boolean;
  },
  options: InformationAssetOptions = {}
) {
  if (input.scope.project_id)
    fail('invalid_scope', 400, 'Asset migration requires organization scope.');
  if (input.cutover && input.dryRun)
    fail('invalid_scope', 400, 'Asset cutover requires explicit apply.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(input.projectId)) {
    fail('invalid_scope', 400, 'Asset migration requires a valid Project ID.');
  }
  const projectPath = projectRecordPath(input.projectId, options.rootDir);
  const assetIds = new Set<string>();
  const applyMigration = () =>
    mutate(
      auth,
      input.scope,
      input.expectedVersion,
      options,
      (current, resolved) => {
        if (resolved.allowedProjectIds !== 'all') {
          fail('forbidden', 403, 'Asset migration requires organization-wide access.');
        }
        const project = loadProjectRecord(input.projectId, options);
        if (
          !project ||
          project.project_id !== input.projectId ||
          project.tier !== 'confidential' ||
          project.organization_id !== input.scope.organization_id ||
          project.tenant_slug !== input.scope.tenant_slug
        ) {
          fail('invalid_scope', 403, 'Project is outside the asset catalog scope.');
        }
        const assets = new Map(current.assets?.map((asset) => [asset.asset_id, asset]));
        if (input.cutover) {
          for (const id of cutoverProjectAssetReferences(
            input.projectId,
            {
              tenantSlug: input.scope.tenant_slug,
              organizationId: input.scope.organization_id,
            },
            current.assets ?? [],
            options
          ))
            assetIds.add(id);
          return false;
        }
        const initialSize = assets.size;
        for (const asset of assetsFromProjectReferences(project)) {
          const existing = assets.get(asset.asset_id);
          if (existing && !isDeepStrictEqual(existing.resource_refs, asset.resource_refs)) {
            fail('conflict', 409, 'An existing Asset has different resource references.');
          }
          assetIds.add(asset.asset_id);
          if (!existing) assets.set(asset.asset_id, asset);
        }
        if (assets.size === initialSize) return false;
        current.assets = [...assets.values()];
      },
      [projectPath],
      input.dryRun,
      input.cutover ? [projectPath] : []
    );
  const catalog = input.cutover
    ? await withEntityLifecycleLockAsync(applyMigration, () =>
        fail('busy', 409, 'Project management is busy. Refresh and retry.')
      )
    : await applyMigration();
  return { version: catalog.version, asset_ids: [...assetIds].sort() };
}

export async function saveManagedInformationAssetLocation(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    location: InformationAssetLocation;
    expectedVersion: number;
  },
  options: InformationAssetOptions = {}
) {
  validate({
    version: 0,
    scope: { tenant_slug: input.scope.tenant_slug, organization_id: input.scope.organization_id },
    locations: [input.location],
  });
  return mutate(
    auth,
    input.scope,
    input.expectedVersion,
    options,
    (catalog) => {
      const loc = input.location;
      if (loc.tier !== 'confidential')
        fail(
          'unsupported_tier',
          400,
          'Personal locations require person-owner authorization and are not yet supported.'
        );
      if (
        loc.scope.tenant_slug !== input.scope.tenant_slug ||
        loc.scope.organization_id !== input.scope.organization_id ||
        loc.scope.project_id !== input.scope.project_id
      )
        fail('invalid_scope', 400, 'Location scope must equal requested scope.');
      withInformationAssetResources(
        auth,
        loc.scope,
        [],
        false,
        () => assertInformationAssetBinding(loc),
        [serviceBindingRecordPath(loc.binding_id)]
      );
      const prior = catalog.locations.find((item) => item.location_id === loc.location_id);
      if (prior && prior.scope.project_id !== input.scope.project_id)
        fail('forbidden', 403, 'Location belongs to another project scope.');
      const next = {
        ...loc,
        version: (prior?.version ?? 0) + 1,
        updated_at: new Date().toISOString(),
      };
      catalog.locations = catalog.locations
        .filter((item) => item.location_id !== loc.location_id)
        .concat(next);
    },
    [serviceBindingRecordPath(input.location.binding_id)]
  );
}
export async function removeManagedInformationAssetLocation(
  auth: SurfaceManagementAuthorization,
  input: { scope: InformationAssetScope; location_id: string; expectedVersion: number },
  options: InformationAssetOptions = {}
) {
  return mutate(auth, input.scope, input.expectedVersion, options, (catalog) => {
    const prior = catalog.locations.find((loc) => loc.location_id === input.location_id);
    if (!prior || (prior.scope.project_id ?? undefined) !== input.scope.project_id)
      fail('not_found', 404, 'Location not found in requested scope.');
    catalog.locations = catalog.locations.filter((loc) => loc.location_id !== input.location_id);
  });
}

export function loadInformationAssetDefinitions(): InformationAssetDefinition[] {
  return defineCatalog<InformationAssetDefinition[]>({
    id: 'information-asset-types',
    path: path.join(
      pathResolver.rootDir(),
      'knowledge/product/orchestration/information-asset-types.json'
    ),
    schema: path.join(
      pathResolver.rootDir(),
      'knowledge/product/schemas/information-asset-types.schema.json'
    ),
  }).load();
}
export interface InformationAssetResolveOptions extends InformationAssetOptions {
  coverage?: (location: InformationAssetLocation) => InformationAssetCoverage | undefined;
  /** Exact checkpoint reads for the trusted coverage port; called only for visible locations. */
  coverageResources?: (location: InformationAssetLocation) => readonly string[];
}
export async function resolveManagedInformationAssets(
  auth: SurfaceManagementAuthorization,
  input: Parameters<typeof resolveInformationAssets>[0],
  options: InformationAssetResolveOptions = {}
) {
  const resolved = await authorizeInformationAssetManagement(auth, input.scope);
  const catalog = await listManagedInformationAssetLocations(resolved, input.scope, options);
  const files = [
    informationAssetCatalogPath(input.scope, options),
    organizationOperationalStatePath(
      input.scope.organization_id,
      'confidential',
      input.scope.tenant_slug,
      options.rootDir
    ),
    ...(input.scope.project_id ? [projectRecordPath(input.scope.project_id, options.rootDir)] : []),
    ...catalog.locations.map((loc) => serviceBindingRecordPath(loc.binding_id)),
    ...catalog.locations.flatMap((loc) => {
      const expected = path.resolve(
        options.rootDir ?? pathResolver.rootDir(),
        PARTITIONED_RUNTIME_STATE_ROOTS.dot,
        'confidential',
        loc.scope.tenant_slug,
        'organizations',
        loc.scope.organization_id,
        ...(loc.scope.project_id ? ['projects', loc.scope.project_id] : []),
        'information-assets/collections',
        `${loc.location_id}.json`
      );
      return [...(options.coverageResources?.(loc) ?? [])].map((file) => {
        if (path.resolve(file) !== expected)
          fail(
            'invalid_coverage_resource',
            400,
            'Coverage capability must name this visible location checkpoint.'
          );
        return file;
      });
    }),
  ];
  return withInformationAssetResources(resolved, input.scope, files, false, () => {
    assertInformationAssetParents(input.scope, options);
    return resolveFromCatalog(input, options, catalog);
  });
}
export function resolveInformationAssets(
  input: {
    scope: InformationAssetScope;
    asset_type: string;
    now?: string;
    max_age_seconds?: number;
    require_authoritative?: boolean;
  },
  options: InformationAssetResolveOptions = {}
) {
  const catalog = readInformationAssetCatalog(input.scope, options);
  return resolveFromCatalog(input, options, catalog);
}
function resolveFromCatalog(
  input: Parameters<typeof resolveInformationAssets>[0],
  options: InformationAssetResolveOptions,
  catalog: InformationAssetCatalog
) {
  const matches = loadInformationAssetDefinitions().filter(
    (def) => def.asset_type === input.asset_type || def.aliases.includes(input.asset_type)
  );
  if (matches.length !== 1)
    return {
      status: matches.length ? 'ambiguous' : 'not_found',
      asset_type: input.asset_type,
      scope: input.scope,
      locations: [],
    };
  const asset_type = matches[0]!.asset_type;
  const locations = catalog.locations
    .filter(
      (loc) => loc.asset_type === asset_type && (!input.require_authoritative || loc.authoritative)
    )
    .map((location) => {
      let connected = true;
      try {
        assertInformationAssetBinding(location);
      } catch {
        connected = false;
      }
      const coverage = options.coverage?.(location);
      const age = coverage
        ? (Date.parse(input.now ?? new Date().toISOString()) - Date.parse(coverage.observed_at)) /
          1000
        : undefined;
      const freshness = !coverage
        ? 'unobserved'
        : !Number.isFinite(age) || (age as number) < 0
          ? 'unknown'
          : (age as number) > (input.max_age_seconds ?? location.freshness_seconds)
            ? 'stale'
            : 'fresh';
      return {
        location,
        connected,
        coverage,
        freshness,
        available: location.enabled && connected,
        current:
          location.enabled && connected && freshness === 'fresh' && coverage?.status === 'complete',
        readiness: !location.enabled
          ? 'disabled'
          : !connected
            ? 'binding_unavailable'
            : !coverage
              ? 'unobserved'
              : coverage.status !== 'complete'
                ? coverage.status
                : freshness,
      };
    })
    .sort(
      (a, b) =>
        Number(b.location.authoritative) - Number(a.location.authoritative) ||
        a.location.location_id.localeCompare(b.location.location_id)
    );
  return {
    status: locations.some((loc) => loc.available)
      ? 'resolved'
      : locations.length
        ? 'unavailable'
        : 'not_found',
    asset_type,
    scope: input.scope,
    locations,
  };
}
export async function authorizeInformationAssetCapture(
  scope: InformationAssetScope,
  locationId: string,
  operation: string,
  options: InformationAssetOptions = {}
): Promise<InformationAssetLocation> {
  const location = readInformationAssetCatalog(scope, options).locations.find(
    (loc) => loc.location_id === locationId
  );
  if (!location || !location.enabled)
    fail('not_found', 404, 'Enabled information asset location not found.');
  assertInformationAssetBinding(location, operation);
  return location;
}
/** Only committed ingest ledger entries produce provenance; discovery never creates one. */
export async function informationAssetIngestProjection(
  scope: InformationAssetScope,
  sourceSystem: string,
  sourceId: string,
  options: InformationAssetOptions = {}
) {
  assertInformationAssetCatalogAuthorization();
  assertCurrentInformationAssetScope(scope);
  assertInformationAssetParents(scope, options);
  const record = await findAssetBySource(scope.tenant_slug, sourceSystem, sourceId, options);
  return record
    ? {
        source_system: sourceSystem,
        source_id: sourceId,
        source_version: record.source_version,
        version: record.version,
        assetProvenanceRef: assetProvenanceRef(record),
      }
    : null;
}
