import { coordinationRootOverride } from './work-coordination-ledger.js';
import { assertProjectWorkResource } from './project-work-resources.js';
import { isWithinProjectSchedule } from '../project/project-plan.js';
import { loadProjectRecord } from '../project/project-registry.js';
import { WorkCoordinationError } from './work-coordination-error.js';
import type { WorkItem, WorkLease } from './work-coordination-types.js';
import { workEffectOwnership } from './work-effect-ownership.js';
import { isWorkLeaseLive } from './work-item-lease.js';

/** Called while the coordination ledger's mutation fence covers the new claim. */
export function assertProjectWorkCapacity(
  item: WorkItem,
  items: () => readonly WorkItem[],
  readLeases: () => WorkLease[],
  handoffRecipient?: string,
  /** `complete` settles work already in flight: it frees a slot, so parallelism is not re-checked. */
  purpose: 'acquire' | 'complete' = 'acquire'
): void {
  if (
    item.context?.work_shape === 'service_operation' ||
    item.context?.project_id !== item.project_id ||
    !/^PRJ-/u.test(item.project_id)
  )
    return;
  const sameScope = (candidate: WorkItem) =>
    candidate.project_id === item.project_id &&
    candidate.context?.project_id === item.context?.project_id &&
    candidate.context?.tenant_slug === item.context?.tenant_slug &&
    candidate.context?.organization_id === item.context?.organization_id;
  const project = loadProjectRecord(item.project_id, {
    rootDir: coordinationRootOverride ?? undefined,
  });
  if (!project?.plan) return;
  if (
    project.project_id !== item.context.project_id ||
    project.tenant_slug !== item.context.tenant_slug ||
    project.organization_id !== item.context.organization_id
  )
    throw new WorkCoordinationError(
      'validation_error',
      'Project work capacity scope is unavailable.',
      { item_id: item.item_id, project_work_constraint: 'scope' }
    );
  const now = Date.now();
  if (project.status !== 'active' || !isWithinProjectSchedule(project.plan, new Date(now)))
    throw new WorkCoordinationError(
      'validation_error',
      'Project work requires an active Project within its approved schedule.',
      { item_id: item.item_id, project_work_constraint: 'schedule' }
    );
  assertProjectWorkResource(item, project.plan.resources, handoffRecipient);
  if (purpose === 'complete') return;
  const active = new Set(
    readLeases()
      .filter((lease) => isWorkLeaseLive(lease, now))
      .map((lease) => lease.item_id)
  );
  const occupied = items().filter(
    (candidate) =>
      candidate.item_id !== item.item_id &&
      sameScope(candidate) &&
      candidate.context?.work_shape !== 'service_operation' &&
      (active.has(candidate.item_id) || workEffectOwnership(candidate)?.state === 'held')
  ).length;
  if (occupied >= project.plan.resources.max_parallel)
    throw new WorkCoordinationError('lease_conflict', 'Project concurrent work limit reached.', {
      item_id: item.item_id,
      project_work_constraint: 'parallelism',
      max_parallel: project.plan.resources.max_parallel,
    });
}

/** Completion settles work already in flight: schedule and assignee still apply, parallelism does not. */
export function assertProjectWorkCompletion(
  item: WorkItem,
  items: () => readonly WorkItem[],
  readLeases: () => WorkLease[]
): void {
  assertProjectWorkCapacity(item, items, readLeases, undefined, 'complete');
}
