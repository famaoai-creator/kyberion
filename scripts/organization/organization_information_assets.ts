import {
  verifyManagedRepositoryAsset,
  type RepositoryAssetVerification,
} from './organization_repository_asset.js';
import { updateManagedProject } from '@agent/core/project/project-management';
import { authorizeInformationAssetManagement } from '@agent/core/information-assets/access';
import { withExecutionContextAsync } from '@agent/core/authority';
import { listWorkItems } from '@agent/core/workforce/work-coordination';
import { findDotCharter } from '@agent/core/dot/dot-charter';
import { evaluateDotFeedTriggers } from '@agent/core/dot/dot-feed-source';
import { runAsDotCharter } from '@agent/core/dot/dot-key-results';
import { executeServicePreset } from '@agent/core/service/service-engine';
import { safeReadFile, safeReadFileSnapshot } from '@agent/core/secure-io';
import {
  projectCommitments,
  renderCommitmentDigest,
  type CommitmentProjectionEntry,
} from '@agent/core/information-assets/work';
import { informationArtifactHash } from '@agent/core/information-assets/completion';
import { parseInformationAssetWorkBinding } from '@agent/core/information-assets/work-types';
/** Owner-authorized CLI for information availability; mutation uses the organization facade. */
import { createStandardYargs } from '@agent/core/cli-utils';
import { resolveScopeContext } from '@agent/core/scope-context';
import {
  parseSafeJsonObjectValue,
  readSafeJsonFile,
  readSafeJsonValueFile,
} from '../lib/json-input.js';
import { installReasoningBackends } from '@agent/core/reasoning/reasoning-bootstrap';
import {
  listManagedInformationAssetLocations,
  listManagedProjectAssetReferences,
  migrateManagedProjectAssetReferences,
  readManagedDatasetVersion,
  recordManagedAssetDelivery,
  saveManagedInformationAsset,
  saveManagedInformationAssetLocation,
  removeManagedInformationAssetLocation,
  resolveManagedInformationAssets,
  listManagedInformationClasses,
  reportManagedInformationClasses,
  reportManagedInformationAssetHoldings,
  saveManagedInformationAssetInventory,
  removeManagedInformationAssetInventory,
  saveManagedInformationClass,
  removeManagedInformationClass,
  renderInformationClassReport,
  renderInformationAssetHoldingReport,
  extractInformationClassViaHostedTools,
  discoverInformationHostedTools,
  probeInformationInventoryAccess,
  validateInventoryEntries,
  renderClassExtraction,
} from '@agent/core/information-assets/catalog';
import type {
  InformationAssetInventoryEntry,
  InformationAssetLocation,
  ManagedInformationAsset,
  TenantInformationClass,
} from '@agent/core/information-assets/types';
import {
  informationAssetCollectionStatePath,
  readInformationAssetCollectionCoverage,
} from '@agent/core/information-assets/collector';
import { resolveOrganizationPeopleCliAuthorization } from './organization_people.js';

/** A local JSON array of inventory entries (each element still passes the catalog's entry checks). */
function readInventoryArray(file: string): InformationAssetInventoryEntry[] {
  const value = readSafeJsonValueFile<unknown>(file, 'Inventory entries');
  if (!Array.isArray(value)) throw new Error('Inventory entries must be a JSON array.');
  return value.map(
    (entry, index) =>
      parseSafeJsonObjectValue(
        entry,
        `Inventory entry ${index}`
      ) as unknown as InformationAssetInventoryEntry
  );
}

