import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRole, withExecutionContext } from '../authority.js';
import { getFoundationIo } from '../foundation/io.js';

import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync, safeSymlinkSync, safeWriteFile } from '../secure-io.js';

import {
  claimWorkItem,
  migrateLegacyWorkItemContexts,
  getWorkItem,
  clearWorkCoordinationStore,
  clearWorkCoordinationNamespace,
  createBoard,
  createWorkItem,
  createWorkItemIfAbsent,
  getBoard,
  listBoardItems,
  listBoards,
  listCoordinationEvents,
  listWorkItemAttempts,
  loadWorkBoardCatalogAtPath,
  listWorkItems,
  releaseWorkItem,
  renewWorkItemLease,
  reapExpiredWorkLeases,
  handoffWorkItem,
  importExternalWorkItem,
  setWorkCoordinationNamespace,
  updateWorkItem,
  recordMissionHandoff,
  withWorkItemInventorySnapshot,
} from './work-coordination.js';
import { buildHandoffPacket } from '../mesh/handoff-packet.js';
import { itemsPath } from './work-coordination-ledger.js';

beforeEach(() => {
  setWorkCoordinationNamespace('work-coordination-core-test');
  clearWorkCoordinationStore();
});

afterEach(() => {
  clearWorkCoordinationStore();
  clearWorkCoordinationNamespace();
});

