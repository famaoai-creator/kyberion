import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeRepositoryPath } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import {
  fail,
  type SurfaceManagementAuthorization,
} from '../surface/surface-management-contract.js';
import { listManagedInformationAssetLocations } from './catalog.js';
import { mutate } from './catalog-management.js';
import type { InformationAssetOptions } from './access.js';
import type { InformationAssetScope } from './types.js';
import { createHash } from 'node:crypto';
import { gitRun } from '../vcs/git.js';
import { readGitRemotePublicationHead } from '../vcs/git-publication-source.js';
import { vcsDefaultRunner } from '../vcs/vcs-backend.js';
import { sha256Hex } from '../foundation/hash.js';

function relativeTreePath(file: string): boolean {
  return (
    !/[\\:\x00-\x1f\x7f]/u.test(file) &&
    file.split('/').every((segment) => segment && segment !== '.' && segment !== '..')
  );
}

export function verifyRepositoryAssetBlob(
  input: { cwd: string; branch: string; repositoryPath: string; bytes: Buffer; remoteUrl?: string },
  run = gitRun,
  readRemote = readGitRemotePublicationHead
) {
  if (!relativeTreePath(input.repositoryPath)) throw new Error('Invalid repository-relative path.');
  const ref = `refs/heads/${input.branch}`;
  const read = (args: string[], trim = true) => {
    const result = run(args, input.cwd);
    if (result.status !== 0) throw new Error('Repository version could not be verified locally.');
    return trim ? result.stdout.trim() : result.stdout.replace(/\r?\n$/u, '');
  };
  read(['check-ref-format', ref]);
  const remote = input.remoteUrl
    ? readRemote(input.cwd, input.remoteUrl, vcsDefaultRunner, ref)
    : undefined;
  if (remote && (!remote.verified || !remote.head))
    throw new Error('Registered remote branch could not be verified.');
  const commit =
    remote?.head ?? read(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit))
    throw new Error('Repository branch did not resolve to a commit.');
  const prefix = read(['rev-parse', '--show-prefix'], false);
  const objectFormat = read(['rev-parse', '--show-object-format']);
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256')
    throw new Error('Unsupported repository object format.');
  const blob = createHash(objectFormat)
    .update(`blob ${input.bytes.byteLength}\0`)
    .update(input.bytes)
    .digest('hex');
  if (
    read([
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${commit}:${prefix}${input.repositoryPath}`,
    ]) !== blob
  )
    throw new Error('Registered branch content differs from the accepted Artifact version.');
  return {
    commit,
    blob,
    branch: input.branch,
    repository_path: input.repositoryPath,
    ...(input.remoteUrl ? { remote_url: input.remoteUrl } : {}),
  };
}

export async function verifyManagedRepositoryAssetVersion(
  auth: SurfaceManagementAuthorization,
  input: {
    scope: InformationAssetScope;
    assetId: string;
    receiptId: string;
    repositoryId: string;
    artifactRef: string;
    repositoryPath: string;
    bytes: Buffer;
    expectedVersion?: number;
    remote?: boolean;
  },
  options: InformationAssetOptions = {}
) {
  const { scope } = input;
  const view = await listManagedInformationAssetLocations(auth, scope, options);
  const asset = view.assets?.find(
    (entry) => entry.asset_id === input.assetId && entry.kind === 'repository'
  );
  const receipt = asset?.deliveries?.find((entry) => entry.delivery_receipt_id === input.receiptId);
  const repository = asset?.resource_refs.find(
    (entry) => entry.kind === 'repository' && entry.ref === input.repositoryId
  );
  const expected = receipt?.artifact_versions?.find(
    (version) => version.artifact_ref === input.artifactRef
  );
  if (
    repository?.kind !== 'repository' ||
    !repository.repository?.root_path ||
    !receipt?.artifact_refs.includes(input.artifactRef) ||
    !expected?.content_sha256
  )
    fail('invalid_receipt', 409, 'An accepted version and registered repository are required.');
  const remoteUrl = input.remote ? repository.repository.remote_url : undefined;
  if (input.remote) {
    const url = remoteUrl ? URL.parse(remoteUrl) : null;
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      fail(
        'invalid_asset',
        400,
        'A registered HTTPS repository URL without credentials is required.'
      );
  }
  const bytes = Buffer.from(input.bytes);
  if (sha256Hex(bytes) !== expected.content_sha256)
    fail('invalid_receipt', 409, 'Supplied bytes differ from the accepted Artifact version.');
  const resolved = pathResolver.resolve(repository.repository.root_path);
  const root = pathResolver.rootDir();
  const cwd = assertSafeRepositoryPath(
    resolved,
    resolved === root ? { rootDir: path.dirname(root) } : {}
  );

  const proof = {
    repository_id: input.repositoryId,
    artifact_ref: input.artifactRef,
    ...verifyRepositoryAssetBlob({
      cwd,
      branch: repository.repository.default_branch ?? 'main',
      repositoryPath: input.repositoryPath,
      bytes,
      remoteUrl,
    }),
  };
  const result = {
    ...proof,
    asset_id: input.assetId,
    delivery_receipt_id: input.receiptId,
    content_sha256: expected.content_sha256,
  };
  if (input.expectedVersion === undefined) return result;
  const { project_id: _projectId, ...organization } = scope;
  const updated = await mutate(
    auth,
    organization,
    input.expectedVersion,
    options,
    (catalog, resolved) => {
      if (resolved.allowedProjectIds !== 'all')
        fail(
          'forbidden',
          403,
          'Repository verification recording requires organization-wide access.'
        );
      const current = catalog.assets?.find((entry) => entry.asset_id === input.assetId);
      const currentReceipt = current?.deliveries?.find(
        (entry) => entry.delivery_receipt_id === input.receiptId
      );
      if (
        current?.kind !== 'repository' ||
        !current.resource_refs.some((resource) => isDeepStrictEqual(resource, repository)) ||
        !currentReceipt ||
        !isDeepStrictEqual(currentReceipt, receipt)
      )
        fail('conflict', 409, 'Asset changed while the repository was being verified.');
      if (currentReceipt.repository_proofs?.some((entry) => isDeepStrictEqual(entry, proof)))
        return false;
      currentReceipt.repository_proofs = [...(currentReceipt.repository_proofs ?? []), proof];
    }
  );
  return { ...result, catalog_version: updated.version };
}