export async function runOrganizationInformationAssets(
  argv: string[],
  print: (value: unknown) => void
): Promise<void> {
  const defaults = resolveScopeContext();
  const args = await createStandardYargs([
    process.execPath,
    'organization_information_assets.ts',
    ...argv,
  ])
    .scriptName('pnpm organization information-assets')
    .command('$0 [action]', 'Manage organization assets and scoped information locations', (y) =>
      y.positional('action', {
        choices: [
          'list',
          'project-resources',
          'resolve',
          'save',
          'save-asset',
          'migrate-project',
          'record-delivery',
          'verify-dataset',
          'verify-repository',
          'remove',
          'collect',
          'work',
          'commitments',
          'classes',
          'report',
          'save-inventory',
          'remove-inventory',
          'save-class',
          'remove-class',
          'extract',
          'hosted-tools',
          'probe-access',
        ],
        default: 'list',
      })
    )
    .option('tenant', { alias: 'tenant-slug', type: 'string', default: defaults.tenant_slug })
    .option('organization-id', { type: 'string', default: defaults.organization_id })
    .option('project-id', { type: 'string', default: defaults.project_id })
    .option('dot', { type: 'string' })
    .option('asset-type', { type: 'string' })
    .option('file', { type: 'string' })
    .option('location-id', { type: 'string' })
    .option('inventory-id', { type: 'string' })
    .option('class-id', { type: 'string' })
    .option('class', {
      type: 'string',
      description: 'report: limit to an Information Class (id or alias) and its narrower classes',
    })
    .option('all-classes', {
      type: 'boolean',
      default: false,
      description: 'report: also list classes with no location or inventory',
    })
    .option('by', {
      choices: ['class', 'asset'] as const,
      default: 'class' as const,
      description: 'report: group by Information Class, or by owning Asset / organization service',
    })
    .option('asset-id', {
      type: 'string',
      description: 'report --by asset: limit to one Asset or organization service id',
    })
    .option('since', {
      type: 'string',
      description: 'extract: window start (ISO 8601). Default: 7 days before --until',
    })
    .option('until', {
      type: 'string',
      description: 'extract: window end (ISO 8601). Default: now',
    })
    .option('model', {
      type: 'string',
      description:
        "extract / probe-access: model that drives the hosted-tool call (default: the backend's own; haiku for claude)",
    })
    .option('server', {
      type: 'string',
      array: true,
      description: 'hosted-tools: server keywords to discover (default: hosted-tool-policy.json)',
    })
    .option('expected-version', { type: 'number' })
    .option('apply', { type: 'boolean', default: false })
    .option('cutover', { type: 'boolean', default: false })
    .option('self', {
      type: 'string',
      array: true,
      description: 'Your own email addresses or names, so commitments split into owed vs waiting',
    })
    .option('format', { choices: ['markdown', 'json'] as const, default: 'markdown' as const })
    .strict()
    .parse();
  if (!args.tenant || !args.organizationId)
    throw new Error('Select --tenant and --organization-id.');
  if (args.apply && args.dryRun) throw new Error('Choose --apply or --dry-run.');
  if (args.cutover && (args.action !== 'migrate-project' || !args.apply))
    throw new Error('--cutover requires migrate-project --apply.');
  const scope = {
    tenant_slug: args.tenant,
    organization_id: args.organizationId,
    ...(args.projectId ? { project_id: args.projectId } : {}),
  };
  if (args.action === 'hosted-tools') {
    // Reads no tenant data: lists what the operator's reasoning backend can reach.
    installReasoningBackends();
    const { inventory, tools } = await discoverInformationHostedTools(
      args.server?.length ? { servers: args.server } : {}
    );
    print(
      args.format === 'json'
        ? { ...inventory, tools }
        : [
            `# Hosted tools — ${inventory.backend} (${inventory.identity})`,
            '',
            `- observed: ${inventory.observed_at} / servers: ${inventory.queried.join(', ')} / tools ${tools.length} (allowed read ${tools.filter((tool) => tool.status === 'allowed_read').length})`,
            '',
            ...(inventory.unavailable ?? []).map(
              (item) =>
                `- unavailable: ${item.backend}${item.server ? ` / ${item.server}` : ''} — ${item.error}`
            ),
            '',
            '| tool | server | status | effect | format |',
            '| --- | --- | --- | --- | --- |',
            ...tools.map(
              (tool) =>
                `| ${tool.name} | ${tool.server} | ${tool.status} | ${tool.effect} | ${tool.format ?? '—'} |`
            ),
            '',
          ].join('\n')
    );
    return;
  }
  const auth = resolveOrganizationPeopleCliAuthorization(scope.tenant_slug);
  if (args.action === 'project-resources') {
    print(await listManagedProjectAssetReferences(auth, scope));
    return;
  }
  if (args.action === 'list') {
    print(await listManagedInformationAssetLocations(auth, scope));
    return;
  }
  if (args.action === 'classes') {
    print(await listManagedInformationClasses(auth, scope));
    return;
  }
  if (args.action === 'extract') {
    if (!args.class) throw new Error('--class is required.');
    const until = args.until ? new Date(args.until) : new Date();
    const since = args.since ? new Date(args.since) : new Date(until.getTime() - 7 * 86400_000);
    if (!Number.isFinite(until.getTime()) || !Number.isFinite(since.getTime()))
      throw new Error('--since / --until must be ISO 8601 timestamps.');
    // --file evaluates a local inventory array (e.g. a tenant seed) before it is registered;
    // otherwise the registered catalog is read under the caller's scope.
    const catalog = args.file ? undefined : await listManagedInformationAssetLocations(auth, scope);
    const inventory = args.file ? readInventoryArray(args.file) : (catalog!.inventory ?? []);
    // A local file has not passed the catalog's save checks: apply the same entry checks.
    if (args.file) validateInventoryEntries(scope, inventory);
    installReasoningBackends();
    const extraction = await extractInformationClassViaHostedTools(
      {
        inventory,
        locations: catalog?.locations ?? [],
        classes: catalog?.classes ?? [],
        classTerm: args.class,
        window: { start: since.toISOString(), end: until.toISOString() },
      },
      { model: args.model }
    );
    print(args.format === 'json' ? extraction : renderClassExtraction(extraction));
    return;
  }
  if (args.action === 'probe-access') {
    if (args.apply && args.file)
      throw new Error('--apply saves registered entries; probe a --file without --apply.');
    const catalog = args.file ? undefined : await listManagedInformationAssetLocations(auth, scope);
    const all = args.file ? readInventoryArray(args.file) : (catalog!.inventory ?? []);
    if (args.file) validateInventoryEntries(scope, all);
    const targets = all.filter(
      (entry) => entry.access && (!args.inventoryId || entry.inventory_id === args.inventoryId)
    );
    if (!targets.length) throw new Error('No inventory entry with an access route matched.');
    installReasoningBackends();
    const probed = await probeInformationInventoryAccess(targets, { model: args.model });
    const summary = probed.map((entry) => ({
      inventory_id: entry.inventory_id,
      tool: entry.access!.tool,
      ...entry.access!.last_probe!,
    }));
    if (!args.apply) {
      print({ dry_run: true, probes: summary });
      return;
    }
    if (!Number.isInteger(args.expectedVersion) || args.expectedVersion! < 0)
      throw new Error('--expected-version is required with --apply.');
    const result = await saveManagedInformationAssetInventory(auth, {
      scope,
      entries: probed.map(({ version: _version, updated_at: _updatedAt, ...entry }) => entry),
      expectedVersion: args.expectedVersion!,
    });
    print({ version: result.version, probes: summary });
    return;
  }
  if (args.action === 'report' && args.by === 'asset') {
    const report = await reportManagedInformationAssetHoldings(auth, scope, {
      ...(args.assetId ? { assetId: args.assetId } : {}),
    });
    print(args.format === 'json' ? report : renderInformationAssetHoldingReport(report));
    return;
  }
  if (args.action === 'report') {
    const report = await reportManagedInformationClasses(auth, scope, {
      ...(args.class ? { classTerm: args.class } : {}),
      includeEmpty: args.allClasses,
    });
    print(args.format === 'json' ? report : renderInformationClassReport(report));
    return;
  }
  if (args.action === 'resolve') {
    if (!args.assetType) throw new Error('--asset-type is required.');
    print(
      await resolveManagedInformationAssets(
        auth,
        { scope, asset_type: args.assetType },
        {
          coverage: (location) => readInformationAssetCollectionCoverage(location),
          coverageResources: (location) => [informationAssetCollectionStatePath(location)],
        }
      )
    );
    return;
  }
  if (args.action === 'verify-repository') {
    if (!args.file) throw new Error('--file is required.');
    const input = readSafeJsonFile<RepositoryAssetVerification>(
      args.file,
      'Repository Asset version'
    );
    if (args.apply && (!Number.isInteger(args.expectedVersion) || args.expectedVersion! < 0))
      throw new Error('--expected-version is required with --apply.');
    print(
      await verifyManagedRepositoryAsset(
        auth,
        scope,
        input,
        args.apply ? args.expectedVersion : undefined
      )
    );
    return;
  }
  if (args.action === 'verify-dataset') {
    if (!args.file) throw new Error('--file is required.');
    const input = readSafeJsonFile<{ assetId: string; receiptId?: string; artifactRef?: string }>(
      args.file,
      'Dataset version'
    );
    const { bytes, ...version } = await readManagedDatasetVersion(auth, { ...input, scope });
    print({ ...version, size_bytes: bytes.byteLength });
    return;
  }
  if (args.action === 'collect' || args.action === 'work' || args.action === 'commitments') {
    // The registered owner and canonical parent scopes are checked before runtime authority.
    const authorized = await authorizeInformationAssetManagement(auth, scope);
    if (authorized.allowedProjectIds !== 'all' && !scope.project_id)
      throw new Error('Select an authorized --project-id for runtime work.');
    await listManagedInformationAssetLocations(auth, scope);
    const result = await withExecutionContextAsync(
      'organization_operator',
      async () => {
        if (args.action === 'commitments') {
          const projection = projectCommitments(collectCommitmentEntries(scope), {
            selfIdentities: args.self ?? [],
          });
          return args.format === 'json' ? projection : renderCommitmentDigest(projection);
        }
        if (args.action === 'work')
          return listWorkItems({
            tenantSlugs: [scope.tenant_slug],
            organizationIds: [scope.organization_id],
            ...(scope.project_id ? { projectIds: [scope.project_id] } : {}),
          })
            .filter((item) => item.metadata?.information_asset_work)
            .map((item) => ({
              item_id: item.item_id,
              status: item.status,
              context: item.context,
              outcome: item.metadata?.information_asset_outcome,
              executor: item.metadata?.dot_executor,
            }));
        if (!args.dot)
          throw new Error('--dot is required for collection through its authorized feed policy.');
        const loaded = findDotCharter(args.dot);
        if (
          !loaded ||
          loaded.charter.scope.tier !== 'confidential' ||
          loaded.charter.scope.tenant_slug !== scope.tenant_slug ||
          loaded.charter.scope.organization_id !== scope.organization_id ||
          loaded.charter.scope.project_id !== scope.project_id
        )
          throw new Error('Dot charter does not match selected entity scope.');
        if (!args.apply) return { dry_run: true, action: 'collect', dot_id: args.dot, scope };
        return runAsDotCharter(loaded.charter, () =>
          evaluateDotFeedTriggers(loaded.charter, {
            serviceCall: (input) =>
              executeServicePreset(
                input.service_id,
                input.action,
                input.params ?? {},
                'secret-guard'
              ),
          })
        );
      },
      undefined,
      scope.tenant_slug,
      scope.organization_id,
      { projectId: scope.project_id ?? null, missionId: null }
    );
    print(result);
    return;
  }
  if (!Number.isInteger(args.expectedVersion) || args.expectedVersion! < 0)
    throw new Error('--expected-version must be a nonnegative integer.');
  const expectedVersion = args.expectedVersion!;
  if (args.action === 'migrate-project') {
    if (!scope.project_id) throw new Error('--project-id is required.');
    const { project_id: projectId, ...organization } = scope;
    const result = await migrateManagedProjectAssetReferences(auth, {
      scope: organization,
      projectId,
      expectedVersion,
      dryRun: !args.apply,
      cutover: args.cutover,
    });
    if (args.apply && !args.cutover && result.asset_ids.length) {
      updateManagedProject(
        projectId,
        { asset_ids: result.asset_ids },
        {
          tenantSlug: organization.tenant_slug,
          organizationId: organization.organization_id,
        }
      );
    }
    print({ ...result, project_id: projectId, dry_run: !args.apply });
    return;
  }
  if (args.action === 'record-delivery') {
    if (!scope.project_id || !args.file) throw new Error('--project-id and --file are required.');
    const receipt = readSafeJsonFile<{
      assetId: string;
      receiptId: string;
      missionId?: string;
      taskId?: string;
      dataset?: { artifactRef: string; file: string };
    }>(args.file, 'Asset delivery');
    const { project_id: projectId, ...organization } = scope;
    const result = await recordManagedAssetDelivery(auth, {
      scope: organization,
      projectId,
      assetId: receipt.assetId,
      receiptId: receipt.receiptId,
      missionId: receipt.missionId,
      taskId: receipt.taskId,
      ...(receipt.dataset
        ? {
            datasetContent: {
              artifactRef: receipt.dataset.artifactRef,
              bytes: safeReadFileSnapshot(receipt.dataset.file, 64 * 1024 * 1024),
            },
          }
        : {}),
      expectedVersion,
      dryRun: !args.apply,
    });
    print({ ...result, dry_run: !args.apply });
    return;
  }
  if (args.action === 'save-asset') {
    if (!args.file) throw new Error('--file is required.');
    const asset = readSafeJsonFile<ManagedInformationAsset>(args.file, 'Organization asset');
    const result = await saveManagedInformationAsset(auth, {
      scope,
      asset,
      expectedVersion,
      dryRun: !args.apply,
    });
    print(
      args.apply ? result : { dry_run: true, asset_id: asset.asset_id, version: result.version }
    );
    return;
  }
  if (args.action === 'save') {
    if (!args.file) throw new Error('--file is required.');
    const location = readSafeJsonFile<InformationAssetLocation>(
      args.file,
      'Information asset location'
    );
    if (!args.apply) {
      await listManagedInformationAssetLocations(auth, scope);
      print({
        dry_run: true,
        action: 'save',
        scope,
        location_id: location.location_id,
        expectedVersion,
      });
      return;
    }
    print(await saveManagedInformationAssetLocation(auth, { scope, location, expectedVersion }));
    return;
  }
  if (args.action === 'save-inventory') {
    if (!args.file) throw new Error('--file is required.');
    // One entry object, or an array of entries saved as one catalog version.
    // A JSON object (one entry) or array (several); objects keep the safe-object check.
    const raw = readSafeJsonValueFile<unknown>(args.file, 'Information asset inventory entry');
    const input = Array.isArray(raw)
      ? readInventoryArray(args.file)
      : readSafeJsonFile<InformationAssetInventoryEntry>(
          args.file,
          'Information asset inventory entry'
        );
    const entries = Array.isArray(input) ? input : [input];
    const result = await saveManagedInformationAssetInventory(auth, {
      scope,
      entries,
      expectedVersion,
      dryRun: !args.apply,
    });
    print(
      args.apply
        ? result
        : {
            dry_run: true,
            inventory_ids: entries.map((entry) => entry.inventory_id),
            version: result.version,
          }
    );
    return;
  }
  if (args.action === 'remove-inventory') {
    if (!args.inventoryId) throw new Error('--inventory-id is required.');
    const result = await removeManagedInformationAssetInventory(auth, {
      scope,
      inventory_id: args.inventoryId,
      expectedVersion,
      dryRun: !args.apply,
    });
    print(
      args.apply
        ? result
        : { dry_run: true, inventory_id: args.inventoryId, version: result.version }
    );
    return;
  }
  if (args.action === 'save-class') {
    if (!args.file) throw new Error('--file is required.');
    const informationClass = readSafeJsonFile<TenantInformationClass>(
      args.file,
      'Tenant information class'
    );
    const result = await saveManagedInformationClass(auth, {
      scope,
      information_class: informationClass,
      expectedVersion,
      dryRun: !args.apply,
    });
    print(
      args.apply
        ? result
        : { dry_run: true, class_id: informationClass.class_id, version: result.version }
    );
    return;
  }
  if (args.action === 'remove-class') {
    if (!args.classId) throw new Error('--class-id is required.');
    const result = await removeManagedInformationClass(auth, {
      scope,
      class_id: args.classId,
      expectedVersion,
      dryRun: !args.apply,
    });
    print(args.apply ? result : { dry_run: true, class_id: args.classId, version: result.version });
    return;
  }
  if (!args.locationId) throw new Error('--location-id is required.');
  if (!args.apply) {
    await listManagedInformationAssetLocations(auth, scope);
    print({
      dry_run: true,
      action: 'remove',
      scope,
      location_id: args.locationId,
      expectedVersion,
    });
    return;
  }
  print(
    await removeManagedInformationAssetLocation(auth, {
      scope,
      location_id: args.locationId,
      expectedVersion,
    })
  );
}

