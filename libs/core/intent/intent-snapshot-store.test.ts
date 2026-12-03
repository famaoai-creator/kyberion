import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';

import {
  emitIntentSnapshot,
  evaluateIntentDriftGate,
  loadIntentDeltasAtPath,
  loadIntentSnapshotsAtPath,
  latestSnapshot,
  listSnapshots,
  mapStageToLoopPhase,
  recordApprovedIntentScopeChange,
} from './intent-snapshot-store.js';

vi.mock('../path-resolver.js', async () => {
  const actual = await vi.importActual<typeof import('../path-resolver.js')>('../path-resolver.js');
  return {
    ...actual,
    missionEvidenceDir: vi.fn(),
  };
});

vi.mock('../tier-guard.js', () => ({
  validateWritePermission: () => ({ allowed: true }),
  validateReadPermission: () => ({ allowed: true }),
  detectTier: () => 'public',
}));

vi.mock('../governance/policy-engine.js', () => ({
  policyEngine: { evaluate: () => ({ allowed: true, action: 'allow' }) },
}));

import { missionEvidenceDir } from '../path-resolver.js';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeRmSync, safeSymlinkSync, safeWriteFile } from '../secure-io.js';

describe('intent-snapshot-store', () => {
  let tmpDir = '';

  beforeEach(() => {
    tmpDir = pathResolver.sharedTmp(`intent-snapshot-test/${process.pid}`);
    safeRmSync(tmpDir);
    safeMkdir(tmpDir, { recursive: true });
    (missionEvidenceDir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
  });

  afterEach(() => {
    safeRmSync(tmpDir);
    vi.clearAllMocks();
  });

  it('appends a snapshot and returns no delta on first emission', () => {
    const result = emitIntentSnapshot({
      missionId: 'MSN-1',
      stage: 'intake',
      source: 'user_prompt',
      intent: { goal: 'prepare quarterly report' },
    });
    expect(result.snapshot.mission_id).toBe('MSN-1');
    expect(result.snapshot.kind).toBe('origin');
    expect(result.delta).toBeNull();
    expect(listSnapshots('MSN-1')).toHaveLength(1);
  });

  it('computes a delta once two snapshots exist', () => {
    emitIntentSnapshot({
      missionId: 'MSN-2',
      stage: 'intake',
      source: 'user_prompt',
      intent: { goal: 'prepare quarterly report' },
    });
    const { delta } = emitIntentSnapshot({
      missionId: 'MSN-2',
      stage: 'planning',
      source: 'worker_transition',
      intent: { goal: 'prepare annual strategic deck' },
    });
    expect(delta).not.toBeNull();
    expect(delta?.changes.goal_changed).toBe(true);
    expect(delta?.drift_score).toBeGreaterThan(0);
  });

  it('compares the origin snapshot to the latest snapshot when evaluating drift', () => {
    emitIntentSnapshot({
      missionId: 'MSN-2A',
      stage: 'intake',
      source: 'user_prompt',
      intent: { goal: 'prepare quarterly report' },
    });
    emitIntentSnapshot({
      missionId: 'MSN-2A',
      stage: 'planning',
      source: 'worker_transition',
      intent: { goal: 'prepare quarterly report', constraints: ['by Friday'] },
    });
    emitIntentSnapshot({
      missionId: 'MSN-2A',
      stage: 'execution',
      source: 'worker_transition',
      intent: { goal: 'rewrite marketing website', constraints: ['by Friday'] },
    });
    const gate = evaluateIntentDriftGate('MSN-2A');
    expect(gate.passed).toBe(false);
    expect(gate.verdict).toBe('blocking');
  });

  it('returns the most recent snapshot from latestSnapshot', () => {
    emitIntentSnapshot({
      missionId: 'MSN-3',
      stage: 'intake',
      source: 'user_prompt',
      intent: { goal: 'alpha' },
    });
    emitIntentSnapshot({
      missionId: 'MSN-3',
      stage: 'execution',
      source: 'worker_transition',
      intent: { goal: 'beta' },
    });
    expect(latestSnapshot('MSN-3')?.intent.goal).toBe('beta');
  });

  it('rejects an evidence directory reached through a symlink', () => {
    const targetMission = path.join(tmpDir, 'target-mission');
    const linkedMission = path.join(tmpDir, 'linked-mission');
    safeMkdir(path.join(targetMission, 'evidence'), { recursive: true });
    safeSymlinkSync(targetMission, linkedMission);
    (missionEvidenceDir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      path.join(linkedMission, 'evidence')
    );

    expect(() => listSnapshots('MSN-LINK')).toThrow('[RESOURCE_PATH_SYMLINK]');
  });

  it('rejects invalid and non-file persisted snapshots before drift evaluation', () => {
    const snapshotFile = path.join(tmpDir, 'intent-snapshots.jsonl');
    safeWriteFile(snapshotFile, `${JSON.stringify({ snapshot_id: 'incomplete' })}\n`);
    expect(() => listSnapshots('MSN-INVALID')).toThrow(/Invalid catalog intent-snapshot/);

    safeRmSync(snapshotFile, { force: true });
    safeMkdir(snapshotFile, { recursive: true });
    expect(() => listSnapshots('MSN-DIRECTORY')).toThrow('regular file');
  });

  it('loads explicit report paths through schemas while skipping malformed lines', () => {
    const snapshotFile = path.join(tmpDir, 'report-snapshots.jsonl');
    const deltaFile = path.join(tmpDir, 'report-deltas.jsonl');
    safeWriteFile(
      snapshotFile,
      [
        JSON.stringify({
          snapshot_id: 'snap-report',
          mission_id: 'MSN-REPORT',
          stage: 'intake',
          kind: 'origin',
          created_at: '2026-09-03T00:00:00.000Z',
          source: 'user_prompt',
          intent: { goal: 'report intent' },
        }),
        '{malformed',
        JSON.stringify({ snapshot_id: 'schema-invalid' }),
      ].join('\n') + '\n'
    );
    safeWriteFile(
      deltaFile,
      JSON.stringify({
        delta_id: 'delta-report',
        mission_id: 'MSN-REPORT',
        from_snapshot: 'snap-report',
        to_snapshot: 'snap-report-2',
        computed_at: '2026-09-03T00:01:00.000Z',
        changes: { goal_changed: false, goal_similarity: 1 },
        drift_score: 0,
        drift_verdict: 'none',
      }) + '\n'
    );

    expect(loadIntentSnapshotsAtPath(snapshotFile)).toHaveLength(1);
    expect(loadIntentDeltasAtPath(deltaFile)).toHaveLength(1);
  });

  describe('evaluateIntentDriftGate', () => {
    it('passes by default when no snapshots exist', () => {
      const gate = evaluateIntentDriftGate('MSN-EMPTY');
      expect(gate.passed).toBe(true);
      expect(gate.verdict).toBe('no_history');
    });

    it('passes when drift is below blocking', () => {
      emitIntentSnapshot({
        missionId: 'MSN-4',
        stage: 'intake',
        source: 'user_prompt',
        intent: { goal: 'ship release 1.0' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-4',
        stage: 'planning',
        source: 'worker_transition',
        intent: { goal: 'ship release 1.0', constraints: ['by Friday'] },
      });
      const gate = evaluateIntentDriftGate('MSN-4');
      expect(gate.passed).toBe(true);
      expect(['none', 'minor', 'significant']).toContain(gate.verdict);
    });

    it('measures from the first agreed goal, not the creation placeholder', () => {
      const goal = { goal: 'remove autonomy stops for the organization operator' };
      emitIntentSnapshot({
        missionId: 'MSN-PLACEHOLDER',
        stage: 'intake',
        source: 'mission_state',
        intent: { goal: 'company://default/vision' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-PLACEHOLDER',
        stage: 'intake',
        source: 'user_prompt',
        kind: 'origin',
        intent: goal,
      });
      expect(evaluateIntentDriftGate('MSN-PLACEHOLDER', undefined, goal).passed).toBe(true);
    });

    it('blocks when drift verdict is blocking', () => {
      emitIntentSnapshot({
        missionId: 'MSN-5',
        stage: 'intake',
        source: 'user_prompt',
        intent: { goal: 'refactor payment adapter' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-5',
        stage: 'execution',
        source: 'worker_transition',
        intent: { goal: 'write marketing blog post' },
      });
      const gate = evaluateIntentDriftGate('MSN-5');
      expect(gate.passed).toBe(false);
      expect(gate.verdict).toBe('blocking');
    });

    it('compares the origin against supplied canonical intent, not the latest activity line', () => {
      // The snapshot stream is an activity log: checkpoint notes and worker
      // stage markers land in `goal`. When the caller supplies the mission's
      // canonical current intent, that noise must not manufacture a block.
      emitIntentSnapshot({
        missionId: 'MSN-7',
        stage: 'intake',
        source: 'user_prompt',
        intent: { goal: 'ship release 1.0' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-7',
        stage: 'execution',
        source: 'worker_transition',
        intent: { goal: 'auto-checkpoint status=active tasks=0' },
      });

      const noisy = evaluateIntentDriftGate('MSN-7');
      expect(noisy.passed).toBe(false);

      const gated = evaluateIntentDriftGate('MSN-7', undefined, {
        goal: 'ship release 1.0',
      });
      expect(gated.passed).toBe(true);
      expect(gated.verdict).toBe('none');
    });

    it('still blocks real drift through the canonical path', () => {
      // Detection direction must survive the noise-suppression fix: when the
      // canonical current intent differs from the origin, the gate blocks.
      emitIntentSnapshot({
        missionId: 'MSN-8',
        stage: 'intake',
        source: 'user_prompt',
        intent: { goal: 'wire trigger delivery to job queues' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-8',
        stage: 'execution',
        source: 'mission_state',
        intent: { goal: 'wire trigger delivery to job queues' },
      });

      const gated = evaluateIntentDriftGate('MSN-8', undefined, {
        goal: 'redesign the entire billing platform',
      });
      expect(gated.passed).toBe(false);
      expect(gated.verdict).toBe('blocking');
    });

    it('rebaselines from the latest approved origin scope change', () => {
      emitIntentSnapshot({
        missionId: 'MSN-6',
        stage: 'intake',
        source: 'user_prompt',
        intent: { goal: 'prepare quarterly report' },
      });
      emitIntentSnapshot({
        missionId: 'MSN-6',
        stage: 'execution',
        source: 'worker_transition',
        intent: { goal: 'rewrite marketing website' },
      });

      const before = evaluateIntentDriftGate('MSN-6');
      expect(before.passed).toBe(false);
      expect(before.verdict).toBe('blocking');

      const change = recordApprovedIntentScopeChange({
        missionId: 'MSN-6',
        approvedBy: 'owner-1',
        reason: 'Approved scope expansion to reflect the revised website deliverable.',
        intent: {
          goal: 'rewrite marketing website',
          deliverables: ['website copy', 'launch checklist'],
        },
      });
      expect(change.change.previous_origin_snapshot_id).not.toBeNull();

      emitIntentSnapshot({
        missionId: 'MSN-6',
        stage: 'execution',
        source: 'worker_transition',
        intent: {
          goal: 'rewrite marketing website',
          deliverables: ['website copy', 'launch checklist', 'handoff note'],
        },
      });

      const after = evaluateIntentDriftGate('MSN-6');
      expect(after.passed).toBe(true);
      expect(after.verdict).not.toBe('blocking');

      const originCount = listSnapshots('MSN-6').filter(
        (snapshot) => snapshot.kind === 'origin'
      ).length;
      expect(originCount).toBe(2);
    });
  });

  describe('mapStageToLoopPhase', () => {
    it('maps Kyberion stages onto intent-loop phases', () => {
      expect(mapStageToLoopPhase('intake')).toBe('receive');
      expect(mapStageToLoopPhase('classification')).toBe('clarify');
      expect(mapStageToLoopPhase('planning')).toBe('preserve');
      expect(mapStageToLoopPhase('execution')).toBe('execute');
      expect(mapStageToLoopPhase('verification')).toBe('verify');
      expect(mapStageToLoopPhase('delivery')).toBe('learn');
    });

    it('passes unknown stages through unchanged', () => {
      expect(mapStageToLoopPhase('custom-stage')).toBe('custom-stage');
    });
  });
});
