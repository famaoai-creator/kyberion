import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The supersede proof (approval store) is exercised in mission-task-supersede.test.ts;
// here a task named `*-proven` stands for a superseded task the mission proves.
vi.mock('../mission/mission-task-supersede-proof.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../mission/mission-task-supersede-proof.js')>();
  return {
    ...actual,
    isSupersedeProvenForGate: (missionId: string, taskId: string, reader: string) =>
      taskId.endsWith('-proven') || actual.isSupersedeProvenForGate(missionId, taskId, reader),
    isSupersedeProven: (missionId: string, task: { task_id?: unknown; superseded?: unknown }) =>
      String(task.task_id).endsWith('-proven') || actual.isSupersedeProven(missionId, task),
  };
});
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import {
  clearWorkCoordinationNamespace,
  clearWorkCoordinationStore,
  createWorkItem,
  setWorkCoordinationNamespace,
} from './work-coordination.js';
import {
  projectWorkGraphToNextTasks,
  readCanonicalWorkGraph,
  readCanonicalWorkGraphTasks,
} from './work-graph-projection.js';
import { pathResolver, safeExistsSync, safeReadFile, safeRmSync, safeWriteFile } from '../index.js';
import { writeMissionNextTasks } from '../mission/mission-lifecycle-completion.js';

const missionPath = pathResolver.sharedTmp('work-graph-projection-test');
const alternateRoot = pathResolver.sharedTmp('work-graph-projection-root-test');

beforeEach(() => {
  setWorkCoordinationNamespace('work-graph-projection-test');
  clearWorkCoordinationStore();
  safeRmSync(missionPath, { recursive: true, force: true });
  safeRmSync(alternateRoot, { recursive: true, force: true });
});

afterEach(() => {
  clearWorkCoordinationStore();
  clearWorkCoordinationNamespace();
  safeRmSync(missionPath, { recursive: true, force: true });
  safeRmSync(alternateRoot, { recursive: true, force: true });
});

