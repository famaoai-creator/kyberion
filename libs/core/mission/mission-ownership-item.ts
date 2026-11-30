/**
 * The mission ownership WorkItem (SO-03) and its role as the Issue of a
 * mission (D1, concept model v2): every mission task WorkItem is a child of
 * it. One module owns the id, the creation envelope, the parent resolution
 * used by dispatch, and the backfill for items created before parents existed.
 */
import * as path from 'node:path';
import { tryResolveOwnerScope, type OwnerScope } from '../governance/owner-scope.js';
import { logger } from '../core.js';
import {
  createWorkItemIfAbsent,
  getWorkItem,
  listWorkItems,
  updateWorkItem,
  WorkCoordinationError,
} from '../workforce/work-coordination.js';
import type { WorkItem, WorkItemContext } from '../workforce/work-coordination-types.js';
import { workEffectOwnership } from '../workforce/work-effect-ownership.js';
import { isProjectPhaseWorkItem, isProjectWorkRoot, projectPhaseWorkItemId, projectWorkRootId, sharesWorkItemTenantScope } from '../workforce/work-item-hierarchy.js';
import { loadMissionStateAtPath } from './mission-state-reader.js';

/** SO-03: deterministic namespace-safe id prefix for a mission's ownership work item. */
const MISSION_OWNERSHIP_ITEM_PREFIX = 'mission-ownership:';

/**
 * The deterministic work-item id backing `missionId`'s ownership claim.
 * Prefixed and namespaced so it can never collide with a real work item
 * dispatched through the normal WorkItem flow (see work-coordination.ts).
 */
export function deriveMissionOwnershipItemId(missionId: string): string {
  return `${MISSION_OWNERSHIP_ITEM_PREFIX}${missionId.toUpperCase()}`;
}

/** Tenant scope carried by the ownership item when a scoped task creates it first. */
export type MissionOwnershipScope = Pick<WorkItemContext, 'tenant_slug' | 'organization_id'>;

function matchingProjectRoot(
  root: WorkItem | null | undefined,
  scope: WorkItemContext
): string | undefined {
  if (
    root &&
    isProjectWorkRoot(root) &&
    root.context?.tenant_slug === scope.tenant_slug &&
    root.context?.organization_id === scope.organization_id
  )
    return root.item_id;
  return undefined;
}

function resolveMissionProjectParent(
  owner: OwnerScope,
  context: WorkItemContext,
  lookup: (id: string) => WorkItem | null | undefined
): string | undefined {
  if (!owner.project_id) return undefined;
  const rootId = matchingProjectRoot(lookup(projectWorkRootId(owner.project_id)), context);
  if (!rootId) return undefined;
  const state = loadMissionStateAtPath(path.join(owner.dir, 'mission-state.json'));
  const trackId = state?.relationships?.track?.track_id;
  if (
    !state || !trackId || state.mission_id !== context.mission_id || state.tier !== owner.tier ||
    state.tenant_slug !== context.tenant_slug || state.organization_id !== context.organization_id ||
    state.relationships?.project?.project_id !== owner.project_id
  ) return rootId;
  const phase = lookup(projectPhaseWorkItemId(owner.project_id, trackId));
  if (
    phase && isProjectPhaseWorkItem(phase) && phase.parent_item_id === rootId &&
    phase.context?.project_id === owner.project_id &&
    phase.context.tenant_slug === context.tenant_slug &&
    phase.context.organization_id === context.organization_id
  ) return phase.item_id;
  return rootId;
}

/**
 * Idempotent: create the mission ownership work item on first use only and
 * return it. A supplied `scope` is a first-creation fallback; an existing item
 * keeps its scope. A concurrent creation with another scope resolves to
 * whichever creation committed first.
 */
