import { describe, expect, it } from 'vitest';
import { assertWorkDependenciesReady, buildWorkGraph } from './work-graph.js';
import type { WorkDependencyHandoff, WorkItem } from './work-coordination-types.js';

function item(
  itemId: string,
  taskId: string,
  status: WorkItem['status'],
  dependencies: string[] = []
): WorkItem {
  return {
    item_id: itemId,
    title: taskId,
    description: taskId,
    status,
    priority: 'normal',
    source: 'local',
    source_ref: `mission:M1:${taskId}`,
    project_id: 'M1',
    labels: [],
    dependencies,
    version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    metadata: { task_id: taskId },
  };
}

describe('work graph projection', () => {
  it('resolves task-id dependencies and exposes ready successors', () => {
    const graph = buildWorkGraph(
      [item('i1', 'prepare', 'done'), item('i2', 'ship', 'ready', ['prepare'])],
      'M1'
    );
    expect(graph.valid).toBe(true);
    expect(graph.edges).toEqual([{ from_item_id: 'i1', to_item_id: 'i2', dependency: 'prepare' }]);
    expect(graph.ready_item_ids).toEqual(['i2']);
  });

  it('keeps parallel Missions with the same task ids independent inside one Project', () => {
    const prepareA = item('prepare-a', 'prepare', 'ready');
    const prepareB = {
      ...item('prepare-b', 'prepare', 'done'),
      source_ref: 'mission:M2:prepare',
    };
    const shipB = {
      ...item('ship-b', 'ship', 'ready', ['prepare']),
      source_ref: 'mission:M2:ship',
    };
    const graph = buildWorkGraph([prepareA, prepareB, shipB], 'M1');
    expect(graph.valid).toBe(true);
    expect(graph.edges).toEqual([
      { from_item_id: 'prepare-b', to_item_id: 'ship-b', dependency: 'prepare' },
    ]);
    expect(graph.ready_item_ids).toContain('ship-b');
    expect(buildWorkGraph([prepareA, shipB], 'M1').ready_item_ids).not.toContain('ship-b');
  });

  it('diagnoses missing and blocked dependencies', () => {
    const graph = buildWorkGraph(
      [item('i1', 'ship', 'ready', ['missing']), item('i2', 'qa', 'ready', ['ship'])],
      'M1'
    );
    expect(graph.valid).toBe(false);
    expect(graph.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['missing_dependency']);
    expect(graph.ready_item_ids).toEqual([]);
    const blocked = buildWorkGraph(
      [item('i1', 'ship', 'blocked'), item('i2', 'qa', 'ready', ['ship'])],
      'M1'
    );
    expect(blocked.blocked_item_ids).toEqual(['i1', 'i2']);
  });

  it('evaluates a dependency chain deeper than the call stack', () => {
    const size = 15_000;
    const items = Array.from({ length: size }, (_, index) =>
      item(
        `i${index}`,
        `task${index}`,
        index < size - 1 ? 'done' : 'ready',
        index > 0 ? [`i${index - 1}`] : []
      )
    );
    const graph = buildWorkGraph(items, 'M1');
    expect(graph.valid).toBe(true);
    expect(graph.edges).toHaveLength(size - 1);
    expect(graph.ready_item_ids).toEqual([`i${size - 1}`]);
  });

  it('blocks a successor when its recorded handoff has not converged or its predecessor reopens', () => {
    const predecessor = item('source', 'prepare', 'done');
    const handoff: WorkDependencyHandoff = {
      acceptance_ref: 'acceptance:1',
      evidence_refs: ['evidence:1'],
      accepted_artifact_refs: ['artifact:1'],
      merge_commit: 'a'.repeat(40),
    };
    const successor = {
      ...item('target', 'ship', 'ready'),
      depends_on: [
        {
          predecessor_item_id: predecessor.item_id,
          condition: 'accepted_and_converged' as const,
          handoff,
        },
      ],
    };
    const waiting = buildWorkGraph([predecessor, successor], 'M1');
    expect(waiting.ready_item_ids).toEqual([]);
    expect(waiting.blocked_item_ids).toEqual(['target']);
    expect(waiting.edges[0]?.waiting_reason).toBe('convergence_missing');
    successor.depends_on[0]!.handoff = { ...handoff, convergence_ref: 'convergence:1' };
    expect(buildWorkGraph([predecessor, successor], 'M1').ready_item_ids).toEqual(['target']);
    const unavailableEvidence = buildWorkGraph([predecessor, successor], 'M1', () => false);
    expect(unavailableEvidence.ready_item_ids).toEqual([]);
    expect(unavailableEvidence.blocked_item_ids).toEqual(['target']);
    expect(unavailableEvidence.edges[0]?.waiting_reason).toBe('evidence_unverified');
    const reverted = buildWorkGraph([{ ...predecessor, status: 'ready' }, successor], 'M1');
    expect(reverted.blocked_item_ids).toEqual(['target']);
    expect(reverted.edges[0]?.waiting_reason).toBe('predecessor_incomplete');
  });

  it('does not unblock a successor from an accepted but superseded predecessor', () => {
    const predecessor = item('source', 'prepare', 'archived');
    const successor: WorkItem = {
      ...item('target', 'ship', 'ready'),
      depends_on: [{
        predecessor_item_id: predecessor.item_id,
        condition: 'accepted',
        handoff: {
          acceptance_ref: 'receipt:1',
          accepted_artifact_refs: ['artifact:1'],
          evidence_refs: ['proof:1'],
        },
      }],
    };
    expect(buildWorkGraph([predecessor, successor], 'M1', () => true).ready_item_ids).toEqual([
      successor.item_id,
    ]);
    predecessor.metadata = { ...predecessor.metadata, superseded_by: 'replacement' };
    const graph = buildWorkGraph([predecessor, successor], 'M1', () => true);
    expect(graph.ready_item_ids).toEqual([]);
    expect(graph.edges[0]?.waiting_reason).toBe('predecessor_incomplete');
  });

  it('reports unavailable dependency evidence as a hold for the specific predecessor', () => {
    const predecessor = item('source', 'prepare', 'done');
    const successor: WorkItem = {
      ...item('target', 'ship', 'ready'),
      depends_on: [{ predecessor_item_id: predecessor.item_id, condition: 'accepted' }],
    };
    expect(() =>
      assertWorkDependenciesReady(successor, () => predecessor, undefined, () => {
        throw new Error('receipt storage unavailable');
      })
    ).toThrow(expect.objectContaining({
      details: { blocked_predecessor_item_id: predecessor.item_id },
    }));
  });

  it('detects dependency cycles', () => {
    const graph = buildWorkGraph(
      [item('i1', 'a', 'ready', ['b']), item('i2', 'b', 'ready', ['a'])],
      'M1'
    );
    expect(graph.diagnostics.some((diagnostic) => diagnostic.code === 'cycle')).toBe(true);
    expect(graph.valid).toBe(false);
  });
});
