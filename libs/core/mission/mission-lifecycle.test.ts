import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Retrospective metrics/proposals have their own tests; lifecycle tests verify
// the completion handoff without reading shared histories or invoking a model.
vi.mock('./mission-retrospective.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mission-retrospective.js')>();
  return { ...actual, runMissionRetrospective: vi.fn().mockResolvedValue(undefined) };
});

// Completion requests maintenance, but a unit fixture must not launch a GC
// pipeline over the checkout. Keep every other command real, including AL-03 Git.
vi.mock('../secure-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../secure-io.js')>();
  return {
    ...actual,
    safeExec: vi.fn((...args: Parameters<typeof actual.safeExec>) => {
      const [command, commandArgs = []] = args;
      if (
        command === process.execPath &&
        commandArgs.length === 3 &&
        commandArgs[0]?.replace(/\\/g, '/').endsWith('/dist/scripts/run_pipeline.js') &&
        commandArgs[1] === '--input' &&
        commandArgs[2] === 'pipelines/volatile-gc.json'
      ) {
        return '';
      }
      return actual.safeExec(...args);
    }),
  };
});

// finishMission fires real operator notifications (deliverable_ready /
// mission_completed); without this mock every battery run appends phantom
// entries to the REAL inbox (dev-practices §3).
// SO-01: mission-lifecycle.ts now imports notifyOperator directly from its
// libs/core sibling module (not the @agent/core barrel) — the mock must
// target the same specifier or vitest won't intercept the real call.
vi.mock('../surface/operator-notifications.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '../surface/operator-notifications.js'
  );
  return { ...actual, notifyOperator: vi.fn().mockResolvedValue(true) };
});

// The supersede proof (approval store) is exercised in mission-task-supersede.test.ts;
// here a task named `*-proven` stands for a superseded task the mission proves.
vi.mock('./mission-task-supersede-proof.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mission-task-supersede-proof.js')>();
  return {
    ...actual,
    isSupersedeProvenForGate: (missionId: string, taskId: string, reader: string) =>
      taskId.endsWith('-proven') || actual.isSupersedeProvenForGate(missionId, taskId, reader),
    isSupersedeProven: (missionId: string, task: { task_id?: unknown; superseded?: unknown }) =>
      String(task.task_id).endsWith('-proven') || actual.isSupersedeProven(missionId, task),
  };
});