/**
 * Completed intake work whose artifact still matches its recorded hash. A
 * mismatch is surfaced as a skipped entry by the projection, never trusted.
 */
function collectCommitmentEntries(scope: {
  tenant_slug: string;
  organization_id: string;
  project_id?: string;
}): CommitmentProjectionEntry[] {
  const entries: CommitmentProjectionEntry[] = [];
  for (const item of listWorkItems({
    tenantSlugs: [scope.tenant_slug],
    organizationIds: [scope.organization_id],
    ...(scope.project_id ? { projectIds: [scope.project_id] } : {}),
  })) {
    const outcome = item.metadata?.information_asset_outcome as
      | { status?: string; work_key?: string; artifact_ref?: string; evidence_sha256?: string }
      | undefined;
    if (
      !item.metadata?.information_asset_work ||
      outcome?.status !== 'completed' ||
      typeof outcome.artifact_ref !== 'string' ||
      typeof outcome.work_key !== 'string'
    )
      continue;
    let binding: ReturnType<typeof parseInformationAssetWorkBinding>;
    try {
      binding = parseInformationAssetWorkBinding(item.metadata.information_asset_work);
    } catch {
      continue;
    }
    const base = {
      work_item_id: item.item_id,
      work_key: outcome.work_key,
      artifact_ref: outcome.artifact_ref,
    };
    let content: string;
    try {
      content = safeReadFile(outcome.artifact_ref, { encoding: 'utf8' }) as string;
    } catch {
      entries.push({ ...base, artifact: null, error: 'artifact_unreadable' });
      continue;
    }
    if (informationArtifactHash(content) !== outcome.evidence_sha256) {
      entries.push({ ...base, artifact: null, error: 'artifact_hash_mismatch' });
      continue;
    }
    let artifact: { recipe_id?: unknown; subject_id?: unknown } | null;
    try {
      artifact = JSON.parse(content) as { recipe_id?: unknown; subject_id?: unknown } | null;
    } catch {
      entries.push({ ...base, artifact: null, error: 'artifact_not_json' });
      continue;
    }
    // The artifact must describe the same admitted work it is recorded against.
    if (
      outcome.work_key !== binding.work_key ||
      artifact?.recipe_id !== binding.recipe_id ||
      artifact?.subject_id !== binding.observation.subject_id
    ) {
      entries.push({ ...base, artifact: null, error: 'artifact_binding_mismatch' });
      continue;
    }
    entries.push({ ...base, artifact });
  }
  return entries;
}
