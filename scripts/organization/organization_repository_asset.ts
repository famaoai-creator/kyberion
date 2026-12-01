import { verifyManagedRepositoryAssetVersion } from '@agent/core/information-assets/repository-asset-proof';
import type { InformationAssetScope } from '@agent/core/information-assets/types';
import type { SurfaceManagementAuthorization } from '@agent/core/surface/surface-management-mutations';
import { safeReadFileSnapshot } from '@agent/core/secure-io';

export interface RepositoryAssetVerification {
  assetId: string;
  receiptId: string;
  repositoryId: string;
  artifactRef: string;
  repositoryPath: string;
  file: string;
  remote?: boolean;
}

export function verifyManagedRepositoryAsset(
  auth: SurfaceManagementAuthorization,
  scope: InformationAssetScope,
  input: RepositoryAssetVerification,
  expectedVersion?: number
) {
  const { file, ...target } = input;
  return verifyManagedRepositoryAssetVersion(auth, {
    ...target,
    scope,
    bytes: safeReadFileSnapshot(file, 64 * 1024 * 1024),
    expectedVersion,
  });
}
