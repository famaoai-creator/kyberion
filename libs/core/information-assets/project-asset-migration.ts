import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { ProjectRecord } from '../project/project-registry.js';
import type { ManagedInformationAsset } from './types.js';

function assetForRef(
  kind: ManagedInformationAsset['kind'],
  resource: ManagedInformationAsset['resource_refs'][number]
): ManagedInformationAsset {
  const id = createHash('sha256')
    .update(JSON.stringify([resource.kind, resource.ref]))
    .digest('hex');
  return { asset_id: `ASSET-${id}`, kind, name: resource.ref, resource_refs: [resource] };
}

/** Preserve legacy identifiers and repository metadata without reading the referenced resources. */
export function assetsFromProjectReferences(project: ProjectRecord): ManagedInformationAsset[] {
  return [
    ...(project.repositories ?? []).map((repository) =>
      assetForRef('repository', {
        kind: 'repository',
        ref: repository.repo_id,
        repository: {
          kind: repository.kind,
          ...(repository.root_path ? { root_path: repository.root_path } : {}),
          ...(repository.default_branch ? { default_branch: repository.default_branch } : {}),
        },
      })
    ),
    ...(project.service_bindings ?? []).map((ref) =>
      assetForRef('service', { kind: 'service_binding', ref })
    ),
    ...(project.vault_refs ?? []).map((ref) =>
      assetForRef('knowledge_collection', { kind: 'vault', ref })
    ),
  ];
}

/** Linked catalog entries take precedence for matching resource IDs during the read cutover. */
export function resolveProjectAssetReferences(
  project: ProjectRecord,
  assets: readonly ManagedInformationAsset[]
): Required<Pick<ProjectRecord, 'repositories' | 'service_bindings' | 'vault_refs'>> {
  const linkedIds = new Set(project.asset_ids ?? []);
  const repositories = new Map(
    (project.repositories ?? []).map((repository) => [repository.repo_id, repository])
  );
  const catalogRepositories = new Map<string, NonNullable<ProjectRecord['repositories']>[number]>();
  const serviceBindings = new Set(project.service_bindings ?? []);
  const vaultRefs = new Set(project.vault_refs ?? []);
  for (const asset of assets) {
    if (!linkedIds.has(asset.asset_id)) continue;
    for (const resource of asset.resource_refs) {
      if (asset.kind === 'repository' && resource.kind === 'repository' && resource.repository) {
        const repository = { repo_id: resource.ref, ...resource.repository };
        const prior = catalogRepositories.get(resource.ref);
        if (prior && !isDeepStrictEqual(prior, repository))
          throw new Error(`Linked Asset records disagree on repository ${resource.ref}.`);
        catalogRepositories.set(resource.ref, repository);
      } else if (asset.kind === 'service' && resource.kind === 'service_binding') {
        serviceBindings.add(resource.ref);
      } else if (asset.kind === 'knowledge_collection' && resource.kind === 'vault') {
        vaultRefs.add(resource.ref);
      }
    }
  }
  for (const [id, repository] of catalogRepositories) repositories.set(id, repository);
  return {
    repositories: [...repositories.values()],
    service_bindings: [...serviceBindings],
    vault_refs: [...vaultRefs],
  };
}
