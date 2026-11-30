import * as ownerScope from '../governance/owner-scope.js';
import * as missionStateReader from './mission-state-reader.js';
import type { MissionState } from './mission-types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimWorkItem,
  clearWorkCoordinationNamespace,
  clearWorkCoordinationStore,
  createWorkItem,
  getWorkItem,
  listWorkItems,
  releaseWorkItem,
  setWorkCoordinationNamespace,
} from '../workforce/work-coordination.js';
import {
  deriveMissionOwnershipItemId,
  ensureMissionOwnershipWorkItem,
  migrateMissionTaskWorkItemParents,
  resolveMissionTaskParentItemId,
} from './mission-ownership-item.js';
import { buildWorkGraph } from '../workforce/work-graph.js';
import { deriveMissionOwnershipItemId as fromOrchestratorSession } from './orchestrator-session.js';

beforeEach(() => {
  setWorkCoordinationNamespace('mission-ownership-item-test');
  clearWorkCoordinationStore();
});

afterEach(() => {
  clearWorkCoordinationStore();
  clearWorkCoordinationNamespace();
});

function taskItem(itemId: string, missionId: string, extra: Record<string, unknown> = {}) {
  return createWorkItem({
    itemId,
    title: itemId,
    description: itemId,
    context: { mission_id: missionId, task_id: itemId, ...(extra.context as object) },
  });
}

describe('mission ownership item as the mission Issue (D1)', () => {
  it('keeps one id derivation for orchestrator sessions and task parents', () => {
    expect(fromOrchestratorSession('msn-a')).toBe('mission-ownership:MSN-A');
    expect(deriveMissionOwnershipItemId('msn-a')).toBe('mission-ownership:MSN-A');
  });

  it('creates the ownership item once, top-level, with the first task scope', () => {
    const first = ensureMissionOwnershipWorkItem('msn-a', { tenant_slug: 'tenant-a' });
    expect(first).toMatchObject({
      item_id: 'mission-ownership:MSN-A',
      context: { tenant_slug: 'tenant-a' },
      metadata: { mission_id: 'MSN-A', kind: 'mission_ownership' },
    });
    expect(first.parent_item_id).toBeUndefined();
    const again = ensureMissionOwnershipWorkItem('MSN-A', { tenant_slug: 'tenant-b' });
    expect(again.version).toBe(first.version);
    expect(again.context?.tenant_slug).toBe('tenant-a');
  });

  it('binds an ownership item created before its tasks to the registered Mission scope', () => {
    const resolve = vi.spyOn(ownerScope, 'tryResolveOwnerScope').mockReturnValue({
      owner: { kind: 'mission', id: 'MSN-SCOPED' },
      dir: '/mission',
      tier: 'confidential',
      tenant: 'tenant-a',
      organization_id: 'organization-a',
      project_id: 'PRJ-OWNERSHIP',
    });
    try {
      const root = createWorkItem({
        itemId: 'project-root:PRJ-OWNERSHIP',
        sourceRef: 'project-root:PRJ-OWNERSHIP',
        title: 'Project ownership',
        description: 'Project ownership',
        projectId: 'PRJ-OWNERSHIP',
        context: {
          project_id: 'PRJ-OWNERSHIP',
          work_shape: 'solution_project',
          tenant_slug: 'tenant-a',
          organization_id: 'organization-a',
        },
      });
      const owner = ensureMissionOwnershipWorkItem('MSN-SCOPED');
      expect(owner.parent_item_id).toBe(root.item_id);
      const items = listWorkItems({ projectId: 'PRJ-OWNERSHIP' });
      expect(items).toContainEqual(owner);
      const graph = buildWorkGraph(items, 'PRJ-OWNERSHIP');
      expect(graph.nodes).toContainEqual(expect.objectContaining({
        item_id: owner.item_id,
        project_id: 'PRJ-OWNERSHIP',
        parent_item_id: root.item_id,
      }));
      expect(graph.ready_item_ids).not.toContain(owner.item_id);
      expect(owner.context).toMatchObject({
        project_id: 'PRJ-OWNERSHIP',
        mission_id: 'MSN-SCOPED',
        tenant_slug: 'tenant-a',
        organization_id: 'organization-a',
      });
      expect(
        resolveMissionTaskParentItemId('MSN-SCOPED', {
          mission_id: 'MSN-SCOPED',
          task_id: 'task',
          tenant_slug: 'tenant-a',
          organization_id: 'organization-a',
        })
      ).toBe(owner.item_id);

      const phase = createWorkItem({
        itemId: 'project-phase:PRJ-OWNERSHIP:PHASE-DESIGN',
        sourceRef: 'project-phase:PRJ-OWNERSHIP:PHASE-DESIGN',
        title: 'Design Phase',
        description: 'Design Phase',
        projectId: root.project_id,
        parentItemId: root.item_id,
        context: root.context,
      });
      const state = {
        mission_id: 'MSN-SCOPED',
        tier: 'confidential',
        tenant_slug: 'tenant-a',
        organization_id: 'organization-a',
        relationships: {
          project: { project_id: root.project_id },
          track: { track_id: 'PHASE-DESIGN' },
        },
      } as MissionState;
      const readState = vi.spyOn(missionStateReader, 'loadMissionStateAtPath').mockReturnValue(state);
      try {
        expect(migrateMissionTaskWorkItemParents().ownership_scope_repairs).toContain(owner.item_id);
        expect(getWorkItem(owner.item_id)?.parent_item_id).toBe(root.item_id);
        migrateMissionTaskWorkItemParents({ apply: true });
        expect(getWorkItem(owner.item_id)?.parent_item_id).toBe(phase.item_id);
        expect(migrateMissionTaskWorkItemParents().ownership_scope_repairs).toBeUndefined();
        readState.mockReturnValue({ ...state, mission_id: 'MSN-PHASE' });
        expect(ensureMissionOwnershipWorkItem('MSN-PHASE').parent_item_id).toBe(phase.item_id);
      } finally {
        readState.mockRestore();
      }
    } finally {
      resolve.mockRestore();
    }
  });

  it('resolves the parent for a task in the same scope and leaves a cross-tenant task top-level', () => {
    expect(resolveMissionTaskParentItemId('MSN-B', { mission_id: 'MSN-B', task_id: 'T1' })).toBe(
      'mission-ownership:MSN-B'
    );
    expect(
      resolveMissionTaskParentItemId('MSN-B', {
        mission_id: 'MSN-B',
        task_id: 'T2',
        tenant_slug: 'tenant-a',
      })
    ).toBeUndefined();
  });
});

