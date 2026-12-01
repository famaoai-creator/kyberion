import * as path from 'node:path';
import { currentExecutionScope } from '../foundation/execution-scope.js';
import { pathResolver } from '../path-resolver.js';
import { safeLstat, assertSafeRepositoryPath } from '../secure-io.js';
import { fail } from '../surface/surface-management-contract.js';
import type { InformationAssetScope } from './types.js';

export interface InformationAssetOptions {
  rootDir?: string;
}
export function assertInformationAssetScope(scope: InformationAssetScope): void {
  for (const value of [
    scope.tenant_slug,
    scope.organization_id,
    ...(scope.project_id === undefined ? [] : [scope.project_id]),
  ])
    if (
      typeof value !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) ||
      ['shared', 'system', 'personal', 'confidential', 'public'].includes(value)
    )
      fail('invalid_scope', 400, 'Information asset scope requires explicit entity identifiers.');
}
export function assertCurrentInformationAssetScope(scope: InformationAssetScope): void {
  assertInformationAssetScope(scope);
  const current = currentExecutionScope();
  if (
    !current?.tenantBound ||
    current.tenantSlug !== scope.tenant_slug ||
    current.organizationId !== scope.organization_id ||
    (current.executionIdentity?.projectId &&
      current.executionIdentity.projectId !== scope.project_id)
  )
    fail('forbidden', 403, 'Information asset scope does not match current execution scope.');
}
export function assertInformationAssetRegularPath(file: string): void {
  const root = pathResolver.rootDir();
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    fail('invalid_path', 400, 'Catalog outside repository.');
  assertSafeRepositoryPath(file, { allowMissingLeaf: true });
  try {
    const stat = safeLstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      fail('invalid_path', 400, 'Information asset catalog must be a regular file.');
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
}