describe('work coordination', () => {
  it('keeps migrated old-record context origins unknown', () => {
    const created = createWorkItem({
      itemId: 'old-origin',
      title: 'Old',
      description: 'Old fixture',
      labels: ['mission:MSN-OLD'],
    });
    const { context_origin: _origin, context: _context, ...legacy } = created;
    safeWriteFile(itemsPath(), JSON.stringify(legacy) + '\n');
    expect(migrateLegacyWorkItemContexts({ apply: true }).migrated).toContain(legacy.item_id);
    const migrated = getWorkItem(legacy.item_id)!;
    expect(migrated.context).toMatchObject({
      project_id: 'default',
      work_shape: 'routine_operation',
    });
    expect(migrated.context_origin).toEqual({});
    const updated = updateWorkItem({
      itemId: legacy.item_id,
      expectedVersion: migrated.version,
      context: { ...migrated.context, work_shape: 'incident_response' },
    });
    expect(updated.context_origin).toEqual({ work_shape: 'explicit' });
  });

  it('replays records written before context provenance existed without inventing it', () => {
    const input = { itemId: 'old-replay', title: 'Old replay', description: 'Same request' };
    const created = createWorkItem(input);
    const { context_origin: _origin, ...legacy } = created;
    safeWriteFile(itemsPath(), JSON.stringify(legacy) + '\n');
    expect(createWorkItemIfAbsent(input).context_origin).toBeUndefined();
  });

  it('distinguishes default context values from explicitly supplied equal values across updates', () => {
    const defaults = createWorkItem({
      itemId: 'context-defaults',
      title: 'Defaults',
      description: 'No supplied context',
    });
    const explicit = createWorkItem({
      itemId: 'context-explicit',
      title: 'Explicit',
      description: 'Explicit values',
      context: { project_id: 'default', work_shape: 'routine_operation' },
    });
    expect(defaults.context).toEqual(explicit.context);
    expect(defaults.context_origin).toEqual({ project_id: 'default', work_shape: 'default' });
    expect(explicit.context_origin).toEqual({ project_id: 'explicit', work_shape: 'explicit' });
    const updated = updateWorkItem({
      itemId: defaults.item_id,
      expectedVersion: defaults.version,
      context: { ...defaults.context, work_shape: 'incident_response' },
    });
    expect(updated.context_origin).toEqual({ project_id: 'default', work_shape: 'explicit' });
    const renamed = updateWorkItem({
      itemId: updated.item_id,
      expectedVersion: updated.version,
      title: 'Renamed',
    });
    expect(renamed.context_origin).toEqual(updated.context_origin);
  });

  it('keeps immutable snapshot reads and callback under caller authority, not the lock sentinel', () => {
    createWorkItem({
      itemId: 'snapshot-authority',
      title: 'Snapshot',
      description: 'Authority-scoped immutable snapshot fixture',
      metadata: { nested: { value: 1 } },
    });
    const observed: string[] = [];
    // The store is read by the streaming JSONL reader through the foundation
    // bridge's range reader. Spy the actual read entrypoint, not the original
    // module's exported binding.
    const io = getFoundationIo();
    const originalOpen = io.openRangeReader;
    if (!originalOpen) throw new Error('foundation range reader not registered');
    const spy = vi.spyOn(io, 'openRangeReader').mockImplementation((filePath) => {
      if (String(filePath).endsWith('/items.jsonl')) {
        observed.push(resolveRole() || 'unknown');
        if (resolveRole() === 'operator_surface') throw new Error('caller_inventory_read_denied');
      }
      return originalOpen.call(io, filePath);
    });
    try {
      withExecutionContext('ecosystem_architect', () =>
        withWorkItemInventorySnapshot((items) => {
          expect(resolveRole()).toBe('ecosystem_architect');
          expect(items.map((item) => item.item_id)).toContain('snapshot-authority');
          expect(Object.isFrozen(items)).toBe(true);
          expect(Object.isFrozen(items[0]?.metadata)).toBe(true);
        })
      );
      expect(observed).toContain('ecosystem_architect');
      expect(() =>
        withExecutionContext('operator_surface', () => withWorkItemInventorySnapshot(() => true))
      ).toThrow('caller_inventory_read_denied');
      expect(observed).not.toContain('infrastructure_sentinel');
    } finally {
      spy.mockRestore();
    }
  });

  it('validates governed display namespaces while preserving arbitrary display labels', () => {
    for (const label of ['mission:', 'team_role:bad role', 'governance:']) {
      expect(() => createWorkItem({ title: 'task', description: 'task', labels: [label] })).toThrow(
        /schema violation/
      );
    }
    expect(
      createWorkItem({
        title: 'task',
        description: 'task',
        labels: ['customer-visible', 'custom:some value'],
      }).labels
    ).toEqual(['customer-visible', 'custom:some value']);
  });

  it('migrates default contexts through the facade, preserves typed values, and is idempotent', () => {
    const legacy = createWorkItem({
      itemId: 'legacy',
      title: 'legacy',
      description: 'legacy',
      labels: ['mission:MSN-LEGACY', 'team_role:reviewer'],
    });
    const typed = createWorkItem({
      itemId: 'typed',
      title: 'typed',
      description: 'typed',
      context: { mission_id: 'MSN-TYPED', task_id: 'TASK-TYPED' },
      metadata: { mission_id: 'MSN-OLD', task_id: 'TASK-OLD', team_role: 'implementer' },
      labels: ['mission:MSN-LABEL', 'team_role:reviewer'],
    });
    expect(migrateLegacyWorkItemContexts()).toMatchObject({ migrated: [], remaining: ['legacy'] });
    expect(getWorkItem(legacy.item_id)?.context?.mission_id).toBeUndefined();
    expect(migrateLegacyWorkItemContexts({ apply: true }).migrated).toEqual(['legacy']);
    expect(getWorkItem(legacy.item_id)).toMatchObject({
      context: { mission_id: 'MSN-LEGACY' },
      metadata: { team_role: 'reviewer' },
    });
    expect(getWorkItem(typed.item_id)).toMatchObject({
      context: { mission_id: 'MSN-TYPED', task_id: 'TASK-TYPED' },
      metadata: { team_role: 'implementer' },
    });
    expect(migrateLegacyWorkItemContexts({ apply: true })).toEqual({
      migrated: [],
      remaining: [],
      migrated_context: 0,
    });
  });

  it('rejects a namespace that can escape the coordination root', () => {
    expect(() => setWorkCoordinationNamespace('../outside')).toThrow(/invalid work coordination/);
  });

  it('rejects a symlinked coordination store leaf', () => {
    const runtimeDir = pathResolver.rootResolve(
      'active/shared/runtime/work-coordination/work-coordination-core-test'
    );
    const target = `${runtimeDir}/items-target.jsonl`;
    const link = `${runtimeDir}/items.jsonl`;
    safeMkdir(runtimeDir, { recursive: true });
    safeWriteFile(target, '');
    safeSymlinkSync(target, link);

    expect(() => listWorkItems()).toThrow('[RESOURCE_PATH_SYMLINK]');
  });

  it('loads board catalogs through the strict schema and regular-file boundary', () => {
    const runtimeDir = pathResolver.rootResolve(
      'active/shared/runtime/work-coordination/work-coordination-core-test'
    );
    const boardPath = path.join(runtimeDir, 'boards.json');
    safeMkdir(runtimeDir, { recursive: true });
    safeWriteFile(
      boardPath,
      JSON.stringify({
        version: '1',
        boards: [
          {
            board_id: 'review-board',
            name: 'Review board',
            type: 'review',
            filters: { status: 'review' },
            sort_by: 'updated_at',
            created_at: '2026-09-03T00:00:00.000Z',
            updated_at: '2026-09-03T00:00:00.000Z',
          },
        ],
      })
    );

    expect(loadWorkBoardCatalogAtPath(boardPath).boards).toHaveLength(1);

    safeWriteFile(boardPath, JSON.stringify({ version: '1', boards: [], unexpected: true }));
    expect(() => listBoards()).toThrow(/Invalid catalog work-board-catalog/);

    safeRmSync(boardPath, { recursive: true, force: true });
    safeMkdir(boardPath, { recursive: true });
    expect(() => loadWorkBoardCatalogAtPath(boardPath)).toThrow(
      '[WORK_BOARD_CATALOG] catalog must be a regular file'
    );
  });

  it('imports typed dependencies and retains their handoff on a legacy re-sync', () => {
    const predecessor = createWorkItem({
      title: 'Produce',
      description: 'Produce',
      projectId: 'PRJ-IMPORT',
      status: 'done',
    });
    const source = {
      source: 'local' as const,
      sourceRef: 'mission:MSN-IMPORT:deliver',
      title: 'Deliver',
      description: 'Deliver',
      projectId: 'PRJ-IMPORT',
      status: 'ready' as const,
    };
    const edge = {
      predecessor_item_id: predecessor.item_id,
      condition: 'accepted' as const,
      handoff: {
        acceptance_ref: 'receipt:example',
        evidence_refs: ['proof:example'],
        accepted_artifact_refs: ['artifact:example'],
      },
    };
    const created = importExternalWorkItem({ ...source, dependsOn: [edge] });
    expect(created.depends_on).toEqual([edge]);
    const updated = importExternalWorkItem({ ...source, dependencies: ['legacy-produce'] });
    expect(updated.item_id).toBe(created.item_id);
    expect(updated.depends_on).toEqual([edge]);
  });

  it('keeps the canonical context chain when an external item is updated', () => {
    const first = importExternalWorkItem({
      source: 'github',
      sourceRef: 'issue-ctx-1',
      title: 'Context-bearing issue',
      description: 'Imported once',
      status: 'backlog',
      projectId: 'PRJ-CTX',
      context: {
        organization_id: 'ORG-CTX',
        tenant_slug: 'tenant-ctx',
        mission_id: 'MSN-CTX',
        project_id: 'PRJ-CTX',
        task_id: 'TASK-CTX',
        work_shape: 'improvement_experiment',
      },
    });

    const updated = importExternalWorkItem({
      source: 'github',
      sourceRef: 'issue-ctx-1',
      title: 'Context-bearing issue updated',
      description: 'Imported twice',
      status: 'ready',
      projectId: 'PRJ-CTX',
    });

    expect(updated.item_id).toBe(first.item_id);
    expect(updated.context).toEqual(first.context);
  });

  it('records mission handoff metadata and coordination event', () => {
    createWorkItem({
      itemId: 'mission-item-1',
      title: 'Mission task',
      description: 'Mission task description',
      projectId: 'M-HANDOFF',
      metadata: { mission_id: 'M-HANDOFF', task_id: 'task-1' },
    });
    const packet = buildHandoffPacket({
      kind: 'mission',
      correlationId: 'handoff-1',
      outgoingSummary: 'Continue mission',
      sourceRef: 'persona:worker',
      targetRef: 'persona:reviewer',
    });
    const updated = recordMissionHandoff({
      missionId: 'M-HANDOFF',
      fromPersona: 'worker',
      toPersona: 'reviewer',
      handoffPacket: packet,
    });
    expect(updated[0].metadata).toMatchObject({
      handoff_status: 'written',
      handoff_to_persona: 'reviewer',
    });
    expect(listCoordinationEvents({ event_type: 'mission_handoff_written' })).toHaveLength(1);
  });

  it('creates and lists work items', () => {
    const item = createWorkItem({
      title: 'Ship coordination kernel',
      description: 'Implement local work item storage and lease control',
      projectId: 'PRJ-1',
      labels: ['coordination', 'core'],
    });

    const items = listWorkItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      item_id: item.item_id,
      title: 'Ship coordination kernel',
      status: 'backlog',
      project_id: 'PRJ-1',
    });
    expect(listCoordinationEvents()).toHaveLength(1);
  });

  it('creates boards and filters items by board definition', () => {
    createBoard({
      boardId: 'project-1',
      name: 'Project 1',
      type: 'project',
      filters: { project_id: 'PRJ-1' },
      sortBy: 'updated_at',
    });
    createBoard({
      boardId: 'personal-todo',
      name: 'Personal TODO',
      type: 'personal',
      filters: { assignee_user_id: 'user-1' },
    });

    const first = createWorkItem({
      title: 'Project item',
      description: 'Belongs to project',
      projectId: 'PRJ-1',
    });
    createWorkItem({
      title: 'Personal item',
      description: 'Belongs to a person',
      projectId: 'PRJ-2',
      assigneeUserId: 'user-1',
    });

    expect(getBoard('project-1')).toMatchObject({ board_id: 'project-1' });
    expect(listBoards()).toHaveLength(2);
    expect(listBoardItems('project-1')).toHaveLength(1);
    expect(listBoardItems('project-1')[0]).toMatchObject({ item_id: first.item_id });
    expect(listBoardItems('personal-todo')).toHaveLength(1);
  });

  it('slugifies board ids from names when boardId is omitted', () => {
    const board = createBoard({
      name: 'Roadmap Review Board',
      type: 'project',
      filters: {},
    });

    expect(board.board_id).toBe('roadmap-review-board');
  });

  it('releases the lease when a block ends the attempt, so the item can be claimed at once', () => {
    const claimFor = (itemId: string, version: number) =>
      claimWorkItem({
        itemId,
        actorPeerId: 'mission-orchestration-worker',
        purpose: 'dispatch',
        expectedVersion: version,
      });
    const held = createWorkItem({ title: 'held task', description: 'waits on a customer' });
    const first = claimFor(held.item_id, held.version);
    const blocked = updateWorkItem({
      itemId: held.item_id,
      expectedVersion: first.item.version,
      status: 'blocked',
      endAttempt: true,
      metadata: { summary: 'Task waits for a customer decision', blocked_reason: 'awaiting' },
    });
    expect(blocked.lease_id).toBeUndefined();
    expect(listWorkItemAttempts(held.item_id)[0]).toMatchObject({ status: 'blocked' });
    // Released at once: the resumed task re-claims without waiting out the TTL.
    expect(claimFor(held.item_id, blocked.version).item.status).toBe('in_progress');

    // A block that does not end the attempt keeps the lease, as before.
    const kept = createWorkItem({ title: 'kept task', description: 'worker still on it' });
    const claimed = claimFor(kept.item_id, kept.version);
    const stillLeased = updateWorkItem({
      itemId: kept.item_id,
      expectedVersion: claimed.item.version,
      status: 'blocked',
    });
    expect(() => claimFor(kept.item_id, stillLeased.version)).toThrowError(/lease/i);
  });

  it('R5: replays an idempotent claim only when the payload hash matches', () => {
    const item = createWorkItem({
      title: 'Payload-bound claim',
      description: 'Replay must carry the same payload hash',
    });
    const claim = (payloadHash?: string) =>
      claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-a',
        purpose: 'implementation',
        idempotencyKey: 'claim-hash-1',
        ...(payloadHash ? { payloadHash } : {}),
      });
    const first = claim('hash-a');
    expect(first.lease.payload_hash).toBe('hash-a');
    expect(claim('hash-a').lease.lease_id).toBe(first.lease.lease_id);
    // Backward compatible: a replay without a hash still matches.
    expect(claim().lease.lease_id).toBe(first.lease.lease_id);
    // Same key, different payload: a typed idempotency conflict, not a busy lease.
    expect(() => claim('hash-b')).toThrowError(/different payload/);
    try {
      claim('hash-b');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('idempotency_conflict');
    }
  });

  it('rejects declared convergence references without authoritative receipts', () => {
    const predecessor = createWorkItem({
      title: 'Prepare',
      description: 'Produce the accepted change',
      projectId: 'PRJ-1',
      status: 'done',
    });
    const edge = {
      predecessor_item_id: predecessor.item_id,
      condition: 'accepted_and_converged' as const,
      handoff: {
        acceptance_ref: 'acceptance:1',
        evidence_refs: ['evidence:1'],
        accepted_artifact_refs: ['artifact:1'],
        merge_commit: 'a'.repeat(40),
      },
    };
    const successor = createWorkItem({
      title: 'Ship',
      description: 'Use the accepted change',
      projectId: 'PRJ-1',
      status: 'ready',
      dependsOn: [edge],
    });
    const claim = () =>
      claimWorkItem({
        itemId: successor.item_id,
        actorPeerId: 'peer-a',
        purpose: 'work',
      });
    expect(() => claim()).toThrow(/awaiting accepted_and_converged/);
    updateWorkItem({
      itemId: successor.item_id,
      dependsOn: [{ ...edge, handoff: { ...edge.handoff, convergence_ref: 'convergence:1' } }],
    });
    expect(() => claim()).toThrow(/awaiting accepted_and_converged/);
    expect(getWorkItem(successor.item_id)?.status).toBe('ready');
  });

  it('rejects typed dependencies that introduce a cycle or point to another Project', () => {
    const first = createWorkItem({ title: 'First', description: 'First', projectId: 'PRJ-1' });
    const second = createWorkItem({
      title: 'Second',
      description: 'Second',
      projectId: 'PRJ-1',
      dependsOn: [{ predecessor_item_id: first.item_id, condition: 'accepted' }],
    });
    expect(() =>
      updateWorkItem({
        itemId: first.item_id,
        dependsOn: [{ predecessor_item_id: second.item_id, condition: 'accepted' }],
      })
    ).toThrow(/cycle/);
    expect(getWorkItem(first.item_id)).toEqual(first);
    expect(() =>
      createWorkItem({
        title: 'Foreign',
        description: 'Foreign',
        projectId: 'PRJ-2',
        dependsOn: [{ predecessor_item_id: first.item_id, condition: 'accepted' }],
      })
    ).toThrow(/crosses Project scope/);
  });

  it('does not renew or complete a running lease when its dependency now requires a verified receipt', () => {
    const item = createWorkItem({ title: 'Publish', description: 'Publish the result' });
    const { lease } = claimWorkItem({
      itemId: item.item_id,
      actorPeerId: 'peer-a',
      purpose: 'work',
    });
    updateWorkItem({
      itemId: item.item_id,
      dependsOn: [{ predecessor_item_id: 'missing-predecessor', condition: 'accepted' }],
    });
    expect(() => renewWorkItemLease({ leaseId: lease.lease_id, actorPeerId: 'peer-a' })).toThrow(
      /awaiting accepted/
    );
    expect(() => updateWorkItem({ itemId: item.item_id, status: 'done' })).toThrow(
      /awaiting accepted/
    );
    const release = (nextStatus: 'done' | 'blocked') =>
      releaseWorkItem({
        itemId: item.item_id,
        leaseId: lease.lease_id,
        actorPeerId: 'peer-a',
        nextStatus,
      });
    expect(() => release('done')).toThrow(/awaiting accepted/);
    expect(getWorkItem(item.item_id)?.lease_id).toBe(lease.lease_id);
    expect(release('blocked').item.status).toBe('blocked');
  });

  it('archives work whose predecessor will never be accepted', () => {
    const waiting = createWorkItem({
      title: 'Follow-up',
      description: 'Waits on abandoned work',
      dependsOn: [{ predecessor_item_id: 'abandoned-predecessor', condition: 'accepted' }],
    });
    expect(updateWorkItem({ itemId: waiting.item_id, status: 'archived' }).status).toBe('archived');

    const running = createWorkItem({ title: 'Running', description: 'Claimed before the edge' });
    const { lease } = claimWorkItem({
      itemId: running.item_id,
      actorPeerId: 'peer-a',
      purpose: 'work',
    });
    updateWorkItem({
      itemId: running.item_id,
      dependsOn: [{ predecessor_item_id: 'abandoned-predecessor', condition: 'accepted' }],
    });
    const released = releaseWorkItem({
      itemId: running.item_id,
      leaseId: lease.lease_id,
      actorPeerId: 'peer-a',
      nextStatus: 'archived',
    });
    expect(released.item.status).toBe('archived');
    expect(released.item.lease_id).toBeUndefined();
  });

  it('judges a status change against the dependencies the same update installs', () => {
    const item = createWorkItem({
      title: 'Unblocked',
      description: 'Its stale edge is removed while it starts',
      dependsOn: [{ predecessor_item_id: 'stale-predecessor', condition: 'accepted' }],
    });
    expect(() => updateWorkItem({ itemId: item.item_id, status: 'in_progress' })).toThrow(
      /awaiting accepted/
    );
    const started = updateWorkItem({ itemId: item.item_id, dependsOn: [], status: 'in_progress' });
    expect(started.status).toBe('in_progress');
    expect(started.depends_on ?? []).toEqual([]);
  });

  it('claims, releases, and hands off leases with version checks', () => {
    const item = createWorkItem({
      title: 'Implement claim logic',
      description: 'This item will be leased and transferred',
      projectId: 'PRJ-1',
    });

    const claimed = claimWorkItem({
      itemId: item.item_id,
      actorPeerId: 'peer-a',
      actorUserId: 'user-a',
      purpose: 'implementation',
      ttlMs: 60_000,
      expectedVersion: 1,
      idempotencyKey: 'claim-1',
    });

    expect(claimed.item.version).toBe(2);
    expect(claimed.item.status).toBe('in_progress');
    expect(claimed.item.lease_id).toBe(claimed.lease.lease_id);
    expect(listWorkItemAttempts(item.item_id)).toHaveLength(1);
    expect(listWorkItemAttempts(item.item_id)[0]).toMatchObject({
      status: 'running',
      lease_id: claimed.lease.lease_id,
    });

    expect(() =>
      claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-b',
        purpose: 'implementation',
        expectedVersion: 2,
      })
    ).toThrowError(/lease/i);

    const handed = handoffWorkItem({
      itemId: claimed.item.item_id,
      fromLeaseId: claimed.lease.lease_id,
      fromPeerId: 'peer-a',
      toPeerId: 'peer-b',
      toUserId: 'user-b',
      purpose: 'implementation',
      ttlMs: 60_000,
      expectedVersion: 2,
      idempotencyKey: 'handoff-1',
    });

    expect(handed.item.status).toBe('in_progress');
    expect(handed.item.lease_id).toBe(handed.toLease.lease_id);
    expect(listCoordinationEvents().some((event) => event.event_type === 'item_handed_off')).toBe(
      true
    );
    expect(listCoordinationEvents({ event_type: 'handoff_written' })).toHaveLength(1);
    expect(listCoordinationEvents({ event_type: 'handoff_consumed' })).toHaveLength(1);
    expect(listWorkItemAttempts(item.item_id)).toHaveLength(2);
    expect(listWorkItemAttempts(item.item_id)[0]).toMatchObject({
      status: 'released',
      summary: expect.any(String),
    });
    expect(listWorkItemAttempts(item.item_id)[1]).toMatchObject({
      status: 'running',
      lease_id: handed.toLease.lease_id,
      metadata: expect.objectContaining({
        handoff_packet: expect.objectContaining({
          kind: 'work_item',
          work_item_id: item.item_id,
          correlation_id: 'handoff-1',
          source_ref: 'peer:peer-a',
          target_ref: 'peer:peer-b',
        }),
      }),
    });

    const released = releaseWorkItem({
      itemId: handed.item.item_id,
      leaseId: handed.toLease.lease_id,
      actorPeerId: 'peer-b',
      actorUserId: 'user-b',
      expectedVersion: handed.item.version,
      nextStatus: 'ready',
    });

    expect(released.item.status).toBe('ready');
    expect(released.item.lease_id).toBeUndefined();
    expect(listWorkItemAttempts(item.item_id)).toHaveLength(2);
    expect(listWorkItemAttempts(item.item_id)[1]).toMatchObject({
      status: 'released',
    });
  });

  it('updates items and clears leases for terminal statuses', () => {
    const item = createWorkItem({
      title: 'Close work item',
      description: 'A terminal update should release the lease',
      projectId: 'PRJ-1',
    });
    const claimed = claimWorkItem({
      itemId: item.item_id,
      actorPeerId: 'peer-a',
      purpose: 'implementation',
      ttlMs: 60_000,
      expectedVersion: 1,
    });

    const updated = updateWorkItem({
      itemId: item.item_id,
      expectedVersion: 2,
      status: 'done',
    });

    expect(updated.status).toBe('done');
    expect(updated.lease_id).toBeUndefined();
    expect(listWorkItems()[0].status).toBe('done');
    expect(
      listCoordinationEvents().some(
        (event) => event.event_type === 'item_released' && event.item_id === item.item_id
      )
    ).toBe(true);
    expect(listWorkItemAttempts(item.item_id)[0]).toMatchObject({
      status: 'completed',
    });
    expect(() =>
      releaseWorkItem({
        itemId: item.item_id,
        leaseId: claimed.lease.lease_id,
        actorPeerId: 'peer-a',
        expectedVersion: 3,
        nextStatus: 'ready',
      })
    ).toThrowError(/lease/i);
  });

  describe('QM-01 lease reaping and poison-pill parking', () => {
    // Lease expiry reads Date.now(): move a frozen clock past the TTL instead
    // of sleeping, so a loaded runner cannot reorder the claim and the check.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);

    const makeItem = () =>
      createWorkItem({
        title: 'Reap target',
        description: 'lease semantics test',
        projectId: 'PRJ-REAP',
      });

    it('refuses renewal by a non-holder', async () => {
      const item = makeItem();
      const { lease } = claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-a',
        purpose: 'work',
      });
      expect(() =>
        renewWorkItemLease({ leaseId: lease.lease_id, actorPeerId: 'peer-b' })
      ).toThrowError(/holder mismatch/i);
      expect(renewWorkItemLease({ leaseId: lease.lease_id, actorPeerId: 'peer-a' }).lease_id).toBe(
        lease.lease_id
      );
    });

    it('refuses renewal of a lapsed lease', async () => {
      const item = makeItem();
      const { lease } = claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-a',
        purpose: 'work',
        ttlMs: 1,
      });
      elapse(10);
      expect(() => renewWorkItemLease({ leaseId: lease.lease_id })).toThrowError(/lapsed/i);
    });

    it('recovers a stranded in_progress item back to ready', async () => {
      const item = makeItem();
      claimWorkItem({ itemId: item.item_id, actorPeerId: 'peer-a', purpose: 'work', ttlMs: 1 });
      elapse(10);
      expect(listWorkItems()[0].status).toBe('in_progress');

      const result = reapExpiredWorkLeases();
      expect(result.recovered.map((i) => i.item_id)).toContain(item.item_id);
      const after = listWorkItems()[0];
      expect(after.status).toBe('ready');
      expect(after.lease_id).toBeUndefined();
      expect(after.claimed_by_peer_id).toBeUndefined();
      expect(listWorkItemAttempts(item.item_id)[0]).toMatchObject({
        status: 'released',
        failure_reason: 'lease_expired',
      });
    });

    it('replays durable completion evidence instead of discarding an orphan result', async () => {
      const item = makeItem();
      claimWorkItem({ itemId: item.item_id, actorPeerId: 'peer-a', purpose: 'work', ttlMs: 1 });
      elapse(10);
      const result = reapExpiredWorkLeases({ completedEvidence: () => true });
      expect(result.replayed.map((entry) => entry.item_id)).toContain(item.item_id);
      expect(listWorkItems()[0]).toMatchObject({ status: 'done', metadata: { replayed: true } });
      expect(listWorkItemAttempts(item.item_id)[0].status).toBe('completed');
    });

    it('does not treat worker-controlled metadata as completion evidence', async () => {
      const item = createWorkItem({
        title: 'Untrusted evidence target',
        description: 'metadata must not complete an orphaned item',
        projectId: 'PRJ-REAP',
        metadata: { completed_evidence: true },
      });
      claimWorkItem({ itemId: item.item_id, actorPeerId: 'peer-a', purpose: 'work', ttlMs: 1 });
      elapse(10);
      const result = reapExpiredWorkLeases();
      expect(result.replayed).toHaveLength(0);
      expect(result.recovered.map((entry) => entry.item_id)).toContain(item.item_id);
      expect(listWorkItems().find((entry) => entry.item_id === item.item_id)?.status).toBe('ready');
    });

    it('a zombie holder cannot release after the item was re-claimed', async () => {
      const item = makeItem();
      const zombie = claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-a',
        purpose: 'work',
        ttlMs: 1,
      });
      elapse(10);
      reapExpiredWorkLeases();
      const fresh = claimWorkItem({ itemId: item.item_id, actorPeerId: 'peer-b', purpose: 'work' });
      expect(() =>
        releaseWorkItem({
          itemId: item.item_id,
          leaseId: zombie.lease.lease_id,
          actorPeerId: 'peer-a',
        })
      ).toThrowError(/lease/i);
      expect(
        releaseWorkItem({
          itemId: item.item_id,
          leaseId: fresh.lease.lease_id,
          actorPeerId: 'peer-b',
          nextStatus: 'done',
        }).item.status
      ).toBe('done');
    });

    it('parks a crash-looping item after its attempt budget is exhausted', async () => {
      const item = makeItem();
      for (let round = 0; round < 3; round++) {
        claimWorkItem({ itemId: item.item_id, actorPeerId: 'peer-a', purpose: 'work', ttlMs: 1 });
        elapse(10);
        const result = reapExpiredWorkLeases({ maxErrorAttempts: 3 });
        if (round < 2) {
          expect(result.parked).toHaveLength(0);
          expect(listWorkItems()[0].status).toBe('ready');
        } else {
          expect(result.parked.map((i) => i.item_id)).toContain(item.item_id);
        }
      }
      const after = listWorkItems()[0];
      expect(after.status).toBe('blocked');
      expect(after.metadata).toMatchObject({ parked: true });
      expect(String(after.metadata?.parked_reason)).toMatch(/attempt budget exhausted/);
      expect(
        listCoordinationEvents().some(
          (event) => event.event_type === 'item_blocked' && event.item_id === item.item_id
        )
      ).toBe(true);
    });
  });

  it('bounds the embedded attempts array so versioned snapshots stay small', () => {
    // MSN-LOG-STORE-HARDENING-20261016: each versioned snapshot used to embed
    // the FULL attempt history (observed: 16 attempts ~= 239KB per record).
    // The store caps retention at MAX_RETAINED_ITEM_ATTEMPTS; the complete
    // history stays in the coordination event feed.
    const item = createWorkItem({
      title: 'attempt-cap',
      description: 'attempts capped per snapshot',
    });
    for (let round = 0; round < 12; round++) {
      const claimed = claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'peer-a',
        purpose: 'work',
      });
      releaseWorkItem({
        itemId: item.item_id,
        leaseId: claimed.lease.lease_id,
        actorPeerId: 'peer-a',
        nextStatus: 'ready',
      });
    }
    const finalItem = getWorkItem(item.item_id);
    expect(finalItem?.attempts?.length).toBeLessThanOrEqual(10);
    // The most recent attempt is retained (tail slice).
    expect(finalItem?.attempts?.at(-1)?.status).toBe('released');
  });
});