import {
  buildArtifactReviewReceipt,
  hashArtifactForReview,
  inferArtifactReviewKind,
} from '../workforce/artifact-review.js';
import { createActuatorTrace } from '../actuator/actuator-trace.js';
import {
  publishMeetingDeliverablesIfNeeded,
  updateMissionMemorySidecar,
} from './mission-lifecycle-completion.js';
import * as customerResolver from '../authn/stance-resolver.js';
import { emitIntentSnapshot, listSnapshots } from '../intent/intent-snapshot-store.js';
import * as pathResolver from '../path-resolver.js';
import { logger } from '../core.js';
import {
  safeExec,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import { transitionStatus } from './mission-status.js';
import { runMissionRetrospective } from './mission-retrospective.js';
import {
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  listMemoryPromotionCandidates,
} from '../knowledge/memory-promotion-queue.js';
import { t } from '../localization/t.js';
import {
  collectMissionEvidence,
  evaluateMissionFinishExitGate,
  finishMission,
  readMissionNextTasks,
  reenterMissionFromReview,
  repairLegacyMissionState,
  reconcileLifecycleClosureCriteria,
  tryAutoCompleteTaskFromEvidence,
  verifyMission,
  listOpenMissionTasksForVerify,
  writeMissionNextTasks,
} from './mission-lifecycle.js';
import { writeGovernedArtifactJson } from '../workforce/artifact-store.js';

const missionId = 'MSN-LIFECYCLE-GATE-001';
const missionPath = pathResolver.missionDir(missionId, 'public');
// saveState places a tenant-bound state under its tenant directory; remove it
// too so a left-over copy never makes the mission id ambiguous for the next test.
const demoTenantMissionPath = pathResolver.missionDir(missionId, 'public', 'demo');
// finishMission persists the post-archive state in the archive copy and
// leaves no stub at the active path.
const archivedStatePath = () =>
  pathResolver.rootResolve(
    `active/shared/tmp/mission-archives/public/shared/${missionId}/mission-state.json`
  );
const personalRepairMissionId = 'MSN-LIFECYCLE-REPAIR-PERSONAL-001';
const personalRepairMissionPath = pathResolver.missionDir(personalRepairMissionId, 'personal');
const promotionQueuePath = pathResolver.sharedTmp(
  `test-memory-queue-mission-lifecycle/${process.pid}/promotion-queue.jsonl`
);
const originalPromotionQueuePath = process.env.KYBERION_MEMORY_QUEUE_PATH;

interface MissionTaskSnapshot {
  task_id?: string;
  status?: string;
  artifact_review_receipt?: string;
  last_review_invalidation?: { reason?: string };
}

function prepareMissionState(
  status: 'completed' | 'distilling' | 'active' = 'completed',
  missionType?: string,
  tenantSlug?: string,
  outcomeContract?: {
    requested_result: string;
    success_criteria: string[];
    deliverable_kind: string;
    evidence_required: boolean;
    expected_artifacts: Array<{ kind: string; storage_class: string }>;
    verification_method: 'self_check' | 'review_gate' | 'human_acceptance' | 'test';
  }
): void {
  const latestCommit = safeExec('git', ['rev-parse', 'HEAD'], {
    cwd: missionPath,
  }).trim();
  if (!safeExistsSync(missionPath)) safeMkdir(missionPath, { recursive: true });
  safeWriteFile(
    `${missionPath}/mission-state.json`,
    JSON.stringify(
      {
        mission_id: missionId,
        tier: 'public',
        ...(missionType ? { mission_type: missionType } : {}),
        ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
        status,
        execution_mode: 'local',
        priority: 1,
        org_role: 'tester',
        confidence_score: 1,
        git: {
          branch: 'test',
          start_commit: 'abc123',
          latest_commit: latestCommit,
          checkpoints: [],
        },
        history: [],
        context: {},
        ...(outcomeContract
          ? {
              outcome_contract: {
                outcome_id: `outcome-${missionId}`,
                ...outcomeContract,
              },
            }
          : {}),
      },
      null,
      2
    )
  );
}

function seedMissionEvidence(fileName: string, contents: string): void {
  const evidenceDir = `${missionPath}/evidence`;
  if (!safeExistsSync(evidenceDir)) safeMkdir(evidenceDir, { recursive: true });
  safeWriteFile(`${evidenceDir}/${fileName}`, contents);
}

beforeAll(() => {
  // finishMission queues a memory candidate on successful completion. Keep
  // this lifecycle fixture hermetic so a full core test run never mutates the
  // repository's global promotion queue.
  process.env.KYBERION_MEMORY_QUEUE_PATH = promotionQueuePath;
});

beforeEach(() => {
  vi.mocked(runMissionRetrospective).mockClear();
  vi.mocked(safeExec).mockClear();
  process.env.MISSION_ROLE = 'mission_controller';
  process.env.KYBERION_BASE_ROLE = 'worker';
  if (!safeExistsSync(missionPath)) safeMkdir(missionPath, { recursive: true });
  // Keep finishMission's Git writes inside the fixture, even when its parent
  // checkout has uncommitted changes. Never discover the enclosing repository.
  safeExec('git', ['init', '-q'], { cwd: missionPath });
  safeExec('git', ['config', 'user.name', 'mission-lifecycle-test'], { cwd: missionPath });
  safeExec('git', ['config', 'user.email', 'mission-lifecycle@test.invalid'], { cwd: missionPath });
  safeExec('git', ['config', 'commit.gpgsign', 'false'], { cwd: missionPath });
  safeExec('git', ['config', 'core.hooksPath', '.git/disabled-hooks'], { cwd: missionPath });
  safeExec('git', ['commit', '--allow-empty', '-q', '-m', 'fixture init'], { cwd: missionPath });
});

afterEach(() => {
  safeRmSync(pathResolver.rootResolve(`active/shared/tmp/mission-archives/${missionId}`));
  safeRmSync(pathResolver.rootResolve('active/shared/tmp/mission-archives/public'), {
    recursive: true,
    force: true,
  });
  safeRmSync(pathResolver.rootResolve('active/shared/tmp/mission-archives/personal'), {
    recursive: true,
    force: true,
  });
  safeRmSync(pathResolver.rootResolve('knowledge/personal/stances/demo'), {
    recursive: true,
    force: true,
  });
  safeRmSync(missionPath, { recursive: true, force: true });
  safeRmSync(demoTenantMissionPath, { recursive: true, force: true });
  safeRmSync(personalRepairMissionPath, { recursive: true, force: true });
});

afterAll(() => {
  safeRmSync(promotionQueuePath, { force: true });
  if (originalPromotionQueuePath === undefined) delete process.env.KYBERION_MEMORY_QUEUE_PATH;
  else process.env.KYBERION_MEMORY_QUEUE_PATH = originalPromotionQueuePath;
});

describe('mission lifecycle finish gate', () => {
  it('repairs a legacy personal mission without downgrading its tier', async () => {
    safeMkdir(personalRepairMissionPath, { recursive: true });
    safeWriteFile(
      `${personalRepairMissionPath}/mission-state.json`,
      JSON.stringify(
        {
          mission_id: personalRepairMissionId,
          status: 'active',
          history: [],
        },
        null,
        2
      )
    );

    const { provisionMissionEntry, writeProvisionedText, loadMissionOrchestrationReplayPlan } =
      await import('./mission-orchestration-journal.js');
    const ledgerPath = `${personalRepairMissionPath}/execution-ledger.jsonl`;
    writeProvisionedText({
      missionId: personalRepairMissionId,
      filePath: ledgerPath,
      targetPath: 'execution-ledger.jsonl',
      missionPathHint: personalRepairMissionPath,
      provisioned: provisionMissionEntry(''),
    });
    const ledger = `${JSON.stringify({
      ts: '2026-10-18T09:00:00.000Z',
      mission_id: personalRepairMissionId,
      event_type: 'evidence_recorded',
    })}\n`;
    safeWriteFile(ledgerPath, ledger);
    await repairLegacyMissionState(personalRepairMissionId, 'personal tier repair test');
    expect(String(safeReadFile(ledgerPath))).toBe(ledger);
    expect(loadMissionOrchestrationReplayPlan(personalRepairMissionId).recovery_required).toBe(
      false
    );

    const repaired = JSON.parse(
      safeReadFile(`${personalRepairMissionPath}/mission-state.json`, {
        encoding: 'utf8',
      }) as string
    );
    expect(repaired.tier).toBe('personal');
    expect(repaired.history).toContainEqual(
      expect.objectContaining({ event: 'EXECUTION_LEDGER_RECEIPT_REPAIRED' })
    );
    expect(repaired.history.at(-1)).toMatchObject({
      event: 'LEGACY_STATE_REPAIRED',
      note: 'personal tier repair test',
    });
  });

  it('collects only top-level evidence files', () => {
    seedMissionEvidence('report.md', '# Report');
    safeMkdir(`${missionPath}/evidence/reviews`, { recursive: true });
    safeWriteFile(`${missionPath}/evidence/reviews/review.json`, '{}');

    expect(collectMissionEvidence(missionPath).map(({ ref }) => path.basename(ref))).toEqual([
      'report.md',
    ]);
  });

  it('promotes only schema-valid volatile memory sidecars', () => {
    const markdownPath = `${missionPath}/MEMORY.md`;
    safeWriteFile(markdownPath, '# Memory\n');
    const sidecarPath = `${missionPath}/MEMORY.volatile.json`;
    safeWriteFile(
      sidecarPath,
      JSON.stringify({
        $schema: '../../../schemas/volatile-knowledge.schema.json',
        scope: 'mission',
        scope_ref: missionId,
        cadence: 'resident',
        period_key: null,
        tier: 'public',
        lifetime: 'mission',
        expires_at: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        rollover_to: null,
        rollup_to: null,
        promote_target: null,
        promotion_candidate_id: null,
        status: 'active',
        pinned: false,
      })
    );

    updateMissionMemorySidecar(markdownPath, 'candidate-1');

    const updated = JSON.parse(String(safeReadFile(sidecarPath, { encoding: 'utf8' }))) as Record<
      string,
      unknown
    >;
    expect(updated.promotion_candidate_id).toBe('candidate-1');
    expect(updated.status).toBe('nominated');
    expect(updated.updated_at).not.toBe('2026-01-01T00:00:00.000Z');
    expect(() => {
      safeWriteFile(sidecarPath, JSON.stringify({ ...updated, unexpected: true }));
      updateMissionMemorySidecar(markdownPath, 'candidate-2');
    }).toThrow(/Invalid volatile knowledge sidecar/);
  });

  it('rejects external and symlinked mission paths before reading lifecycle artifacts', () => {
    expect(() => collectMissionEvidence('/tmp/kyberion-external-mission')).toThrow(
      '[RESOURCE_PATH_SCOPE]'
    );
    expect(() => readMissionNextTasks('/tmp/kyberion-external-mission')).toThrow(
      '[RESOURCE_PATH_SCOPE]'
    );

    const target = pathResolver.sharedTmp('mission-lifecycle-symlink-target');
    const linked = pathResolver.sharedTmp('mission-lifecycle-symlink');
    safeMkdir(target, { recursive: true });
    safeSymlinkSync(target, linked);
    try {
      expect(() => collectMissionEvidence(linked)).toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      safeRmSync(linked, { force: true });
      safeRmSync(target, { recursive: true, force: true });
    }
  });

  it('rejects malformed task objects without dropping valid task fields', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify([
        {
          task_id: 'task-1',
          status: 'planned',
          deliverable: 'evidence/task-1.md',
        },
        { task_id: 42 },
      ])
    );

    expect(readMissionNextTasks(missionPath)).toEqual([]);

    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify([
        {
          task_id: 'task-1',
          status: 'planned',
          deliverable: 'evidence/task-1.md',
        },
      ])
    );
    expect(readMissionNextTasks(missionPath)).toEqual([
      {
        task_id: 'task-1',
        status: 'planned',
        deliverable: 'evidence/task-1.md',
      },
    ]);
  });

  it('validates task-board writes through the shared task schema', () => {
    expect(() =>
      writeMissionNextTasks(missionPath, [
        { task_id: 'task-1', status: 'planned' },
        42 as unknown as Record<string, unknown>,
      ])
    ).toThrow('Invalid catalog mission-next-tasks');
  });

  it('keeps a supersede on disk that a stale board copy would undo (M2)', () => {
    const superseded = {
      by_task_id: 'task-2',
      at: '2026-10-29T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    };
    const rewrite = { from: 'task-1', to: 'task-2', at: '2026-10-29T00:00:00.000Z' };
    // What supersede-task wrote: task-1 replaced by task-2, task-3 rewired.
    writeMissionNextTasks(
      missionPath,
      [
        { task_id: 'task-1', status: 'superseded', superseded },
        { task_id: 'task-2', status: 'planned' },
        {
          task_id: 'task-3',
          status: 'planned',
          dependencies: ['task-2'],
          dependencies_rewritten_from: [rewrite],
        },
      ],
      { allowSupersede: true }
    );
    // A writer holding the board from before the supersede writes it back.
    writeMissionNextTasks(missionPath, [
      { task_id: 'task-1', status: 'planned' },
      { task_id: 'task-3', status: 'in_progress', dependencies: ['task-1'] },
    ]);
    expect(readMissionNextTasks(missionPath)).toEqual([
      { task_id: 'task-1', status: 'superseded', superseded },
      {
        task_id: 'task-3',
        status: 'in_progress',
        dependencies: ['task-2'],
        dependencies_rewritten_from: [rewrite],
      },
      { task_id: 'task-2', status: 'planned' },
    ]);

    // Only supersede-task introduces a supersede.
    writeMissionNextTasks(missionPath, [
      { task_id: 'task-1', status: 'superseded', superseded },
      { task_id: 'task-2', status: 'superseded', superseded },
      { task_id: 'task-3', status: 'in_progress' },
    ]);
    expect(readMissionNextTasks(missionPath).find((task) => task.task_id === 'task-2')).toEqual({
      task_id: 'task-2',
      status: 'planned',
    });
  });

  it('keeps every rewrite when two supersedes rewire the same dependent (M2)', () => {
    const record = (by: string) => ({
      by_task_id: by,
      at: '2026-10-29T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    });
    const first = { from: 'T1', to: 'T2', at: '2026-10-29T00:00:00.000Z' };
    const second = { from: 'T5', to: 'T6', at: '2026-10-29T01:00:00.000Z' };
    writeMissionNextTasks(
      missionPath,
      [
        { task_id: 'T1', status: 'superseded', superseded: record('T2') },
        { task_id: 'T2', status: 'planned' },
        { task_id: 'T5', status: 'planned' },
        {
          task_id: 'D',
          status: 'planned',
          dependencies: ['T2', 'T5'],
          dependencies_rewritten_from: [first],
        },
      ],
      { allowSupersede: true }
    );
    // The second supersede: T5 by T6, D rewired again.
    writeMissionNextTasks(
      missionPath,
      [
        { task_id: 'T1', status: 'superseded', superseded: record('T2') },
        { task_id: 'T2', status: 'planned' },
        { task_id: 'T5', status: 'superseded', superseded: record('T6') },
        { task_id: 'T6', status: 'planned' },
        {
          task_id: 'D',
          status: 'planned',
          dependencies: ['T2', 'T6'],
          dependencies_rewritten_from: [first, second],
        },
      ],
      { allowSupersede: true }
    );
    // A writer still holding the board from before the second supersede.
    writeMissionNextTasks(missionPath, [
      { task_id: 'T1', status: 'superseded', superseded: record('T2') },
      { task_id: 'T2', status: 'planned' },
      { task_id: 'T5', status: 'planned' },
      {
        task_id: 'D',
        status: 'planned',
        dependencies: ['T2', 'T5'],
        dependencies_rewritten_from: [first],
      },
    ]);
    const board = readMissionNextTasks(missionPath);
    expect(board.find((task) => task.task_id === 'D')).toMatchObject({
      dependencies: ['T2', 'T6'],
      dependencies_rewritten_from: [first, second],
    });
    expect(board.find((task) => task.task_id === 'T5')?.status).toBe('superseded');
    expect(board.some((task) => task.task_id === 'T6')).toBe(true);
  });

  it('follows a chain of supersedes for a stale dependent (M2)', () => {
    const record = (by: string) => ({
      by_task_id: by,
      at: '2026-10-29T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    });
    const t1 = { from: 'T1', to: 'T2', at: '2026-10-29T00:00:00.000Z' };
    const t2 = { from: 'T2', to: 'T3', at: '2026-10-29T01:00:00.000Z' };
    // T1 replaced by T2, then T2 replaced by T3.
    writeMissionNextTasks(
      missionPath,
      [
        { task_id: 'T1', status: 'superseded', superseded: record('T2') },
        { task_id: 'T2', status: 'superseded', superseded: record('T3') },
        { task_id: 'T3', status: 'planned' },
        {
          task_id: 'D',
          status: 'planned',
          dependencies: ['T3'],
          dependencies_rewritten_from: [t1, t2],
        },
      ],
      { allowSupersede: true }
    );
    // A writer holding the board from before both supersedes.
    writeMissionNextTasks(missionPath, [
      { task_id: 'T1', status: 'planned' },
      { task_id: 'D', status: 'in_progress', dependencies: ['T1'] },
    ]);
    expect(
      readMissionNextTasks(missionPath).find((task) => task.task_id === 'D')?.dependencies
    ).toEqual(['T3']);
  });

  it('applies an update to the board it reads under the writer lease', () => {
    writeMissionNextTasks(missionPath, [
      { task_id: 'task-1', status: 'planned' },
      { task_id: 'task-2', status: 'planned' },
    ]);
    const leasePath = `${missionPath}/coordination/writer-lease.json`;
    let leaseHeldDuringRead = false;
    const written = writeMissionNextTasks(missionPath, (onDisk) => {
      const lease = JSON.parse(String(safeReadFile(leasePath, { encoding: 'utf8' })));
      leaseHeldDuringRead = Number(lease.expires_at_ms) > Date.now();
      return onDisk.map((task) =>
        task.task_id === 'task-2' ? { ...task, status: 'completed' } : task
      );
    });
    expect(written).toBe(true);
    expect(leaseHeldDuringRead).toBe(true);
    expect(readMissionNextTasks(missionPath).map((task) => task.status)).toEqual([
      'planned',
      'completed',
    ]);
    // No change: nothing is written.
    expect(writeMissionNextTasks(missionPath, () => undefined)).toBe(false);
  });

  it('lets a board rebuilt from canonical state carry only a proven supersede', () => {
    const superseded = {
      by_task_id: 'T-new',
      at: '2026-10-30T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    };
    writeMissionNextTasks(missionPath, [{ task_id: 'T-new', status: 'planned' }]);
    const rebuilt = [
      { task_id: 'T-old-proven', status: 'superseded', superseded },
      { task_id: 'T-old', status: 'superseded', superseded },
      { task_id: 'T-new', status: 'planned' },
    ];
    // Without the option no writer but supersede-task introduces a supersede.
    writeMissionNextTasks(missionPath, rebuilt);
    expect(readMissionNextTasks(missionPath).map((task) => task.status)).toEqual([
      'planned',
      'planned',
      'planned',
    ]);
    writeMissionNextTasks(missionPath, () => rebuilt, { acceptProvenSupersede: true });
    const board = readMissionNextTasks(missionPath);
    expect(board.find((task) => task.task_id === 'T-old-proven')).toMatchObject({
      status: 'superseded',
      superseded,
    });
    expect(board.find((task) => task.task_id === 'T-old')?.status).toBe('planned');
  });

  it('keeps a superseded task frozen against an update that edits the board in place', () => {
    const superseded = {
      by_task_id: 'T2',
      at: '2026-10-29T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    };
    writeMissionNextTasks(
      missionPath,
      [
        { task_id: 'T1', status: 'superseded', superseded },
        { task_id: 'T2', status: 'planned' },
      ],
      { allowSupersede: true }
    );
    // A review receipt stamped onto the task it was given, which was
    // superseded since the review started.
    writeMissionNextTasks(missionPath, (onDisk) => {
      onDisk[0].artifact_review_receipt = 'evidence/reviews/T1-r1.json';
      onDisk[0].status = 'planned';
      return onDisk;
    });
    const t1 = readMissionNextTasks(missionPath).find((task) => task.task_id === 'T1');
    expect(t1).toEqual({ task_id: 'T1', status: 'superseded', superseded });
  });

  it('resolves circular lifecycle closure criteria from verify and distill history', () => {
    const reconciliation = reconcileLifecycleClosureCriteria(
      {
        satisfied: false,
        delivered: [],
        gaps: [
          'Mission lifecycle reaches completed with verification and distillation.',
          'A customer-visible report is delivered.',
        ],
        confidence: 0.28,
        evidence_refs: ['evidence/report.md'],
      },
      {
        status: 'completed',
        history: [{ event: 'VERIFY' }, { event: 'DISTILL' }],
      }
    );

    expect(reconciliation.satisfied).toBe(false);
    expect(reconciliation.gaps).toEqual(['A customer-visible report is delivered.']);
    expect(reconciliation.delivered).toContain(
      'mission lifecycle verification and distillation recorded'
    );

    const lifecycleOnly = reconcileLifecycleClosureCriteria(
      {
        satisfied: false,
        delivered: [],
        gaps: ['Mission lifecycle reaches completed with verification and distillation.'],
        confidence: 0.28,
      },
      {
        status: 'completed',
        history: [{ event: 'VERIFY' }, { event: 'DISTILL' }],
      }
    );
    expect(lifecycleOnly.satisfied).toBe(true);
    expect(lifecycleOnly.gaps).toEqual([]);
  });

  it('blocks verification when the intent drift gate sees a blocking origin mismatch', async () => {
    prepareMissionState('active');
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, '[]');
    safeMkdir(`${missionPath}/evidence`, { recursive: true });
    emitIntentSnapshot({
      missionId,
      stage: 'intake',
      source: 'user_prompt',
      intent: { goal: 'Build a customer onboarding flow' },
      kind: 'origin',
    });
    emitIntentSnapshot({
      missionId,
      stage: 'execution',
      source: 'mission_state',
      intent: { goal: 'Rewrite the release checklist instead' },
    });

    const args = {
      transitionStatus,
      syncProjectLedgerIfLinked: async () => undefined,
    };

    await verifyMission(
      missionId,
      'verified',
      'Scope drift detected during verification.',
      args.transitionStatus,
      args.syncProjectLedgerIfLinked
    );

    const state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('validating');
    expect(state.context.intent_drift_gate_failure_count).toBe(1);
    expect(state.context.intent_drift_gate_last_reason).toContain('intent drift');
    expect(safeExistsSync(`${missionPath}/NEXT_TASKS.json`)).toBe(true);
    const nextTasks = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    );
    expect(nextTasks.some((task: any) => task.task_id === 'repair-intent-drift')).toBe(true);
  });

  it.each(['missing', 'malformed', 'invalid-envelope'])(
    'refuses verification with a %s task board, even with an open-task override',
    async (kind) => {
      prepareMissionState('active');
      if (kind !== 'missing')
        safeWriteFile(`${missionPath}/NEXT_TASKS.json`, kind === 'malformed' ? '{' : '{}');
      await expect(
        verifyMission(
          missionId,
          'verified',
          'must remain unverified',
          transitionStatus,
          async () => undefined,
          { allowOpenTasks: 'does not authorize unreadable evidence' }
        )
      ).rejects.toThrow();
      const state = JSON.parse(
        safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
      );
      expect(state.status).toBe('active');
      expect(state.verification).toBeUndefined();
    }
  );

  it('blocks verification while NEXT_TASKS.json still has open tasks', async () => {
    prepareMissionState('active');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify([
        { task_id: 'done-task', status: 'completed', dependencies: [] },
        { task_id: 'skipped-task', status: 'skipped', dependencies: [] },
        { task_id: 'open-a', status: 'planned', dependencies: [] },
        { task_id: 'open-b', status: 'in_progress', dependencies: [] },
        { task_id: 'delivery-deliver', phase: 'delivery', status: 'planned', dependencies: [] },
        {
          task_id: 'retrospective-retrospective',
          phase: 'retrospective',
          status: 'planned',
          dependencies: [],
        },
      ])
    );

    await expect(
      verifyMission(missionId, 'verified', 'premature', transitionStatus, async () => undefined)
    ).rejects.toThrow('[OPEN_TASKS]');

    const state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('active');
    expect(state.verification).toBeUndefined();
    expect(listOpenMissionTasksForVerify(missionPath)).toEqual([
      { task_id: 'open-a', status: 'planned' },
      { task_id: 'open-b', status: 'in_progress' },
    ]);
  });

  it('verifies with open tasks only under an explicit override recorded in history', async () => {
    prepareMissionState('active');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify([{ task_id: 'open-a', status: 'planned', dependencies: [] }])
    );

    await verifyMission(
      missionId,
      'verified',
      'operator accepted',
      transitionStatus,
      async () => undefined,
      { allowOpenTasks: 'meeting container, code tasks not applicable' }
    );

    const state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('distilling');
    const override = state.history.find(
      (entry: { event: string }) => entry.event === 'VERIFY_OPEN_TASKS_OVERRIDE'
    );
    expect(override?.note).toContain('open-a');
    expect(override?.note).toContain('meeting container, code tasks not applicable');
  });

  it('resumes existing pending work without creating a synthetic finish repair loop', async () => {
    prepareMissionState('completed');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'task-1',
            status: 'planned',
            assigned_to: { role: 'operator', agent_id: 'implementation-architect' },
            description: 'Close out the mission',
            deliverable: 'evidence/closeout.md',
            target_path: 'evidence/closeout.md',
          },
        ],
        null,
        2
      )
    );

    const args = {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };

    await finishMission(missionId, false, args);
    let state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('active');
    expect(state.context.mission_finish_gate_failure_count).toBe(1);
    const nextTasksAfterFirstFailure = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    ) as MissionTaskSnapshot[];
    expect(nextTasksAfterFirstFailure.map((task) => task.task_id)).toEqual(['task-1']);

    await finishMission(missionId, false, args);
    state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('active');
    expect(state.context.mission_finish_gate_failure_count).toBe(1);
    expect(state.context.mission_finish_gate_last_reason).toContain('Pending tasks remain');
    expect(safeExistsSync(`${missionPath}/gates`)).toBe(true);
    const gateFiles = safeReaddir(`${missionPath}/gates`);
    expect(gateFiles.some((name: string) => name.startsWith('finish-exit-'))).toBe(true);
    const nextTasksAfterSecondAttempt = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    ) as MissionTaskSnapshot[];
    expect(nextTasksAfterSecondAttempt.map((task) => task.task_id)).toEqual(['task-1']);
  });

  it('closes system repair and goal-gap tasks after dependencies and evidence are complete', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'task-1',
            status: 'completed',
            deliverable: 'evidence/closeout.md',
          },
          {
            task_id: 'repair-finish-exit',
            status: 'planned',
            dependencies: ['task-1'],
            deliverable: 'evidence/repair-finish-exit.md',
          },
          {
            task_id: 'goal-gap-r1-1',
            status: 'planned',
            dependencies: [],
            deliverable: 'evidence/goal-gap-r1-1.md',
          },
          {
            task_id: 'goal-gap-r1-1-review',
            status: 'planned',
            dependencies: ['goal-gap-r1-1'],
            deliverable: 'evidence/REVIEW-goal-gap-r1-1.md',
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('repair-finish-exit.md', '# Repair\nAll pending tasks were verified.');
    seedMissionEvidence('goal-gap-r1-1.md', '# Goal gap\nVerification and distillation passed.');
    seedMissionEvidence('REVIEW-goal-gap-r1-1.md', '# Review\nVerified.');

    const gate = evaluateMissionFinishExitGate(missionPath);
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(gate).toEqual({ ok: true, pendingTasks: [] });
    expect(tasks.find((task) => task.task_id === 'repair-finish-exit')?.status).toBe('completed');
    expect(tasks.find((task) => task.task_id === 'goal-gap-r1-1-review')?.status).toBe('completed');
  });

  it('closes the finish gate over a superseded task once its replacement completed, never before', () => {
    const board = (replacementStatus: string) =>
      JSON.stringify(
        [
          {
            task_id: 'task-held-proven',
            status: 'superseded',
            superseded: {
              by_task_id: 'task-replacement',
              at: '2026-10-26T00:00:00.000Z',
              actor_id: 'operator',
              reason_sha256: 'a'.repeat(64),
              approval_request_id: 'approval-1',
            },
          },
          { task_id: 'task-replacement', status: replacementStatus },
        ],
        null,
        2
      );
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, board('planned'));
    expect(evaluateMissionFinishExitGate(missionPath)).toMatchObject({
      ok: false,
      pendingTasks: ['task-replacement'],
    });

    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, board('completed'));
    expect(evaluateMissionFinishExitGate(missionPath)).toEqual({ ok: true, pendingTasks: [] });
  });

  it('a hand-edited superseded status without an approved supersede still blocks the finish gate', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          { task_id: 'task-forged', status: 'superseded' },
          { task_id: 'task-done', status: 'completed' },
        ],
        null,
        2
      )
    );
    expect(evaluateMissionFinishExitGate(missionPath)).toMatchObject({
      ok: false,
      pendingTasks: ['task-forged'],
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/task-forged counted as pending — its superseded status is not proven/u)
    );
    warn.mockRestore();
  });

  it('never resets a superseded repair or goal-gap task when the gate re-files it', async () => {
    const { upsertGoalGapTasks, upsertMissionGateRepairTask } =
      await import('./mission-lifecycle-completion.js');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          { task_id: 'repair-finish-exit', status: 'superseded' },
          { task_id: 'goal-gap-r1-1', status: 'superseded' },
          { task_id: 'task-1', status: 'planned' },
        ],
        null,
        2
      )
    );
    expect(
      upsertMissionGateRepairTask({
        missionDir: missionPath,
        gateId: 'finish-exit',
        reason: 'pending',
        pendingTasks: ['task-1'],
      })
    ).toEqual([]);
    const created = upsertGoalGapTasks({
      missionDir: missionPath,
      round: 1,
      gaps: ['gap'],
      goal: { summary: 'goal', success_condition: 'done' },
    });
    // Neither the superseded gap task nor a review of it is filed again.
    expect(created).toEqual([]);
    const tasks = readMissionNextTasks(missionPath);
    expect(tasks.find((task) => task.task_id === 'repair-finish-exit')?.status).toBe('superseded');
    expect(tasks.find((task) => task.task_id === 'goal-gap-r1-1')?.status).toBe('superseded');
  });

  it('a superseded task whose proof fails is never completed by record-evidence or its cascade', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    seedMissionEvidence('held.md', '# Held deliverable');
    seedMissionEvidence('next.md', '# Next deliverable');
    const record = {
      by_task_id: 'task-next',
      at: '2026-10-26T00:00:00.000Z',
      actor_id: 'operator',
      reason_sha256: 'a'.repeat(64),
      approval_request_id: '0b9d6f2e-3c4a-4d5e-8f60-718293a4b5c6',
    };
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          // The proof cannot be verified (no approval record): not proven.
          {
            task_id: 'task-held',
            status: 'superseded',
            superseded: record,
            deliverable: 'evidence/held.md',
            dependencies: [],
          },
          {
            task_id: 'task-next',
            status: 'planned',
            deliverable: 'evidence/next.md',
            dependencies: [],
          },
        ],
        null,
        2
      )
    );
    expect(tryAutoCompleteTaskFromEvidence(missionPath, 'task-held')).toMatchObject({
      completed: false,
      reason: expect.stringMatching(/superseded but not proven/u),
    });
    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'task-next');
    expect(result).toMatchObject({ completed: true, cascaded: [] });
    const held = readMissionNextTasks(missionPath).find((task) => task.task_id === 'task-held');
    expect(held).toMatchObject({ status: 'superseded', superseded: record });
    warn.mockRestore();
  });

  it('never auto-completes or cascades a superseded task from record-evidence', () => {
    seedMissionEvidence('held.md', '# Held deliverable');
    seedMissionEvidence('next.md', '# Next deliverable');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          { task_id: 'task-held-proven', status: 'superseded', deliverable: 'evidence/held.md' },
          {
            task_id: 'task-next',
            status: 'planned',
            deliverable: 'evidence/next.md',
            dependencies: [],
          },
        ],
        null,
        2
      )
    );
    expect(tryAutoCompleteTaskFromEvidence(missionPath, 'task-held-proven')).toEqual({
      completed: false,
      reason: 'superseded by another task',
      cascaded: [],
    });
    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'task-next');
    expect(result.completed).toBe(true);
    expect(result.cascaded).toEqual([]);
    const tasks = readMissionNextTasks(missionPath);
    expect(tasks.find((task) => task.task_id === 'task-held-proven')?.status).toBe('superseded');
  });

  it('retires stale circular goal repairs for in-flight missions after the lifecycle evidence exists', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'repair-goal-satisfaction',
            status: 'planned',
            description:
              'Repair mission goal-satisfaction gate failure: Mission lifecycle reaches completed with verification and distillation.',
            deliverable: 'evidence/repair-goal-satisfaction.md',
            dependencies: [],
          },
          {
            task_id: 'repair-finish-exit',
            status: 'planned',
            description: 'Repair the exit gate after goal satisfaction.',
            deliverable: 'evidence/repair-finish-exit.md',
            dependencies: ['repair-goal-satisfaction'],
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence(
      'repair-finish-exit.md',
      '# Exit repair\nPrior lifecycle evidence verified.'
    );

    const gate = evaluateMissionFinishExitGate(missionPath, {
      status: 'validating',
      history: [{ event: 'VERIFY' }, { event: 'DISTILL' }],
    });
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(gate).toEqual({ ok: true, pendingTasks: [] });
    expect(tasks.every((task) => task.status === 'completed')).toBe(true);
  });

  it('records a completion reconciliation summary when finish succeeds', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Mission closeout complete.',
      success_criteria: ['The closeout note is saved'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    seedMissionEvidence('closeout.md', '# Closeout\nMission closeout complete.');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'task-1',
            status: 'completed',
            assigned_to: { role: 'operator', agent_id: 'implementation-architect' },
            description: 'Close out the mission',
            deliverable: 'evidence/closeout.md',
            target_path: 'evidence/closeout.md',
          },
        ],
        null,
        2
      )
    );

    const args = {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };

    await finishMission(missionId, false, args);

    expect(runMissionRetrospective).toHaveBeenCalledExactlyOnceWith(missionId);
    expect(safeExistsSync(`${missionPath}/mission-state.json`)).toBe(false);
    const state = JSON.parse(safeReadFile(archivedStatePath(), { encoding: 'utf8' }) as string);
    expect(state.status).toBe('archived');
    expect(state.context.mission_completion_summary).toMatchObject({
      requested_result: 'The closeout note is saved',
      satisfied: true,
      next_step: t('next_action:completion_next_step_proceed'),
    });
    expect(state.context.mission_completion_next_action).toMatchObject({
      title: t('next_action:completion_confirmed'),
      satisfied: true,
      // Persisted refs are repo-relative — the mission dir may sit on any host.
      evidence_refs: expect.arrayContaining([
        `active/missions/public/${missionId}/evidence/closeout.md`,
      ]),
    });
  });

  it('KL-04: waits (status unchanged) until a pr_review record is on origin/main, then ratifies without re-queueing', async () => {
    safeRmSync(promotionQueuePath, { force: true });
    try {
      prepareMissionState('completed', undefined, undefined, {
        requested_result: 'Mission closeout complete.',
        success_criteria: ['The closeout note is saved'],
        deliverable_kind: 'markdown',
        evidence_required: true,
        expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
        verification_method: 'self_check',
      });
      seedMissionEvidence('closeout.md', '# Closeout\nMission closeout complete.');
      safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));
      const promotedRef = 'knowledge/product/evolution/wisdom/generated/MEM-KL04-FINISH.md';
      enqueueMemoryPromotionCandidate({
        ...createMemoryPromotionCandidate({
          candidateId: 'MEM-KL04-FINISH',
          sourceType: 'mission',
          sourceRef: `mission:${missionId}`,
          knowledgeDomain: 'product',
          proposedMemoryKind: 'heuristic',
          summary: 'Knowledge promoted inside the mission PR is ratified by its merge.',
          evidenceRefs: [`active/missions/public/${missionId}/evidence/closeout.md`],
          sensitivityTier: 'public',
          status: 'promoted',
        }),
        approval_channel: 'pr_review',
        promoted_ref: promotedRef,
      });
      const originMain = 'f'.repeat(40);
      let merged = false;
      const gitRunner = (gitArgs: string[]) => {
        if (gitArgs[0] === 'rev-parse' && gitArgs.includes('origin/main^{commit}'))
          return { status: 0, stdout: `${originMain}\n`, stderr: '' };
        if (gitArgs[0] === 'cat-file' && gitArgs[2] === `${originMain}:${promotedRef}`)
          return { status: merged ? 0 : 1, stdout: '', stderr: '' };
        return { status: 1, stdout: '', stderr: `unexpected git ${gitArgs.join(' ')}` };
      };
      const args = {
        archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
        agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
        getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
        sealMission: async () => undefined,
        syncProjectLedgerIfLinked: async () => undefined,
        transitionStatus,
        gitRunner,
      };
      const stateBefore = String(
        safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' })
      );
      const snapshotsBefore = listSnapshots(missionId).length;

      await finishMission(missionId, false, args);

      // Blocked as an expected wait: state untouched (no reset to active),
      // no delivery intent snapshot, candidate not ratified, a failing gate
      // record explains why.
      expect(String(safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }))).toBe(
        stateBefore
      );
      expect(listSnapshots(missionId)).toHaveLength(snapshotsBefore);
      const blocked = listMemoryPromotionCandidates().filter(
        (candidate) => candidate.source_ref === `mission:${missionId}`
      );
      expect(blocked).toHaveLength(1);
      expect(blocked[0].ratified_commit).toBeUndefined();
      const gateFiles = safeReaddir(`${missionPath}/gates`).filter((name) =>
        name.startsWith('memory-ratification-')
      );
      expect(gateFiles).toHaveLength(1);
      expect(
        String(safeReadFile(`${missionPath}/gates/${gateFiles[0]}`, { encoding: 'utf8' }))
      ).toContain('"verdict": "fail"');

      // After merge + fetch, re-running finish ratifies and completes.
      merged = true;
      await finishMission(missionId, false, args);

      const archived = JSON.parse(
        safeReadFile(archivedStatePath(), { encoding: 'utf8' }) as string
      );
      expect(archived.status).toBe('archived');
      const after = listMemoryPromotionCandidates().filter(
        (candidate) => candidate.source_ref === `mission:${missionId}`
      );
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        candidate_id: 'MEM-KL04-FINISH',
        ratified_commit: originMain,
        ratification_target: 'origin/main',
      });
      expect(after[0].ratified_at).toBeTruthy();
    } finally {
      safeRmSync(promotionQueuePath, { force: true });
    }
  });

  function prepareKl04FinishFixture() {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Mission closeout complete.',
      success_criteria: ['The closeout note is saved'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    seedMissionEvidence('closeout.md', '# Closeout\nMission closeout complete.');
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));
    return {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };
  }

  function memoryRatificationGateRecords(): string[] {
    if (!safeExistsSync(`${missionPath}/gates`)) return [];
    return safeReaddir(`${missionPath}/gates`)
      .filter((name) => name.startsWith('memory-ratification-'))
      .map((name) => String(safeReadFile(`${missionPath}/gates/${name}`, { encoding: 'utf8' })));
  }

  it('KL-04: fails closed when the ratification check throws (status unchanged, no snapshot)', async () => {
    const args = prepareKl04FinishFixture();
    const stateBefore = String(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' })
    );
    const snapshotsBefore = listSnapshots(missionId).length;

    await finishMission(missionId, false, {
      ...args,
      ratifyMemory: () => {
        throw new Error('promotion queue unreadable');
      },
    });

    expect(String(safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }))).toBe(
      stateBefore
    );
    expect(listSnapshots(missionId)).toHaveLength(snapshotsBefore);
    const records = memoryRatificationGateRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toContain('"verdict": "fail"');
    expect(records[0]).toContain('promotion queue unreadable');
  });

  it('KL-04: blocks finish while a pr_review candidate is approved but never promoted', async () => {
    safeRmSync(promotionQueuePath, { force: true });
    try {
      const args = prepareKl04FinishFixture();
      enqueueMemoryPromotionCandidate({
        ...createMemoryPromotionCandidate({
          candidateId: 'MEM-KL04-UNPROMOTED',
          sourceType: 'mission',
          sourceRef: `mission:${missionId}`,
          knowledgeDomain: 'product',
          proposedMemoryKind: 'heuristic',
          summary: 'Approved PR-reviewed knowledge must reach the PR before finish.',
          evidenceRefs: [`active/missions/public/${missionId}/evidence/closeout.md`],
          sensitivityTier: 'public',
          status: 'approved',
        }),
        approval_channel: 'pr_review',
      });
      const stateBefore = String(
        safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' })
      );

      await finishMission(missionId, false, {
        ...args,
        gitRunner: () => ({ status: 1, stdout: '', stderr: 'git must not decide this case' }),
      });

      expect(String(safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }))).toBe(
        stateBefore
      );
      expect(
        listMemoryPromotionCandidates().find((c) => c.candidate_id === 'MEM-KL04-UNPROMOTED')
      ).toMatchObject({ status: 'approved' });
      const records = memoryRatificationGateRecords();
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"verdict": "fail"');
      expect(records[0]).toContain('approved but never promoted: MEM-KL04-UNPROMOTED');
    } finally {
      safeRmSync(promotionQueuePath, { force: true });
    }
  });

  it('finishes a repaired validating mission through the legal distilling transition', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Deliver mission outcome aligned to the vision.',
      success_criteria: ['Mission lifecycle reaches completed with verification and distillation.'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    const state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    state.status = 'validating';
    state.history = [
      { ts: new Date().toISOString(), event: 'VERIFY', note: 'Verified.' },
      { ts: new Date().toISOString(), event: 'DISTILL', note: 'Distilled.' },
    ];
    safeWriteFile(`${missionPath}/mission-state.json`, JSON.stringify(state, null, 2));
    seedMissionEvidence(
      'closeout.md',
      '# Closeout\nDeliver mission outcome aligned to the vision.'
    );
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));

    const nestedArtifact = 'evidence/nested/windows-archive.txt';
    safeWriteFile(path.join(missionPath, nestedArtifact), 'nested archive survives', {
      mkdir: true,
    });
    const archivePath = path.dirname(archivedStatePath());
    safeWriteFile(path.join(archivePath, 'stale.txt'), 'old archive', { mkdir: true });

    await finishMission(missionId, false, {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    });

    const archivedState = JSON.parse(
      safeReadFile(archivedStatePath(), { encoding: 'utf8' }) as string
    );
    expect(safeExistsSync(missionPath)).toBe(false);
    expect(safeReadFile(path.join(archivePath, nestedArtifact))).toBe('nested archive survives');
    expect(safeExistsSync(path.join(archivePath, 'stale.txt'))).toBe(false);
    expect(archivedState.status).toBe('archived');
    expect(
      archivedState.history.some((entry: { event?: string }) => entry.event === 'FINISH')
    ).toBe(true);
  });

  it('AL-03: finish closes the mission tree — cache deleted, report/evidence kept, git bundled + .git removed, closure audited', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Mission closeout complete.',
      success_criteria: ['The closeout note is saved'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    seedMissionEvidence('closeout.md', '# Closeout\nMission closeout complete.');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'task-1',
            status: 'completed',
            assigned_to: { role: 'operator', agent_id: 'implementation-architect' },
            description: 'Close out the mission',
            deliverable: 'evidence/closeout.md',
            target_path: 'evidence/closeout.md',
          },
        ],
        null,
        2
      )
    );
    // Disposable + keepable scoped artifacts (AL-02 layout) and their index.
    safeMkdir(`${missionPath}/artifacts/cache/tool-output`, { recursive: true });
    safeWriteFile(`${missionPath}/artifacts/cache/tool-output/big.log`, 'x'.repeat(64));
    safeMkdir(`${missionPath}/artifacts/report`, { recursive: true });
    safeWriteFile(`${missionPath}/artifacts/report/final.md`, '# Final deliverable');
    const missionRel = `active/missions/public/${missionId}`;
    safeWriteFile(
      `${missionPath}/artifacts/artifacts-index.jsonl`,
      [
        JSON.stringify({
          name: 'tool-output/big.log',
          artifact_class: 'cache',
          path: `${missionRel}/artifacts/cache/tool-output/big.log`,
          scope: { mission: missionId },
          scope_kind: 'mission',
          written_at: new Date().toISOString(),
        }),
        JSON.stringify({
          name: 'final.md',
          artifact_class: 'report',
          path: `${missionRel}/artifacts/report/final.md`,
          scope: { mission: missionId },
          scope_kind: 'mission',
          written_at: new Date().toISOString(),
        }),
      ].join('\n') + '\n'
    );
    // Real per-mission git repo so the KM-04 bundle step is exercised end to end.
    safeExec('git', ['init', '-q'], { cwd: missionPath });
    safeExec('git', ['add', '.'], { cwd: missionPath });
    safeExec(
      'git',
      ['-c', 'user.name=al03', '-c', 'user.email=al03@test', 'commit', '-q', '-m', 'init'],
      { cwd: missionPath }
    );
    // The quality gate requires mission-state latest_commit == mission repo HEAD.
    const missionHead = safeExec('git', ['rev-parse', 'HEAD'], { cwd: missionPath }).trim();
    const seededState = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    seededState.git.latest_commit = missionHead;
    safeWriteFile(`${missionPath}/mission-state.json`, JSON.stringify(seededState, null, 2));

    await finishMission(missionId, false, {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    });

    const archivePath = pathResolver.rootResolve(
      `active/shared/tmp/mission-archives/public/shared/${missionId}`
    );
    // Disposable classes deleted; deliverable/evidence kept; index rewritten.
    expect(safeExistsSync(`${archivePath}/artifacts/cache`)).toBe(false);
    expect(safeExistsSync(`${archivePath}/artifacts/report/final.md`)).toBe(true);
    expect(safeExistsSync(`${archivePath}/evidence/closeout.md`)).toBe(true);
    const archivedIndex = String(
      safeReadFile(`${archivePath}/artifacts/artifacts-index.jsonl`, { encoding: 'utf8' })
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(archivedIndex).toHaveLength(1);
    expect(archivedIndex[0].artifact_class).toBe('report');
    // KM-04: git history preserved as a bundle, nested .git removed.
    expect(safeExistsSync(`${archivePath}/evidence/mission-repo.bundle`)).toBe(true);
    expect(safeExistsSync(`${archivePath}/.git`)).toBe(false);
    // Idempotency marker travels with the archive.
    expect(safeExistsSync(`${archivePath}/evidence/mission-closure.json`)).toBe(true);

    const state = JSON.parse(safeReadFile(archivedStatePath(), { encoding: 'utf8' }) as string);
    expect(state.status).toBe('archived');
    expect(state.context.mission_artifact_closure).toMatchObject({
      status: 'closed',
      bundle_status: 'bundled',
    });

    // Deletion batch audited with the retention-catalog policy reference.
    const closureAudit = String(
      safeReadFile(pathResolver.sharedLogsAudit('mission-closure.jsonl'), { encoding: 'utf8' })
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((line) => line.mission === missionId);
    expect(closureAudit.length).toBeGreaterThan(0);
    const lastAudit = closureAudit[closureAudit.length - 1];
    expect(lastAudit).toMatchObject({
      event: 'MISSION_ARTIFACTS_CLOSED',
      policy_ref: 'knowledge/product/governance/storage-retention-catalog.json',
    });
    expect(lastAudit.deleted_directories).toContain(`${missionRel}/artifacts/cache`);
  });

  it('AL-03: a blocked finish (pending tasks) leaves the mission tree untouched — no closure, no marker, no audit', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Mission closeout complete.',
      success_criteria: ['The closeout note is saved'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'pending-task',
            status: 'planned',
            assigned_to: { role: 'implementer' },
            description: 'Not done yet',
            deliverable: 'evidence/never-written.md',
          },
        ],
        null,
        2
      )
    );
    safeMkdir(`${missionPath}/artifacts/cache/tool-output`, { recursive: true });
    safeWriteFile(`${missionPath}/artifacts/cache/tool-output/big.log`, 'keep-me-on-failure');
    const auditPath = pathResolver.sharedLogsAudit('mission-closure.jsonl');
    const auditLinesBefore = safeExistsSync(auditPath)
      ? String(safeReadFile(auditPath, { encoding: 'utf8' }))
          .trim()
          .split('\n').length
      : 0;

    await finishMission(missionId, false, {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    });

    // The finish was blocked by the exit gate: tree stays in place, cache
    // intact, no closure marker, no new audit record.
    expect(safeExistsSync(`${missionPath}/artifacts/cache/tool-output/big.log`)).toBe(true);
    expect(safeExistsSync(`${missionPath}/evidence/mission-closure.json`)).toBe(false);
    const auditLinesAfter = safeExistsSync(auditPath)
      ? String(safeReadFile(auditPath, { encoding: 'utf8' }))
          .trim()
          .split('\n').length
      : 0;
    expect(auditLinesAfter).toBe(auditLinesBefore);
  });

  it('goal satisfaction loop: dispatches gap tasks instead of completing, and escalates after max rounds', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Deliver the launch summary report',
      success_criteria: ['launch summary report saved as evidence'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    // evidence exists but does NOT satisfy the success criteria (字面は完了、目的は未達)
    seedMissionEvidence('notes.md', '# Unrelated working notes');
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));

    const args = {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };

    await finishMission(missionId, false, args);

    let state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    // NOT completed: handed back to the team with concrete gap tasks
    expect(state.status).toBe('active');
    expect(state.context.goal_reconciliation_round).toBe(1);
    expect(state.history.some((entry: any) => entry.event === 'GOAL_GAP_REALIGN')).toBe(true);
    // The dispatch records a fresh gate reason so the controller reports the
    // real outcome instead of "archive was not confirmed".
    expect(state.context.mission_finish_gate_last_reason).toContain('goal gaps remain (round 1/2)');
    expect(state.context.mission_finish_gate_last_reason).toContain('goal-gap-r1-1');
    expect(typeof state.context.mission_finish_gate_last_checked_at).toBe('string');
    const nextTasks = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    );
    const gapTask = nextTasks.find((task: any) => task.task_id === 'goal-gap-r1-1');
    expect(gapTask).toBeTruthy();
    expect(gapTask.assigned_to.role).toBe('implementer');
    expect(gapTask.acceptance_criteria.join(' ')).toContain('Deliver the launch summary report');
    const reviewTask = nextTasks.find((task: any) => task.task_id === 'goal-gap-r1-1-review');
    expect(reviewTask).toBeTruthy();
    expect(reviewTask.review_target).toBe('goal-gap-r1-1');
    const gateFiles = safeReaddir(`${missionPath}/gates`);
    expect(gateFiles.some((entry: string) => entry.includes('goal-satisfaction'))).toBe(true);

    // Exhausted rounds: the loop stops looping and escalates to the operator.
    state.context.goal_reconciliation_round = 2;
    state.status = 'completed';
    safeWriteFile(`${missionPath}/mission-state.json`, JSON.stringify(state, null, 2));
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));

    await finishMission(missionId, false, args);
    state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('paused');
    expect(state.context.mission_finish_gate_last_reason).toContain(
      'goal not satisfied after 2 gap-closing rounds'
    );
    expect(state.context.mission_finish_gate_requires_operator).toBe(true);
    const repairTasks = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    );
    expect(repairTasks.some((task: any) => task.task_id === 'repair-goal-satisfaction')).toBe(
      false
    );

    const failureCount = state.context.mission_finish_gate_failure_count;
    await finishMission(missionId, false, args);
    state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(state.status).toBe('paused');
    expect(state.context.mission_finish_gate_failure_count).toBe(failureCount);
  });

  it('pauses for operator action when lifecycle bookkeeping fails quality validation', async () => {
    prepareMissionState('completed', undefined, undefined, {
      requested_result: 'Mission closeout complete.',
      success_criteria: ['The closeout note is saved'],
      deliverable_kind: 'markdown',
      evidence_required: true,
      expected_artifacts: [{ kind: 'markdown', storage_class: 'mission' }],
      verification_method: 'self_check',
    });
    seedMissionEvidence('closeout.md', '# Closeout\nMission closeout complete.');
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'task-1',
            status: 'completed',
            assigned_to: { role: 'operator', agent_id: 'implementation-architect' },
            description: 'Close out the mission',
            deliverable: 'evidence/closeout.md',
            target_path: 'evidence/closeout.md',
          },
        ],
        null,
        2
      )
    );
    const state = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    state.git.latest_commit = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    safeWriteFile(`${missionPath}/mission-state.json`, JSON.stringify(state, null, 2));

    const args = {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };

    await finishMission(missionId, false, args);

    const updatedState = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    expect(updatedState.status).toBe('paused');
    expect(updatedState.context.mission_finish_gate_last_reason).toContain('latest_commit');
    expect(updatedState.context.mission_finish_gate_requires_operator).toBe(true);
    const nextTasks = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    ) as MissionTaskSnapshot[];
    expect(nextTasks.some((task) => task.task_id === 'repair-finish-quality')).toBe(false);
    expect(safeExistsSync(`${missionPath}/gates`)).toBe(true);
    const gateFiles = safeReaddir(`${missionPath}/gates`);
    expect(gateFiles.some((name: string) => name.startsWith('finish-quality-'))).toBe(true);
  });

  it('reopens only the invalidated artifact review task when its artifact hash changes', async () => {
    prepareMissionState('completed');
    const artifactPath = `${missionPath}/deliverables/reviewed.md`;
    const receiptPath = `${missionPath}/evidence/reviews/review-content-r1.json`;
    safeMkdir(path.dirname(artifactPath), { recursive: true });
    safeMkdir(path.dirname(receiptPath), { recursive: true });
    safeWriteFile(artifactPath, '# Reviewed content');
    const artifactReference = pathResolver.toRepoRelative(artifactPath);
    const reviewedHash = hashArtifactForReview(artifactPath);
    safeWriteFile(
      receiptPath,
      JSON.stringify(
        {
          kind: 'artifact-review-receipt',
          version: '1.0.0',
          review_id: 'review-content-r1',
          mission_id: missionId,
          review_task_id: 'review-content',
          review_target_task_id: 'implementation',
          artifact: { path: artifactReference, sha256: reviewedHash, kind: 'doc' },
          reviewer: {
            agent_id: 'independent-reviewer',
            team_role: 'reviewer',
            specialist_roles: ['content-reviewer'],
            independent_from: ['implementation-agent'],
            independence_verified: true,
          },
          verdict: 'approved',
          findings: [],
          acceptance_criteria: ['The artifact content is acceptable.'],
          reviewed_at: '2026-07-13T00:00:00.000Z',
        },
        null,
        2
      )
    );
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'implementation',
            status: 'completed',
            assigned_to: { role: 'implementer', agent_id: 'implementation-agent' },
            deliverable: 'deliverables/reviewed.md',
          },
          {
            task_id: 'review-content',
            status: 'completed',
            assigned_to: { role: 'reviewer', agent_id: 'independent-reviewer' },
            review_target: 'implementation',
            artifact_review_receipt: 'evidence/reviews/review-content-r1.json',
            artifact_review_profile: {
              artifact_path: artifactReference,
              artifact_sha256: reviewedHash,
              required_reviewer_roles: ['content-reviewer'],
              independence_required: true,
              implementer_agent_ids: ['implementation-agent'],
            },
          },
        ],
        null,
        2
      )
    );
    safeWriteFile(artifactPath, '# Content changed after review');
    const args = {
      archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
      agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
      getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
      sealMission: async () => undefined,
      syncProjectLedgerIfLinked: async () => undefined,
      transitionStatus,
    };

    await finishMission(missionId, false, args);

    const updatedState = JSON.parse(
      safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
    );
    const tasks = JSON.parse(
      safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }) as string
    ) as MissionTaskSnapshot[];
    expect(updatedState.status).toBe('active');
    expect(tasks.find((task) => task.task_id === 'implementation')?.status).toBe('completed');
    const reviewTask = tasks.find((task) => task.task_id === 'review-content');
    expect(reviewTask).toBeDefined();
    expect(reviewTask?.status).toBe('planned');
    expect(reviewTask?.artifact_review_receipt).toBeUndefined();
    expect(reviewTask?.last_review_invalidation?.reason).toContain(
      'invalidated by artifact change'
    );
    expect(tasks.some((task) => task.task_id === 'repair-finish-quality')).toBe(false);
  });

  it('rejects a directory replacing meeting evidence before customer delivery', () => {
    const previousCustomer = process.env.KYBERION_STANCE;
    process.env.KYBERION_STANCE = 'demo';
    try {
      const stanceRoot = customerResolver.stanceRoot('', process.env);
      if (!stanceRoot) throw new Error('Expected demo customer root to resolve.');
      safeMkdir(path.join(stanceRoot, 'deliverables'), { recursive: true });
      prepareMissionState('completed', 'meeting_facilitation', 'demo');
      safeMkdir(path.join(missionPath, 'evidence', 'minutes.md'), { recursive: true });

      expect(() =>
        publishMeetingDeliverablesIfNeeded({
          missionId,
          missionDir: missionPath,
          state: { mission_type: 'meeting_facilitation', tenant_slug: 'demo' },
          completionNextAction: {},
          traceCtx: createActuatorTrace('mission-lifecycle-test', 'publish-deliverables'),
        })
      ).toThrow('[DELIVERY_RESOURCE] evidence must be a regular file');
    } finally {
      if (previousCustomer === undefined) delete process.env.KYBERION_STANCE;
      else process.env.KYBERION_STANCE = previousCustomer;
    }
  });

  it('publishes meeting_facilitation deliverables into the active customer root on finish', async () => {
    const previousCustomer = process.env.KYBERION_STANCE;
    const previousTenant = process.env.KYBERION_TENANT;
    process.env.KYBERION_STANCE = 'demo';
    // The fixture declares tenant_slug 'demo'; a tenant-bound mission is only
    // visible to a process running under that tenant.
    process.env.KYBERION_TENANT = 'demo';
    try {
      const stanceRoot = customerResolver.stanceRoot('', process.env);
      if (!stanceRoot) throw new Error('Expected demo customer root to resolve.');
      safeMkdir(stanceRoot, { recursive: true });
      safeMkdir(path.join(stanceRoot, 'deliverables'), { recursive: true });

      prepareMissionState('completed', 'meeting_facilitation', 'demo', {
        requested_result: 'Meeting follow-up delivered to customer demo.',
        success_criteria: ['Minutes and action items are delivered'],
        deliverable_kind: 'delivery-pack',
        evidence_required: true,
        expected_artifacts: [{ kind: 'delivery-pack', storage_class: 'customer' }],
        verification_method: 'self_check',
      });
      seedMissionEvidence('minutes.md', '# Minutes\n\n## Summary\nFollow-up summary.\n');
      seedMissionEvidence(
        'action-items.jsonl',
        [
          JSON.stringify({
            item_id: 'AI-MTG-001',
            title: 'Confirm the proposal outline',
          }),
          JSON.stringify({
            item_id: 'AI-MTG-002',
            title: 'Send the revised list',
          }),
        ].join('\n')
      );
      seedMissionEvidence(
        'meeting-followup-pack.json',
        JSON.stringify({ kind: 'meeting-followup-delivery-pack', mission_id: missionId }, null, 2)
      );
      // The goal-satisfaction gate requires the evidence to actually state
      // that the success criteria hold — as a real delivery log would.
      seedMissionEvidence(
        'delivery-log.md',
        '# Delivery\n\nMinutes and action items are delivered to customer demo.\n'
      );
      safeWriteFile(
        `${missionPath}/NEXT_TASKS.json`,
        JSON.stringify(
          [
            {
              task_id: 'task-1',
              status: 'completed',
              assigned_to: { role: 'operator', agent_id: 'implementation-architect' },
              description: 'Close out the mission',
              deliverable: 'evidence/minutes.md',
              target_path: 'evidence/minutes.md',
            },
          ],
          null,
          2
        )
      );

      const args = {
        archiveDir: pathResolver.rootResolve('active/shared/tmp/mission-archives'),
        agentRuntimeEventPath: `${missionPath}/runtime-events.jsonl`,
        getGitHash: (cwd: string) => safeExec('git', ['rev-parse', 'HEAD'], { cwd }).trim(),
        sealMission: async () => undefined,
        syncProjectLedgerIfLinked: async () => undefined,
        transitionStatus,
      };

      await finishMission(missionId, false, args);

      const missionDeliverablesDir = path.join(stanceRoot, 'deliverables', missionId);
      expect(safeExistsSync(missionDeliverablesDir)).toBe(true);
      expect(safeExistsSync(path.join(missionDeliverablesDir, 'minutes.md'))).toBe(true);
      expect(safeExistsSync(path.join(missionDeliverablesDir, 'action-items.jsonl'))).toBe(true);
      expect(safeExistsSync(path.join(missionDeliverablesDir, 'delivery-summary.md'))).toBe(true);
      expect(safeExistsSync(path.join(missionDeliverablesDir, 'delivery-pack.json'))).toBe(true);

      const deliveryPack = JSON.parse(
        safeReadFile(path.join(missionDeliverablesDir, 'delivery-pack.json'), {
          encoding: 'utf8',
        }) as string
      );
      expect(deliveryPack).toMatchObject({
        kind: 'delivery-pack',
        pack_id: `${missionId}-meeting-delivery`,
      });
      expect(String(deliveryPack.summary)).toContain('customer demo');

      const deliveryLog = safeReadFile(
        path.join(stanceRoot, 'deliverables', 'delivery-log.jsonl'),
        {
          encoding: 'utf8',
        }
      ) as string;
      expect(deliveryLog).toContain(missionId);
      expect(deliveryLog).toContain('knowledge/personal/stances/demo/deliverables');
    } finally {
      if (previousCustomer === undefined) delete process.env.KYBERION_STANCE;
      else process.env.KYBERION_STANCE = previousCustomer;
      if (previousTenant === undefined) delete process.env.KYBERION_TENANT;
      else process.env.KYBERION_TENANT = previousTenant;
    }
  });
});