export function ensureMissionOwnershipWorkItem(
  missionId: string,
  scope: MissionOwnershipScope = {}
): WorkItem {
  const normalizedMissionId = missionId.toUpperCase();
  const itemId = deriveMissionOwnershipItemId(normalizedMissionId);
  const existing = getWorkItem(itemId);
  if (existing) return existing;
  const owner = tryResolveOwnerScope({ kind: 'mission', id: normalizedMissionId });
  const tenant = owner ? (owner.tenant === 'shared' ? undefined : owner.tenant) : scope.tenant_slug;
  const organization = owner ? owner.organization_id : scope.organization_id;
  const projectId = owner?.project_id;
  const context: WorkItemContext = {
    ...(projectId ? { project_id: projectId, mission_id: normalizedMissionId } : {}),
    ...(tenant ? { tenant_slug: tenant } : {}),
    ...(organization ? { organization_id: organization } : {}),
  };
  try {
    return createWorkItemIfAbsent({
      itemId,
      title: `Mission ownership: ${normalizedMissionId}`,
      description:
        `SO-03 mission-ownership claim item for mission ${normalizedMissionId}. It is the ` +
        'mission-level Issue (D1): mission task WorkItems are its children, and ' +
        'orchestrator-session.ts serializes "who owns this mission" across processes through ' +
        'its lease.',
      projectId: 'orchestrator-sessions',
      parentItemId: owner ? resolveMissionProjectParent(owner, context, getWorkItem) : undefined,
      ...(Object.keys(context).length > 0 ? { context } : {}),
      metadata: { mission_id: normalizedMissionId, kind: 'mission_ownership' },
    });
  } catch (error) {
    const winner = getWorkItem(itemId);
    if (error instanceof WorkCoordinationError && error.code === 'idempotency_conflict' && winner)
      return winner;
    throw error;
  }
}

/**
 * D1: the parent for a mission task WorkItem — the mission ownership item,
 * created on first use with the task's tenant scope. Returns undefined (the
 * task stays top-level, with a warning) when the ownership item is in another
 * tenant scope or cannot be created; dispatch never fails on the parent link.
 */
export function resolveMissionTaskParentItemId(
  missionId: string,
  taskContext: WorkItemContext | undefined
): string | undefined {
  try {
    const owner = ensureMissionOwnershipWorkItem(missionId, {
      tenant_slug: taskContext?.tenant_slug,
      organization_id: taskContext?.organization_id,
    });
    if (sharesWorkItemTenantScope(owner.context, taskContext)) return owner.item_id;
    logger.warn(
      `mission task WorkItem left without a parent — the mission ownership item is in another tenant scope | reconcile the ownership item's context, then run work_coordination migrate-parents --apply | mission=${missionId} owner_tenant=${owner.context?.tenant_slug ?? '-'} task_tenant=${taskContext?.tenant_slug ?? '-'}`
    );
  } catch (error) {
    logger.warn(
      `mission task WorkItem left without a parent — the mission ownership item could not be ensured | run work_coordination migrate-parents --apply once the store is healthy | mission=${missionId} error=${error instanceof Error ? error.message : String(error)}`
    );
  }
  return undefined;
}

export interface MissionTaskParentMigrationResult {
  /** Items whose parent was set by this run (apply only). */
  migrated: string[];
  ownership_scope_repairs?: string[];
  ownership_scope_holds?: Array<{
    item_id: string;
    reason: 'active_execution' | 'scope_conflict';
  }>;
  /** Items that would be linked (dry run) — zero after a complete apply. */
  remaining: string[];
  /** Items that cannot be linked yet, with the reason. */
  skipped: Array<{ item_id: string; reason: 'no_ownership_item' | 'scope_mismatch' }>;
}

/**
 * Backfill for WorkItems created before D1: an item whose typed context names
 * a mission task (`mission_id` + `task_id`) and that has no parent gets the
 * mission ownership item as parent when that item exists and shares its
 * tenant scope. Dry run by default; `apply` writes. Idempotent: linked items
 * are never revisited.
 */
