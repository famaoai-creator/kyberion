import { currentExecutionScope } from '../foundation/execution-scope.js';
import { isBoundTenantInvalid, resolveProjectScope } from '../foundation/project-scope-env.js';
import { boundTenant } from '../governance/owner-scope.js';
import { assertScopeContext, resolveScopeResolution, type ScopeContext } from '../scope-context.js';

/** Resolve the caller of a model-quality report or rating. Only an activated scope or a
 * bound execution identity may confer tenant or mission lineage. */
export function activeModelPerformanceScope(): ScopeContext {
  const execution = currentExecutionScope();
  if (isBoundTenantInvalid() || (execution?.tenantBound && !execution.tenantSlug)) {
    throw new Error('[MODEL_PERFORMANCE_SCOPE] active tenant cannot be established');
  }
  const bound = resolveProjectScope();
  const { scope } = resolveScopeResolution({ mission_id: bound.missionId }, process.env, {
    inferFromCwd: false,
    inferFromMission: Boolean(bound.missionId),
  });
  return assertScopeContext(
    {
      ...scope,
      tenant_slug: boundTenant(),
      organization_id: execution?.organizationId ?? scope.organization_id,
      mission_id: bound.missionId,
      project_id:
        bound.projectId ??
        (execution?.executionIdentity?.projectId === null ? undefined : scope.project_id),
      task_id: bound.taskId,
    },
    { requireTenant: false, allowShared: true }
  );
}