describe('tryAutoCompleteTaskFromEvidence', () => {
  it('never closes or cascades a task that waits for a customer decision (CD-09)', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          { task_id: 'design', status: 'planned', deliverable: 'evidence/design.json' },
          {
            task_id: 'release',
            status: 'planned',
            dependencies: ['design'],
            deliverable: 'evidence/release.json',
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('design.json', '{}');
    seedMissionEvidence('release.json', '{}');
    const statuses = () =>
      (
        JSON.parse(
          String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
        ) as MissionTaskSnapshot[]
      ).map((task) => task.status);
    // The task itself is held: nothing changes.
    expect(
      tryAutoCompleteTaskFromEvidence(missionPath, 'design', { isHeld: (id) => id === 'design' })
    ).toEqual({ completed: false, reason: 'awaiting a customer decision', cascaded: [] });
    expect(statuses()).toEqual(['planned', 'planned']);
    // A held dependent is not cascaded.
    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'design', {
      isHeld: (id) => id === 'release',
    });
    expect(result).toMatchObject({ completed: true, cascaded: [] });
    expect(statuses()).toEqual(['completed', 'planned']);
  });

  it('completes a normal (non-repair-prefixed) task once its deliverable exists and dependencies are done', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'alignment-requirements',
            status: 'completed',
            dependencies: [],
            deliverable: 'evidence/requirements-draft.json',
          },
          {
            task_id: 'planning-implementation-plan',
            status: 'planned',
            dependencies: ['alignment-requirements'],
            deliverable: 'evidence/implementation-plan.json',
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('implementation-plan.json', '{}');

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'planning-implementation-plan');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(true);
    expect(tasks.find((task) => task.task_id === 'planning-implementation-plan')?.status).toBe(
      'completed'
    );
  });

  it('does not complete a task whose deliverable file is missing', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'execution-implement',
            status: 'planned',
            dependencies: [],
            deliverable: 'evidence/implementation-report.md',
          },
        ],
        null,
        2
      )
    );

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'execution-implement');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(false);
    expect(tasks.find((task) => task.task_id === 'execution-implement')?.status).toBe('planned');
    // The reason names the file to write, not a generic "missing or not completed".
    expect(result.reason).toContain('evidence/implementation-report.md');
    expect(result.blockers).toEqual({ missing_deliverable: 'evidence/implementation-report.md' });
  });

  it('does not complete a task whose dependency is not yet completed, even if its own deliverable exists', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'upstream',
            status: 'planned',
            dependencies: [],
            deliverable: 'evidence/upstream.md',
          },
          {
            task_id: 'downstream',
            status: 'planned',
            dependencies: ['upstream'],
            deliverable: 'evidence/downstream.md',
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('downstream.md', '# Downstream done');

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'downstream');

    expect(result.completed).toBe(false);
    expect(result.reason).toContain('dependencies not completed: upstream (planned)');
    expect(result.blockers).toEqual({
      pending_dependencies: [{ task_id: 'upstream', status: 'planned' }],
    });
  });

  it('is a no-op for a task that is already completed', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'retrospective-retrospective',
            status: 'completed',
            dependencies: [],
            deliverable: 'evidence/retrospective.md',
          },
        ],
        null,
        2
      )
    );

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'retrospective-retrospective');

    expect(result).toEqual({ completed: false, reason: 'already completed', cascaded: [] });
  });

  it('returns completed:false for an unknown task_id', () => {
    safeWriteFile(`${missionPath}/NEXT_TASKS.json`, JSON.stringify([], null, 2));

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'does-not-exist');

    expect(result).toEqual({
      completed: false,
      reason: `task 'does-not-exist' not found in NEXT_TASKS.json`,
      cascaded: [],
    });
  });

  it('cascades: completing one task drains dependents whose deliverables already exist', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'gate-task',
            status: 'planned',
            dependencies: [],
            deliverable: 'evidence/gate.md',
          },
          {
            task_id: 'delivery-deliver',
            status: 'planned',
            dependencies: ['gate-task'],
            deliverable: 'evidence/delivery.md',
          },
          {
            task_id: 'retrospective-retrospective',
            status: 'planned',
            dependencies: ['delivery-deliver'],
            deliverable: 'evidence/retrospective.md',
          },
        ],
        null,
        2
      )
    );
    // All three deliverables exist, but only the first task was evidence'd —
    // the shape that used to leave delivery/retrospective stuck on 'planned'
    // until each was manually re-recorded.
    seedMissionEvidence('gate.md', '# done');
    seedMissionEvidence('delivery.md', '# done');
    seedMissionEvidence('retrospective.md', '# done');

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'gate-task');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(true);
    expect(result.cascaded).toEqual(['delivery-deliver', 'retrospective-retrospective']);
    expect(tasks.every((task) => task.status === 'completed')).toBe(true);
  });

  it('cascade does NOT complete a dependent whose own deliverable is missing', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'gate-task',
            status: 'planned',
            dependencies: [],
            deliverable: 'evidence/gate.md',
          },
          {
            task_id: 'delivery-deliver',
            status: 'planned',
            dependencies: ['gate-task'],
            deliverable: 'evidence/delivery.md',
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('gate.md', '# done');

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'gate-task');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(true);
    expect(result.cascaded).toEqual([]);
    expect(tasks.find((task) => task.task_id === 'delivery-deliver')?.status).toBe('planned');
  });

  it('does NOT complete a review-kind task just because its deliverable file exists — no receipt means no completion', () => {
    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'execution-implement',
            status: 'completed',
            dependencies: [],
            deliverable: 'evidence/implementation-report.md',
          },
          {
            task_id: 'self_review-code-review',
            status: 'planned',
            phase_kind: 'review',
            assigned_to: { role: 'reviewer' },
            review_target: 'execution-implement',
            dependencies: ['execution-implement'],
            deliverable: 'evidence/REVIEW-execution-implement.md',
          },
        ],
        null,
        2
      )
    );
    // Exactly the incident that prompted this fix: a bare placeholder file,
    // no ArtifactReviewReceipt at all.
    seedMissionEvidence('REVIEW-execution-implement.md', '# review\napproved');

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'self_review-code-review');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(false);
    expect(tasks.find((task) => task.task_id === 'self_review-code-review')?.status).toBe(
      'planned'
    );
  });

  it('completes a review-kind task once a real, independent ArtifactReviewReceipt exists', () => {
    safeMkdir(`${missionPath}/evidence`, { recursive: true });
    const artifactRelPath = 'evidence/implementation-report.md';
    safeWriteFile(`${missionPath}/${artifactRelPath}`, '# report\nDone.');
    const sha256 = hashArtifactForReview(`${missionPath}/${artifactRelPath}`);
    const artifactRepoRelPath = pathResolver.toRepoRelative(`${missionPath}/${artifactRelPath}`);

    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'execution-implement',
            status: 'completed',
            dependencies: [],
            deliverable: artifactRelPath,
          },
          {
            task_id: 'self_review-code-review',
            status: 'planned',
            phase_kind: 'review',
            assigned_to: { role: 'reviewer' },
            review_target: 'execution-implement',
            dependencies: ['execution-implement'],
            deliverable: 'evidence/REVIEW-execution-implement.md',
            artifact_review_receipt: 'evidence/reviews/self_review-code-review-r1.json',
            artifact_review_profile: {
              artifact_kind: inferArtifactReviewKind(artifactRelPath),
              artifact_path: artifactRepoRelPath,
              artifact_sha256: sha256,
              required_reviewer_roles: [],
              independence_required: true,
              implementer_agent_ids: ['implementer-agent'],
            },
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('REVIEW-execution-implement.md', '# review\napproved');

    const receipt = buildArtifactReviewReceipt({
      reviewId: 'self_review-code-review-r1',
      missionId,
      reviewTaskId: 'self_review-code-review',
      reviewTargetTaskId: 'execution-implement',
      artifact: {
        path: artifactRepoRelPath,
        sha256,
        kind: inferArtifactReviewKind(artifactRelPath),
      },
      reviewerAgentId: 'independent-reviewer-agent',
      reviewerTeamRole: 'reviewer',
      specialistRoles: ['reviewer'],
      independentFrom: ['implementer-agent'],
      findings: [],
      acceptanceCriteria: ['Reviewed for correctness.'],
    });
    safeMkdir(`${missionPath}/evidence/reviews`, { recursive: true });
    safeWriteFile(
      `${missionPath}/evidence/reviews/self_review-code-review-r1.json`,
      JSON.stringify(receipt, null, 2)
    );

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'self_review-code-review');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(true);
    expect(tasks.find((task) => task.task_id === 'self_review-code-review')?.status).toBe(
      'completed'
    );
  });

  it('does NOT complete a review-kind task when the receipt reviewer is the same as the implementer', () => {
    safeMkdir(`${missionPath}/evidence`, { recursive: true });
    const artifactRelPath = 'evidence/implementation-report.md';
    safeWriteFile(`${missionPath}/${artifactRelPath}`, '# report\nDone.');
    const sha256 = hashArtifactForReview(`${missionPath}/${artifactRelPath}`);
    const artifactRepoRelPath = pathResolver.toRepoRelative(`${missionPath}/${artifactRelPath}`);

    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'execution-implement',
            status: 'completed',
            dependencies: [],
            deliverable: artifactRelPath,
          },
          {
            task_id: 'self_review-code-review',
            status: 'planned',
            phase_kind: 'review',
            assigned_to: { role: 'reviewer' },
            review_target: 'execution-implement',
            dependencies: ['execution-implement'],
            deliverable: 'evidence/REVIEW-execution-implement.md',
            artifact_review_receipt: 'evidence/reviews/self_review-code-review-r1.json',
            artifact_review_profile: {
              artifact_kind: inferArtifactReviewKind(artifactRelPath),
              artifact_path: artifactRepoRelPath,
              artifact_sha256: sha256,
              required_reviewer_roles: [],
              independence_required: true,
              // Same agent that implemented it — this is exactly the case
              // real independence checking must reject.
              implementer_agent_ids: ['same-agent'],
            },
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('REVIEW-execution-implement.md', '# review\napproved');

    const receipt = buildArtifactReviewReceipt({
      reviewId: 'self_review-code-review-r1',
      missionId,
      reviewTaskId: 'self_review-code-review',
      reviewTargetTaskId: 'execution-implement',
      artifact: {
        path: artifactRepoRelPath,
        sha256,
        kind: inferArtifactReviewKind(artifactRelPath),
      },
      reviewerAgentId: 'same-agent',
      reviewerTeamRole: 'reviewer',
      specialistRoles: ['reviewer'],
      independentFrom: ['same-agent'],
      findings: [],
      acceptanceCriteria: ['Reviewed for correctness.'],
    });
    safeMkdir(`${missionPath}/evidence/reviews`, { recursive: true });
    safeWriteFile(
      `${missionPath}/evidence/reviews/self_review-code-review-r1.json`,
      JSON.stringify(receipt, null, 2)
    );

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'self_review-code-review');
    const tasks = JSON.parse(
      String(safeReadFile(`${missionPath}/NEXT_TASKS.json`, { encoding: 'utf8' }))
    ) as Array<{ task_id?: string; status?: string }>;

    expect(result.completed).toBe(false);
    expect(tasks.find((task) => task.task_id === 'self_review-code-review')?.status).toBe(
      'planned'
    );
  });

  it('does NOT complete a review-kind task when the receipt has blocking findings', () => {
    safeMkdir(`${missionPath}/evidence`, { recursive: true });
    const artifactRelPath = 'evidence/implementation-report.md';
    safeWriteFile(`${missionPath}/${artifactRelPath}`, '# report\nDone.');
    const sha256 = hashArtifactForReview(`${missionPath}/${artifactRelPath}`);
    const artifactRepoRelPath = pathResolver.toRepoRelative(`${missionPath}/${artifactRelPath}`);

    safeWriteFile(
      `${missionPath}/NEXT_TASKS.json`,
      JSON.stringify(
        [
          {
            task_id: 'execution-implement',
            status: 'completed',
            dependencies: [],
            deliverable: artifactRelPath,
          },
          {
            task_id: 'self_review-code-review',
            status: 'planned',
            phase_kind: 'review',
            assigned_to: { role: 'reviewer' },
            review_target: 'execution-implement',
            dependencies: ['execution-implement'],
            deliverable: 'evidence/REVIEW-execution-implement.md',
            artifact_review_receipt: 'evidence/reviews/self_review-code-review-r1.json',
            artifact_review_profile: {
              artifact_kind: inferArtifactReviewKind(artifactRelPath),
              artifact_path: artifactRepoRelPath,
              artifact_sha256: sha256,
              required_reviewer_roles: [],
              independence_required: true,
              implementer_agent_ids: ['implementer-agent'],
            },
          },
        ],
        null,
        2
      )
    );
    seedMissionEvidence('REVIEW-execution-implement.md', '# review\nchanges requested');

    const receipt = buildArtifactReviewReceipt({
      reviewId: 'self_review-code-review-r1',
      missionId,
      reviewTaskId: 'self_review-code-review',
      reviewTargetTaskId: 'execution-implement',
      artifact: {
        path: artifactRepoRelPath,
        sha256,
        kind: inferArtifactReviewKind(artifactRelPath),
      },
      reviewerAgentId: 'independent-reviewer-agent',
      reviewerTeamRole: 'reviewer',
      specialistRoles: ['reviewer'],
      independentFrom: ['implementer-agent'],
      findings: [
        { severity: 'blocking', category: 'correctness', description: 'Off-by-one in resolver' },
      ],
      acceptanceCriteria: ['Reviewed for correctness.'],
    });
    expect(receipt.verdict).toBe('changes_requested');
    safeMkdir(`${missionPath}/evidence/reviews`, { recursive: true });
    safeWriteFile(
      `${missionPath}/evidence/reviews/self_review-code-review-r1.json`,
      JSON.stringify(receipt, null, 2)
    );

    const result = tryAutoCompleteTaskFromEvidence(missionPath, 'self_review-code-review');

    expect(result.completed).toBe(false);
  });

  it('opt-in change-level routing pauses on L1 wrong_direction re-entry while keeping default legacy active', async () => {
    const reentryDir = pathResolver.rootResolve(
      `active/shared/coordination/review-reentry/${missionId}`
    );
    try {
      // 1. Default OFF: reenterMissionFromReview creates legacy goal-gap tasks and keeps status active.
      prepareMissionState('completed');
      writeGovernedArtifactJson(
        'mission_controller',
        `active/shared/coordination/review-reentry/${missionId}/req-off.json`,
        {
          request_id: 'req-off',
          mission_id: missionId,
          artifact_id: 'brief-v1',
          verdict: 'reject',
          reason_category: 'wrong_direction',
          comment: 'Goal does not match user expectation',
          reviewer: 'human:test',
          requested_at: '2026-11-21T00:00:00.000Z',
          status: 'pending',
        }
      );
      const offRes = await reenterMissionFromReview(missionId);
      expect(offRes).toEqual({
        status: 'reentered',
        gapTaskIds: ['goal-gap-r1-1', 'goal-gap-r1-1-review'],
      });
      const offState = JSON.parse(
        safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
      );
      expect(offState.status).toBe('active');

      // 2. Opt-in ON: wrong_direction routes to L1 product_strategist alignment and pauses mission.
      offState.status = 'completed';
      offState.context = {
        ...(offState.context || {}),
        requirements_change_level_routing: true,
      };
      safeWriteFile(`${missionPath}/mission-state.json`, JSON.stringify(offState, null, 2));
      writeGovernedArtifactJson(
        'mission_controller',
        `active/shared/coordination/review-reentry/${missionId}/req-on.json`,
        {
          request_id: 'req-on',
          mission_id: missionId,
          artifact_id: 'brief-v2',
          verdict: 'reject',
          reason_category: 'wrong_direction',
          comment: 'Re-align before editing code',
          reviewer: 'human:test',
          requested_at: '2026-11-21T01:00:00.000Z',
          status: 'pending',
        }
      );
      const onRes = await reenterMissionFromReview(missionId);
      expect(onRes).toEqual({
        status: 'reentered',
        gapTaskIds: ['review-l1-r2-1', 'review-l1-r2-1-review'],
      });
      const onState = JSON.parse(
        safeReadFile(`${missionPath}/mission-state.json`, { encoding: 'utf8' }) as string
      );
      expect(onState.status).toBe('paused');
      expect(onState.context.alignment_reapproval_required).toBe(true);
      expect(onState.context.review_reentry_highest_level).toBe('L1_goal_purpose');
      const tasks = readMissionNextTasks(missionPath);
      expect(tasks.find((t) => t.task_id === 'review-l1-r2-1')?.assigned_to).toEqual({
        role: 'product_strategist',
      });
    } finally {
      safeRmSync(reentryDir, { recursive: true, force: true });
    }
  });
});
