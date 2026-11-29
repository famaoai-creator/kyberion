import * as path from 'node:path';
import { currentExecutionScope } from '../foundation/execution-scope.js';
import { isBoundTenantInvalid, resolveProjectScope } from '../foundation/project-scope-env.js';
import {
  boundTenant,
  OwnerScopeError,
  resolveOwnerScope,
  SHARED_TENANT,
  type OwnerScope,
  type OwnerScopeHint,
} from '../governance/owner-scope.js';
import { loadMissionStateAtPath } from '../mission/mission-state-reader.js';
import { pathResolver } from '../path-resolver.js';
import { assertScopeContext, resolveScopeResolution, type ScopeContext } from '../scope-context.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';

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

/** Resolve a readable active or archived mission for reports and ratings. Only probe archive
 * directories in the caller's own partition, plus the old flat layout whose state carries scope. */
export function resolveModelReportMissionOwner(
  missionId: string,
  hint: OwnerScopeHint
): OwnerScope & { archived?: true } {
  const id = missionId.toUpperCase();
  const owner = { kind: 'mission', id } as const;
  const tenant = boundTenant() ?? SHARED_TENANT;
  const unavailable = () =>
    new OwnerScopeError({
      code: 'OWNER_NOT_FOUND',
      owner,
      what: `mission ${id} is unavailable`,
      why: 'no readable, consistent mission state matches the active scope',
      remedy: 'check the mission ID and the active tier and tenant',
    });
  const execution = currentExecutionScope();
  if (
    hint.tenant !== tenant ||
    isBoundTenantInvalid() ||
    (execution?.tenantBound && !execution.tenantSlug)
  )
    throw unavailable();
  let active: OwnerScope | undefined;
  try {
    active = resolveOwnerScope(owner, hint);
  } catch (error) {
    if (!(error instanceof OwnerScopeError && error.code === 'OWNER_NOT_FOUND')) throw error;
  }
  const candidates: Array<OwnerScope & { archived?: true }> = [];
  const consider = (dir: string, archived: boolean, tier?: OwnerScope['tier']) => {
    const state = loadMissionStateAtPath(path.join(dir, 'mission-state.json'));
    if (!state) return;
    const recordedTenant = state.tenant_slug ?? state.tenant_id ?? SHARED_TENANT;
    if (
      state.mission_id.toUpperCase() !== id ||
      recordedTenant !== tenant ||
      (state.tenant_slug && state.tenant_id && state.tenant_slug !== state.tenant_id) ||
      (state.organization_id &&
        state.relationships?.organization?.organization_id &&
        state.organization_id !== state.relationships.organization.organization_id) ||
      (tier && state.tier !== tier) ||
      (hint.tier && state.tier !== hint.tier) ||
      (archived && state.status !== 'archived')
    )
      return;
    if (
      !archived &&
      dir !== pathResolver.missionDir(id, state.tier) &&
      dir !== pathResolver.missionDir(id, state.tier, tenant)
    )
      return;
    candidates.push({
      owner,
      dir,
      tier: state.tier,
      tenant,
      organization_id: state.organization_id ?? state.relationships?.organization?.organization_id,
      project_id: state.relationships?.project?.project_id,
      ...(archived ? { archived: true as const } : {}),
    });
  };
  if (active) {
    consider(active.dir, false, active.tier);
    if (!candidates.length) throw unavailable();
  }
  for (const tier of hint.tier ? [hint.tier] : STORAGE_DATA_TIERS) {
    consider(pathResolver.archivedMissionDir(id, { tier, tenant }), true, tier);
  }
  consider(pathResolver.archivedMissionDir(id), true);
  if (!candidates.length) throw unavailable();
  if (candidates.length > 1)
    throw new OwnerScopeError({
      code: 'OWNER_AMBIGUOUS',
      owner,
      what: `mission ${id} has multiple visible records`,
      why: 'the owner cannot be selected uniquely across active and archived state',
      remedy: 'check the mission scope and reconcile duplicate mission records',
    });
  return candidates[0];
}