export function migrateMissionTaskWorkItemParents(
  options: { apply?: boolean; rootDir?: string } = {}
): MissionTaskParentMigrationResult {
  const result: MissionTaskParentMigrationResult = { migrated: [], remaining: [], skipped: [] };
  const read = { rootDir: options.rootDir };
  const items = listWorkItems({}, read);
  const alreadyParent = new Set(items.map((item) => item.parent_item_id));
  const byId = new Map(items.map((item) => [item.item_id, item]));
  const repairedScopes = new Map<string, WorkItemContext>();
  // The Mission resolver is tied to the canonical repository, never to an alternate store.
  if (!options.rootDir) {
    for (const item of items) {
      const missionId = item.metadata?.mission_id;
      if (
        typeof missionId !== 'string' ||
        item.item_id !== deriveMissionOwnershipItemId(missionId) ||
        item.project_id !== 'orchestrator-sessions' ||
        item.metadata?.kind !== 'mission_ownership'
      )
        continue;
      const owner = tryResolveOwnerScope({ kind: 'mission', id: missionId });
      if (!owner) continue;
      const tenant = owner.tenant === 'shared' ? undefined : owner.tenant;
      const prior = item.context;
      if (
        (prior?.tenant_slug && prior.tenant_slug !== tenant) ||
        (prior?.organization_id && prior.organization_id !== owner.organization_id) ||
        (prior?.project_id &&
          prior.project_id !== item.project_id &&
          prior.project_id !== owner.project_id) ||
        (prior?.mission_id && prior.mission_id !== missionId) ||
        (prior?.tenant_slug !== tenant && alreadyParent.has(item.item_id))
      ) {
        (result.ownership_scope_holds ??= []).push({
          item_id: item.item_id,
          reason: 'scope_conflict',
        });
        continue;
      }
      const context = {
        ...prior,
        ...(tenant ? { tenant_slug: tenant } : {}),
        ...(owner.organization_id ? { organization_id: owner.organization_id } : {}),
        ...(owner.project_id ? { project_id: owner.project_id, mission_id: missionId } : {}),
      };
      const preferredParent = owner.project_id && (
        !item.parent_item_id || item.parent_item_id === projectWorkRootId(owner.project_id)
      ) ? resolveMissionProjectParent(owner, context, (id) => byId.get(id)) : undefined;
      const parentItemId = preferredParent !== item.parent_item_id ? preferredParent : undefined;
      if (
        !parentItemId &&
        prior?.tenant_slug === context.tenant_slug &&
        prior?.organization_id === context.organization_id &&
        prior?.project_id === context.project_id &&
        prior?.mission_id === context.mission_id
      )
        continue;
      if (
        item.lease_id ||
        item.current_attempt_id ||
        item.status === 'in_progress' ||
        workEffectOwnership(item)?.state === 'held'
      ) {
        (result.ownership_scope_holds ??= []).push({
          item_id: item.item_id,
          reason: 'active_execution',
        });
        continue;
      }
      if (options.apply)
        updateWorkItem({ itemId: item.item_id, expectedVersion: item.version, context, parentItemId });
      repairedScopes.set(item.item_id, context);
    }
  }
  if (repairedScopes.size) result.ownership_scope_repairs = [...repairedScopes.keys()];
  for (const item of items) {
    const missionId = item.context?.mission_id;
    if (!missionId || !item.context?.task_id || item.parent_item_id) continue;
    const parentId = deriveMissionOwnershipItemId(missionId);
    if (parentId === item.item_id) continue;
    const parent = getWorkItem(parentId, read);
    if (!parent) {
      result.skipped.push({ item_id: item.item_id, reason: 'no_ownership_item' });
      continue;
    }
    if (!sharesWorkItemTenantScope(repairedScopes.get(parentId) ?? parent.context, item.context)) {
      result.skipped.push({ item_id: item.item_id, reason: 'scope_mismatch' });
      continue;
    }
    if (!options.apply) {
      result.remaining.push(item.item_id);
      continue;
    }
    updateWorkItem({
      itemId: item.item_id,
      expectedVersion: item.version,
      parentItemId: parentId,
      ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    });
    result.migrated.push(item.item_id);
  }
  return result;
}