describe('work graph projection', () => {
  it('reads canonical WorkItems even when NEXT_TASKS is absent or stale', () => {
    const item = createWorkItem({
      itemId: 'canonical-read-item',
      title: 'Canonical state',
      description: 'Canonical state description.',
      projectId: 'PRJ-PROJECTION',
      status: 'ready',
      context: { project_id: 'PRJ-PROJECTION', task_id: 'canonical-read' },
    });
    const canonical = readCanonicalWorkGraph('PRJ-PROJECTION');
    expect(canonical.items.map((entry) => entry.item_id)).toEqual([item.item_id]);
    expect(canonical.graph.ready_item_ids).toEqual([item.item_id]);
    expect(safeExistsSync(nodePath.join(missionPath, 'NEXT_TASKS.json'))).toBe(false);
  });

  it('keeps a successor waiting when its declared acceptance has no canonical receipt', () => {
    const projectId = 'PRJ-PROJECTION-RECEIPT';
    const predecessor = createWorkItem({
      title: 'Produce result',
      description: 'Produce result',
      projectId,
      status: 'done',
    });
    const successor = createWorkItem({
      title: 'Use result',
      description: 'Use result',
      projectId,
      status: 'ready',
      dependsOn: [
        {
          predecessor_item_id: predecessor.item_id,
          condition: 'accepted',
          handoff: {
            acceptance_ref: 'receipt:missing',
            evidence_refs: ['artifact:proof'],
            accepted_artifact_refs: ['artifact:result'],
          },
        },
      ],
    });
    const { graph } = readCanonicalWorkGraph(projectId);
    expect(graph.ready_item_ids).not.toContain(successor.item_id);
    expect(graph.blocked_item_ids).toContain(successor.item_id);
    expect(graph.valid).toBe(true);
  });

  it('projects only the requested nodes for a targeted dependency check', () => {
    const projectId = 'PRJ-SELECTED';
    const source = createWorkItem({ title: 'Prepare', description: 'Prepare', projectId });
    const dependent = createWorkItem({
      title: 'Use output',
      description: 'Use output',
      projectId,
      dependsOn: [{ predecessor_item_id: source.item_id, condition: 'accepted' }],
    });
    createWorkItem({ title: 'Unrelated work', description: 'Unrelated work', projectId });
    const view = readCanonicalWorkGraph(projectId, { itemIds: [source.item_id, dependent.item_id] });
    expect(view.items.map((item) => item.item_id).sort()).toEqual(
      [source.item_id, dependent.item_id].sort()
    );
    expect(view.graph.edges[0]).toMatchObject({
      from_item_id: source.item_id,
      to_item_id: dependent.item_id,
      waiting_reason: 'predecessor_incomplete',
    });
  });

  it('projects an item archived by supersede-task as superseded, a plain archived one as completed', () => {
    createWorkItem({
      itemId: 'superseded-item',
      title: 'Replaced task',
      description: 'Replaced task.',
      projectId: 'PRJ-SUPERSEDE',
      status: 'archived',
      context: { project_id: 'PRJ-SUPERSEDE', task_id: 'task-old' },
      metadata: {
        superseded_by: 'task-new',
        superseded: { by_task_id: 'task-new', at: '2026-10-26T00:00:00.000Z' },
      },
    });
    createWorkItem({
      itemId: 'archived-item',
      title: 'Archived task',
      description: 'Archived task.',
      projectId: 'PRJ-SUPERSEDE',
      status: 'archived',
      context: { project_id: 'PRJ-SUPERSEDE', task_id: 'task-archived' },
    });
    const tasks = readCanonicalWorkGraphTasks('PRJ-SUPERSEDE');
    expect(tasks.find((task) => task.task_id === 'task-old')).toMatchObject({
      status: 'superseded',
      superseded: { by_task_id: 'task-new' },
    });
    expect(tasks.find((task) => task.task_id === 'task-archived')?.status).toBe('completed');
  });

  it('keeps canonical reads tenant-scoped when project IDs overlap', () => {
    const tenantA = createWorkItem({
      itemId: 'canonical-tenant-a',
      title: 'Tenant A task',
      description: 'Tenant A task description.',
      projectId: 'PRJ-SHARED-ID',
      context: { project_id: 'PRJ-SHARED-ID', tenant_slug: 'tenant-a', task_id: 'task-a' },
    });
    createWorkItem({
      itemId: 'canonical-tenant-b',
      title: 'Tenant B task',
      description: 'Tenant B task description.',
      projectId: 'PRJ-SHARED-ID',
      context: { project_id: 'PRJ-SHARED-ID', tenant_slug: 'tenant-b', task_id: 'task-b' },
    });

    const canonical = readCanonicalWorkGraph('PRJ-SHARED-ID', { tenantSlug: 'tenant-a' });
    expect(canonical.items.map((entry) => entry.item_id)).toEqual([tenantA.item_id]);
  });

  it('reads canonical WorkItems from the requested checkout root', () => {
    const item = createWorkItem({
      itemId: 'canonical-root-override',
      title: 'Checkout-local work item',
      description: 'Project views use the same checkout as project state.',
      projectId: 'PRJ-ROOT-OVERRIDE',
      context: { project_id: 'PRJ-ROOT-OVERRIDE', task_id: 'root-override' },
      rootDir: alternateRoot,
    });

    expect(
      readCanonicalWorkGraph('PRJ-ROOT-OVERRIDE', { rootDir: alternateRoot }).items.map(
        (entry) => entry.item_id
      )
    ).toEqual([item.item_id]);
    expect(readCanonicalWorkGraph('PRJ-ROOT-OVERRIDE').items).toEqual([]);
  });

  it('regenerates NEXT_TASKS from canonical WorkItems after the projection is deleted', () => {
    const item = createWorkItem({
      itemId: 'canonical-regeneration-item',
      title: 'Regenerate projection',
      description: 'Regenerate the compatibility projection from canonical state.',
      projectId: 'PRJ-PROJECTION',
      status: 'ready',
      context: { project_id: 'PRJ-PROJECTION', task_id: 'regenerate-projection' },
    });
    const first = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(first.applied).toBe(true);
    safeRmSync(nodePath.join(missionPath, 'NEXT_TASKS.json'));
    expect(safeExistsSync(nodePath.join(missionPath, 'NEXT_TASKS.json'))).toBe(false);

    const regenerated = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(regenerated.applied).toBe(true);
    expect(
      JSON.parse(String(safeReadFile(regenerated.next_tasks_path, { encoding: 'utf8' })))
    ).toEqual([
      expect.objectContaining({
        task_id: 'regenerate-projection',
        work_item_id: item.item_id,
        origin: 'canonical_work_graph',
      }),
    ]);
  });

  it('applies through the leased board writer, refusing drift found under the lease', () => {
    createWorkItem({
      itemId: 'projection-writer-item',
      title: 'Projected work',
      description: 'Work projected from canonical state.',
      projectId: 'PRJ-PROJECTION',
      status: 'ready',
      context: { project_id: 'PRJ-PROJECTION', task_id: 'projected-task' },
    });
    const superseded = {
      by_task_id: 'projected-task',
      at: '2026-10-30T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    };
    writeMissionNextTasks(
      missionPath,
      [{ task_id: 'replaced-task', status: 'superseded', superseded }],
      { allowSupersede: true }
    );
    // A superseded entry the projection does not know is stale drift, so the
    // apply is refused; it is checked again on the board read under the lease.
    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(result.applied).toBe(false);
    safeWriteFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), '[]\n');
    const applied = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(applied.applied).toBe(true);
    const records = String(
      safeReadFile(nodePath.join(missionPath, 'coordination', 'provisioned-entries.jsonl'), {
        encoding: 'utf8',
      })
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { target_path: string; phase: string });
    expect(
      records.filter(
        (record) => record.target_path === 'NEXT_TASKS.json' && record.phase === 'verified'
      ).length
    ).toBeGreaterThanOrEqual(2);
  });

  it('rebuilds a board keeping a proven supersede and dropping an unproven one', () => {
    const supersededItem = (taskId: string) =>
      createWorkItem({
        itemId: `item-${taskId}`,
        title: 'Replaced task',
        description: 'Replaced task.',
        projectId: 'PRJ-PROJECTION',
        status: 'archived',
        context: { project_id: 'PRJ-PROJECTION', task_id: taskId },
        metadata: {
          superseded_by: 'task-new',
          superseded: { by_task_id: 'task-new', at: '2026-10-30T00:00:00.000Z' },
        },
      });
    supersededItem('task-old-proven');
    supersededItem('task-old-unproven');
    createWorkItem({
      itemId: 'item-task-new',
      title: 'Replacement',
      description: 'Replacement task.',
      projectId: 'PRJ-PROJECTION',
      status: 'ready',
      context: { project_id: 'PRJ-PROJECTION', task_id: 'task-new' },
    });
    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(result.applied).toBe(true);
    const board = JSON.parse(
      String(safeReadFile(result.next_tasks_path, { encoding: 'utf8' }))
    ) as Array<Record<string, unknown>>;
    const byId = new Map(board.map((task) => [task.task_id, task]));
    expect(byId.get('task-old-proven')).toMatchObject({
      status: 'superseded',
      superseded: { by_task_id: 'task-new' },
    });
    expect(byId.get('task-old-unproven')?.status).toBe('planned');
    expect(byId.get('task-old-unproven')).not.toHaveProperty('superseded');
  });

  it('projects canonical WorkItems and reports drift without applying by default', () => {
    const completed = createWorkItem({
      itemId: 'projection-item-a',
      title: 'Prepare artifact',
      description: 'Prepare the artifact.',
      projectId: 'PRJ-PROJECTION',
      status: 'done',
      context: {
        project_id: 'PRJ-PROJECTION',
        task_id: 'task-a',
        work_shape: 'improvement_experiment',
      },
      metadata: { team_role: 'implementer', acceptance_criteria: ['artifact exists'] },
    });
    createWorkItem({
      itemId: 'projection-item-b',
      title: 'Review artifact',
      description: 'Review the artifact.',
      projectId: 'PRJ-PROJECTION',
      dependencies: [completed.item_id],
      context: {
        project_id: 'PRJ-PROJECTION',
        task_id: 'task-b',
        work_shape: 'improvement_experiment',
      },
      metadata: { team_role: 'reviewer', review_target: 'task-a', deliverable: 'REVIEW-task-a.md' },
    });

    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
    });

    expect(result.applied).toBe(false);
    expect(result.graph_valid).toBe(true);
    expect(result.drift.map((entry) => entry.task_id)).toEqual(['task-a', 'task-b']);
    expect(result.projected_tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ task_id: 'task-a', status: 'completed' }),
        expect.objectContaining({ task_id: 'task-b', dependencies: [completed.item_id] }),
      ])
    );
  });

  it('fails closed on stale projection entries instead of applying over legacy tasks', () => {
    createWorkItem({
      itemId: 'projection-item',
      title: 'Canonical task',
      description: 'Canonical description.',
      projectId: 'PRJ-PROJECTION',
      context: { project_id: 'PRJ-PROJECTION', task_id: 'canonical-task' },
    });
    const first = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(first.applied).toBe(true);

    const current = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    current.push({ task_id: 'legacy-task', status: 'planned', description: 'Keep me.' });
    safeWriteFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), JSON.stringify(current, null, 2));

    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    const projected = JSON.parse(
      String(safeReadFile(result.next_tasks_path, { encoding: 'utf8' }))
    );
    expect(result.applied).toBe(false);
    expect(result.drift).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ task_id: 'legacy-task', kind: 'stale_projection_entry' }),
      ])
    );
    expect(projected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ task_id: 'canonical-task', origin: 'canonical_work_graph' }),
        expect.objectContaining({ task_id: 'legacy-task', description: 'Keep me.' }),
      ])
    );
  });

  it('updates canonical execution facts without erasing process-template history', () => {
    const item = createWorkItem({
      itemId: 'process-template-item',
      title: 'Canonical process item',
      description: 'Canonical process item description.',
      projectId: 'PRJ-PROJECTION',
      status: 'done',
      context: {
        project_id: 'PRJ-PROJECTION',
        tenant_slug: 'tenant-a',
        task_id: 'process-task',
        work_shape: 'solution_project',
      },
      metadata: { team_role: 'planner', acceptance_criteria: ['artifact exists'] },
    });
    safeWriteFile(
      nodePath.join(missionPath, 'NEXT_TASKS.json'),
      JSON.stringify([
        {
          task_id: 'process-task',
          status: 'planned',
          assigned_to: { role: 'planner' },
          description: 'Template-owned description',
          dependencies: [],
          origin: 'process_template',
          work_item_id: item.item_id,
          context: { project_id: 'PRJ-PROJECTION', task_id: 'process-task' },
          ticket_dispatch: { attempt_count: 2 },
        },
      ])
    );

    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
      apply: true,
    });
    expect(result.applied).toBe(true);
    const projected = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    expect(projected[0]).toMatchObject({
      task_id: 'process-task',
      status: 'completed',
      dependencies: [],
      description: 'Template-owned description',
      ticket_dispatch: { attempt_count: 2 },
    });
  });

  it('projects only the selected Mission task when two Missions share a Project and task ID', () => {
    for (const missionId of ['MSN-PROJECTION', 'MSN-OTHER']) {
      createWorkItem({
        title: missionId,
        description: missionId,
        projectId: 'PRJ-PROJECTION',
        context: { mission_id: missionId, project_id: 'PRJ-PROJECTION', task_id: 'shared-step' },
      });
    }
    const result = projectWorkGraphToNextTasks({
      missionId: 'MSN-PROJECTION',
      projectId: 'PRJ-PROJECTION',
      missionPath,
    });
    expect(result.graph_valid).toBe(true);
    expect(result.projected_tasks).toEqual([
      expect.objectContaining({ task_id: 'shared-step', description: 'MSN-PROJECTION' }),
    ]);
  });

  it('refuses to apply when an existing projection is malformed', () => {
    safeWriteFile(
      nodePath.join(missionPath, 'NEXT_TASKS.json'),
      JSON.stringify([{ description: 'missing task id' }])
    );
    expect(() =>
      projectWorkGraphToNextTasks({
        missionId: 'MSN-PROJECTION',
        projectId: 'PRJ-PROJECTION',
        missionPath,
        apply: true,
      })
    ).toThrow(/missing task_id/);
  });

  it('rejects a symlinked mission path before reading or writing the projection', () => {
    const externalMissionPath = nodePath.join(
      nodePath.dirname(missionPath),
      'work-graph-projection-external'
    );
    fs.mkdirSync(externalMissionPath, { recursive: true });
    safeRmSync(missionPath, { recursive: true, force: true });
    // Tests intentionally use the native symlink primitive to model an
    // attacker replacing the mission directory between discovery and use.
    fs.symlinkSync(externalMissionPath, missionPath, 'dir');
    try {
      expect(() =>
        projectWorkGraphToNextTasks({
          missionId: 'MSN-PROJECTION',
          projectId: 'PRJ-PROJECTION',
          missionPath,
          apply: true,
        })
      ).toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      fs.unlinkSync(missionPath);
      safeRmSync(externalMissionPath, { recursive: true, force: true });
    }
  });
});