describe('migrateMissionTaskWorkItemParents', () => {
  it('repairs an unbound ownership item before linking its scoped child', () => {
    const resolve = vi.spyOn(ownerScope, 'tryResolveOwnerScope').mockReturnValue(null);
    try {
      const owner = ensureMissionOwnershipWorkItem('MSN-OLD');
      taskItem('tenant-task', 'MSN-OLD', {
        context: { tenant_slug: 'tenant-a', organization_id: 'organization-a' },
      });
      resolve.mockReturnValue({
        owner: { kind: 'mission', id: 'MSN-OLD' },
        dir: '/mission',
        tier: 'confidential',
        tenant: 'tenant-a',
        organization_id: 'organization-a',
      });
      expect(migrateMissionTaskWorkItemParents()).toMatchObject({
        ownership_scope_repairs: [owner.item_id],
        remaining: ['tenant-task'],
        migrated: [],
      });
      expect(getWorkItem(owner.item_id)?.context?.tenant_slug).toBeUndefined();
      expect(migrateMissionTaskWorkItemParents({ apply: true }).migrated).toEqual(['tenant-task']);
      expect(getWorkItem('tenant-task')?.parent_item_id).toBe(owner.item_id);
      expect(migrateMissionTaskWorkItemParents({ apply: true }).ownership_scope_repairs).toBeUndefined();
    } finally {
      resolve.mockRestore();
    }
  });

  it('adds an existing scoped Mission and its child to the Project hierarchy', () => {
    const resolve = vi.spyOn(ownerScope, 'tryResolveOwnerScope').mockReturnValue(null);
    const projectId = 'PRJ-MIGRATE';
    const scope = { tenant_slug: 'tenant-a', organization_id: 'organization-a' };
    try {
      const owner = ensureMissionOwnershipWorkItem('MSN-LINKED', scope);
      const child = createWorkItem({
        title: 'Existing task',
        description: 'Existing task',
        projectId,
        parentItemId: owner.item_id,
        context: { ...scope, project_id: projectId, mission_id: 'MSN-LINKED', task_id: 'task' },
      });
      const root = createWorkItem({
        itemId: 'project-root:' + projectId,
        sourceRef: 'project-root:' + projectId,
        title: 'Project root',
        description: 'Project root',
        projectId,
        context: { ...scope, project_id: projectId, work_shape: 'solution_project' },
      });
      resolve.mockReturnValue({
        owner: { kind: 'mission', id: 'MSN-LINKED' },
        dir: '/mission',
        tier: 'confidential',
        tenant: scope.tenant_slug,
        organization_id: scope.organization_id,
        project_id: projectId,
      });
      const { lease } = claimWorkItem({
        itemId: owner.item_id,
        actorPeerId: 'migration-test',
        purpose: 'steer Mission',
      });
      expect(migrateMissionTaskWorkItemParents({ apply: true }).ownership_scope_holds).toEqual([
        { item_id: owner.item_id, reason: 'active_execution' },
      ]);
      expect(getWorkItem(owner.item_id)?.parent_item_id).toBeUndefined();
      releaseWorkItem({ itemId: owner.item_id, leaseId: lease.lease_id, actorPeerId: 'migration-test' });
      expect(migrateMissionTaskWorkItemParents({ apply: true }).ownership_scope_repairs).toEqual([owner.item_id]);
      expect(getWorkItem(owner.item_id)).toMatchObject({
        parent_item_id: root.item_id,
        context: { project_id: projectId, mission_id: 'MSN-LINKED' },
      });
      expect(getWorkItem(child.item_id)?.parent_item_id).toBe(owner.item_id);
      expect(migrateMissionTaskWorkItemParents({ apply: true }).ownership_scope_repairs).toBeUndefined();
    } finally {
      resolve.mockRestore();
    }
  });

  it('backfills mission task items: dry run first, apply writes, then idempotent', () => {
    ensureMissionOwnershipWorkItem('MSN-M');
    taskItem('t1', 'MSN-M');
    taskItem('t2', 'MSN-M');
    taskItem('t-no-owner', 'MSN-NONE');
    taskItem('t-tenant', 'MSN-M', { context: { tenant_slug: 'tenant-a' } });
    createWorkItem({
      itemId: 'issue-level',
      title: 'discussion outcome',
      description: 'mission-scoped Issue without a task',
      context: { mission_id: 'MSN-M' },
    });

    const dry = migrateMissionTaskWorkItemParents();
    expect(dry.migrated).toEqual([]);
    expect([...dry.remaining].sort()).toEqual(['t1', 't2']);
    expect(dry.skipped).toEqual(
      expect.arrayContaining([
        { item_id: 't-no-owner', reason: 'no_ownership_item' },
        { item_id: 't-tenant', reason: 'scope_mismatch' },
      ])
    );
    expect(getWorkItem('t1')?.parent_item_id).toBeUndefined();

    const applied = migrateMissionTaskWorkItemParents({ apply: true });
    expect([...applied.migrated].sort()).toEqual(['t1', 't2']);
    expect(getWorkItem('t1')?.parent_item_id).toBe('mission-ownership:MSN-M');
    expect(getWorkItem('issue-level')?.parent_item_id).toBeUndefined();
    expect(
      listWorkItems({ parentItemId: 'mission-ownership:MSN-M' })
        .map((item) => item.item_id)
        .sort()
    ).toEqual(['t1', 't2']);

    const rerun = migrateMissionTaskWorkItemParents({ apply: true });
    expect(rerun.migrated).toEqual([]);
    expect(rerun.remaining).toEqual([]);
  });
});
