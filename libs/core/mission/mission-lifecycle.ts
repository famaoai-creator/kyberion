/**
 * libs/core/mission/mission-lifecycle.ts
 * Delegation, verification, import, and finalization helpers for missions.
 */

import * as path from 'node:path';
import { pendingHumanHolds } from './mission-gate-hold-proof.js';
import {
  addInboxEntry,
  normalizeStoredInboxPaths,
  repointMissionInboxPaths,
} from '../task/deliverable-inbox.js';
import { notifyOperator } from '../surface/operator-notifications.js';
import { runMissionRetrospective } from './mission-retrospective.js';
import * as pathResolver from '../path-resolver.js';
import { findMissionPath } from '../path-resolver.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';
import { getRegisteredEnvBool, getRegisteredEnvText } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import { readTextFile } from '../foundation/text.js';
import { createActuatorTrace, finalizeActuatorTrace } from '../actuator/actuator-trace.js';
import {
  buildCompletionNextAction,
  type CompletionReconciliation,
} from '../surface/next-action.js';
import {
  buildReviewGapText,
  listPendingReviewReentryRequests,
  markReviewReentryProcessed,
} from '../workforce/review-reentry.js';
import { dispatchReviewReentryWithPolicy } from './mission-reentry-routing.js';
import { ledger } from '../governance/ledger.js';
import { logger } from '../core.js';
import { t } from '../localization/t.js';
import { latestSnapshot } from '../intent/intent-snapshot-store.js';
import {
  countQueuedMemoryPromotionCandidates,
  listMemoryPromotionCandidates,
  queueMissionMemoryPromotionCandidate,
} from '../knowledge/memory-promotion-queue.js';
import {
  ratifyPrReviewedMemoryCandidates,
  type GitRunner,
} from '../knowledge/memory-promotion-git.js';
import { summarizeReviewGateVerdicts } from './mission-review-gates.js';
import {
  assertSafeRepositoryPath,
  safeExec,
  safeExistsSync,
  safeMkdir,
  safeMoveSync,
  safeRmSync,
} from '../secure-io.js';
import { recordMissionGateOverride, writeMissionGateRecord } from './mission-gate-engine.js';
import { closeMissionArtifacts } from './mission-artifact-closure.js';
import {
  promoteMissionArtifactsToOwnerFloor,
  promoteMissionArtifactsToProject,
} from './mission-artifact-promotion.js';
import {
  reconcileCompletion,
  reconcileCompletionStructurally,
} from '../intent/intent-reconciliation.js';
import { loadMissionStateIncludingArchive, loadState, saveState } from './mission-state.js';
import type { MissionState } from './mission-types.js';
import {
  buildMissionCompletionReconciliationInput,
  collectMissionEvidence,
  extractPromotableMissionMemory,
  isTaskClosedForGate,
  isTaskDeliverableSatisfied,
  isTaskProvenSuperseded,
  isTaskSuperseded,
  MISSION_TASK_CLOSED_STATUSES,
  MISSION_TASK_COMPLETED_STATUSES,
  publishMeetingDeliverablesIfNeeded,
  supersededTaskRefusal,
  readMissionNextTasks,
  tryAutoCompleteTaskFromEvidence,
  updateMissionMemorySidecar,
  upsertGoalGapTasks,
  upsertMissionGateRepairTask,
  writeMissionNextTasks,
} from './mission-lifecycle-completion.js';

export {
  buildMissionCompletionReconciliationInput,
  collectMissionEvidence,
  readMissionNextTasks,
  writeMissionNextTasks,
  isTaskProvenSuperseded,
  isTaskSuperseded,
  MISSION_TASK_CLOSED_STATUSES,
  MISSION_TASK_COMPLETED_STATUSES,
  supersededTaskRefusal,
  tryAutoCompleteTaskFromEvidence,
};
export type {
  MissionCompletionReconciliationContext,
  TaskCompletionBlockers,
} from './mission-lifecycle-completion.js';
export {
  delegateMission,
  importMission,
  pauseMission,
  cancelMission,
  repairLegacyMissionState,
  grantMissionAccess,
  grantMissionSudo,
} from './mission-lifecycle-operator-actions.js';
import {
  recordAgentRuntimeEvent,
  updateTrustScore,
  validateMissionQuality,
} from './mission-governance.js';
import {
  emitMissionLifecycleIntentSnapshot,
  evaluateMissionIntentDrift,
} from './mission-intent-delta.js';
import { matchesIntentPhrase } from '../intent/intent-phrase-lexicon.js';

function isLifecycleClosureGap(gap: string): boolean {
  const normalized = gap.toLowerCase();
  const mentionsLifecycle = matchesIntentPhrase(normalized, 'mission_lifecycle.gap_lifecycle');
  const mentionsCompletion = matchesIntentPhrase(normalized, 'mission_lifecycle.gap_completion');
  const mentionsVerification = matchesIntentPhrase(
    normalized,
    'mission_lifecycle.gap_verification'
  );
  const mentionsDistillation = matchesIntentPhrase(
    normalized,
    'mission_lifecycle.gap_distillation'
  );
  return mentionsLifecycle && mentionsCompletion && mentionsVerification && mentionsDistillation;
}

function hasLifecycleClosureEvidence(state: {
  status?: string;
  history?: Array<{ event?: string }>;
}): boolean {
  const historyEvents = new Set(
    (state.history || []).map((entry) => String(entry.event || '').toUpperCase())
  );
  return (
    ['completed', 'distilling', 'validating'].includes(String(state.status || '').toLowerCase()) &&
    historyEvents.has('VERIFY') &&
    historyEvents.has('DISTILL')
  );
}

/**
 * Completion reconciliation runs immediately before the lifecycle transitions
 * to archived. A success condition that asks the mission itself to be
 * completed/verified/distilled is therefore circular if it is judged only
 * from deliverable text. Resolve that process-only criterion from canonical
 * lifecycle state and history, while leaving real outcome gaps untouched.
 */
export function reconcileLifecycleClosureCriteria(
  reconciliation: CompletionReconciliation,
  state: { status?: string; history?: Array<{ event?: string }> }
): CompletionReconciliation {
  if (!hasLifecycleClosureEvidence(state)) {
    return reconciliation;
  }

  const remainingGaps = reconciliation.gaps.filter((gap) => !isLifecycleClosureGap(gap));
  if (remainingGaps.length === reconciliation.gaps.length) return reconciliation;

  return {
    ...reconciliation,
    satisfied: remainingGaps.length === 0,
    delivered: Array.from(
      new Set([
        ...reconciliation.delivered,
        'mission lifecycle verification and distillation recorded',
      ])
    ),
    gaps: remainingGaps,
    confidence: remainingGaps.length === 0 ? Math.max(reconciliation.confidence, 0.92) : 0.62,
  };
}

export function evaluateMissionFinishExitGate(
  missionDir: string,
  state?: { status?: string; history?: Array<{ event?: string }> },
  trustedMissionId?: string
): {
  ok: boolean;
  reason?: string;
  pendingTasks: string[];
} {
  // A superseded task (supersede-task, human-approved) is closed; its
  // replacement still has to complete.
  const closedStatuses = MISSION_TASK_CLOSED_STATUSES;
  const isRepairTask = (task: Record<string, unknown>): boolean => {
    const taskId = String(task.task_id || '');
    return taskId.startsWith('repair-') || taskId.startsWith('goal-gap-');
  };
  let nextTasks = readMissionNextTasks(missionDir);
  if (nextTasks.some(isRepairTask)) {
    // Resolved on the board read under its writer lease, so a worker's status
    // write since the read above is kept.
    writeMissionNextTasks(missionDir, (onDisk) => {
      nextTasks = onDisk;
      const statusByTaskId = new Map(
        onDisk.map((task) => [
          String(task.task_id || ''),
          String(task.status || 'planned').toLowerCase(),
        ])
      );
      let autoResolvedTaskState = false;
      for (const task of onDisk) {
        if (!isRepairTask(task)) continue;
        // A superseded repair task is never auto-resolved (that would erase the
        // record); an unproven one still counts as pending below.
        if (isTaskSuperseded(task)) continue;
        const taskId = String(task.task_id || '');
        const staleCircularGoalRepair =
          taskId === 'repair-goal-satisfaction' &&
          Boolean(state) &&
          hasLifecycleClosureEvidence(state || {}) &&
          isLifecycleClosureGap(String(task.description || ''));
        if (
          isTaskDeliverableSatisfied(missionDir, task, statusByTaskId) ||
          staleCircularGoalRepair
        ) {
          task.status = 'completed';
          statusByTaskId.set(taskId, 'completed');
          autoResolvedTaskState = true;
        }
      }
      return autoResolvedTaskState ? onDisk : undefined;
    });
  }
  const pendingTasks = nextTasks
    .filter((task) => {
      const status = String(task.status || 'planned').toLowerCase();
      return (
        !closedStatuses.has(status) || !isTaskClosedForGate(missionDir, task, 'the finish gate')
      );
    })
    .map((task) => String(task.task_id || task.description || 'unknown-task'));

  // A required human hold must be decided by a person (approval proof), even
  // when every task is closed — e.g. tasks closed before the hold existed.
  // The anchor is keyed by the mission id: take it from the caller (the
  // resolved mission) or the mission directory, never from mission-state.json,
  // which the agent can rewrite.
  const missionId = (trustedMissionId || path.basename(missionDir)).trim().toUpperCase();
  // The audit-chain anchor (recorded at planning) holds the mission even when
  // its local anchors were rewritten; an unreadable chain fails closed.
  let pendingHolds: ReturnType<typeof pendingHumanHolds>;
  try {
    pendingHolds = pendingHumanHolds(missionId, missionDir, { auditAnchor: true });
  } catch (error) {
    return {
      ok: false,
      reason:
        `The required human holds of ${missionId} could not be checked: the audit chain is unreadable ` +
        `(${error instanceof Error ? error.message : String(error)}). Run \`pnpm audit:verify\` and repair the chain (or, when the error is a scope denial, run finish with an identity allowed to read the audit chain), then re-run finish.`,
      pendingTasks,
    };
  }
  if (pendingHolds.length > 0) {
    return {
      ok: false,
      reason:
        `Human holds not approved: ${pendingHolds
          .map((hold) =>
            hold.reason === 'gate_definition_missing'
              ? `${hold.gateId} (its gate definition is missing — run \`pnpm mission plan-tasks ${missionId}\` to restore the workflow's gates; if mission-state.json no longer names the workflow, restore it from the mission's git history first)`
              : `${hold.gateId} (${hold.reason})`
          )
          .join(', ')}. ` +
        `Run \`pnpm mission gate-pass ${missionId} <GATE_ID> --request-approval\`, have the person ` +
        'approve it with `pnpm kyberion approvals --approve <id>`, then pass the gate with ' +
        '`--approval-request-id <id>`.',
      pendingTasks,
    };
  }

  if (pendingTasks.length > 0) {
    return {
      ok: false,
      reason:
        `Pending tasks remain: ${pendingTasks.join(', ')}. ` +
        'checkpoint/record-evidence only append to the execution ledger — they do not flip ' +
        'NEXT_TASKS.json task status. If this work was completed directly (not dispatched via ' +
        'dispatch-workitems), run `mission_controller reconcile-work <MISSION_ID> --manifest <path>` ' +
        '(see knowledge/product/governance/phases/execution.md) to adopt it before finishing.',
      pendingTasks,
    };
  }

  return { ok: true, pendingTasks: [] };
}

function recordMissionFinishGateFailure(input: {
  missionId: string;
  state: any;
  missionDir: string;
  gateId: string;
  reason: string;
  agentRuntimeEventPath: string;
  pendingTasks: string[];
  repairStrategy?: 'task' | 'operator' | 'existing_tasks' | 'artifact_review';
  actionTaskIds?: string[];
}): string {
  const now = nowIso();
  const context = input.state.context || {};
  const failureCount = Number(context.mission_finish_gate_failure_count || 0) + 1;
  const requiresOperator = input.repairStrategy === 'operator';
  const resumesExistingWork =
    input.repairStrategy === 'existing_tasks' || input.repairStrategy === 'artifact_review';
  const shouldRealign =
    !requiresOperator &&
    !resumesExistingWork &&
    failureCount >= 2 &&
    input.state.status === 'validating';
  const nextStatus = requiresOperator
    ? 'paused'
    : resumesExistingWork || shouldRealign
      ? 'active'
      : 'validating';

  input.state.context = {
    ...context,
    mission_finish_gate_failure_count: failureCount,
    mission_finish_gate_last_reason: input.reason,
    mission_finish_gate_last_checked_at: now,
    mission_finish_gate_requires_operator: requiresOperator,
  };
  const repairTaskIds =
    requiresOperator || resumesExistingWork
      ? []
      : upsertMissionGateRepairTask({
          missionDir: input.missionDir,
          gateId: input.gateId,
          reason: input.reason,
          pendingTasks: input.pendingTasks,
        });
  const actionTaskIds = input.actionTaskIds || repairTaskIds;
  input.state.status = nextStatus;
  input.state.history.push({
    ts: now,
    event: requiresOperator
      ? 'OPERATOR_DECISION_REQUIRED'
      : input.repairStrategy === 'artifact_review'
        ? 'ARTIFACT_REVIEW_REQUIRED'
        : input.repairStrategy === 'existing_tasks'
          ? 'WORK_REMAINS'
          : shouldRealign
            ? 'REALIGN'
            : 'EXIT_GATE_FAIL',
    note: requiresOperator
      ? `Autonomous finish retries exhausted; operator decision required. Reason: ${input.reason}`
      : input.repairStrategy === 'artifact_review'
        ? `Artifact review task reopened without changing its reviewed implementation. Reason: ${input.reason}`
        : input.repairStrategy === 'existing_tasks'
          ? `Finish stopped because existing work remains; no synthetic repair task was created. Reason: ${input.reason}`
          : shouldRealign
            ? `Finish gate failed ${failureCount} times; realigning to active. Reason: ${input.reason}`
            : `Finish gate failed. Reason: ${input.reason}`,
  });
  recordAgentRuntimeEvent(input.agentRuntimeEventPath, {
    event: requiresOperator
      ? 'MISSION_FINISH_OPERATOR_DECISION_REQUIRED'
      : input.repairStrategy === 'artifact_review'
        ? 'MISSION_ARTIFACT_REVIEW_REQUIRED'
        : input.repairStrategy === 'existing_tasks'
          ? 'MISSION_WORK_REMAINS'
          : shouldRealign
            ? 'MISSION_REALIGN_REQUESTED'
            : 'MISSION_FINISH_GATE_FAILED',
    mission_id: input.missionId,
    gate_id: input.gateId,
    failure_count: failureCount,
    reason: input.reason,
    next_status: input.state.status,
    repair_task_ids: repairTaskIds,
    action_task_ids: actionTaskIds,
  });
  void notifyOperator('mission_failed', {
    title: `Mission ${input.missionId} blocked at ${input.gateId}`,
    body: input.reason,
    link_hint: `pnpm mission status ${input.missionId}`,
    correlation_id: `${input.missionId}:${input.gateId}`,
  });
  const gatePath = recordMissionGateOverride({
    missionId: input.missionId,
    gateId: input.gateId,
    outcome: 'rejected',
    note: input.reason,
    actorId: 'mission_controller',
    evidenceDir: path.join(input.missionDir, 'gates'),
  });
  input.state.context = {
    ...(input.state.context || {}),
    mission_finish_gate_last_path: gatePath,
  };
  return gatePath;
}

function reopenArtifactReviewTasks(input: {
  missionDir: string;
  taskIds: string[];
  reason: string;
}): string[] {
  const taskIds = new Set(input.taskIds);
  if (taskIds.size === 0) return [];
  const reopened: string[] = [];
  const invalidatedAt = nowIso();
  writeMissionNextTasks(input.missionDir, (tasks) => {
    for (const task of tasks) {
      const taskId = String(task.task_id || '');
      if (!taskIds.has(taskId)) continue;
      task.status = 'planned';
      delete task.artifact_review_receipt;
      delete task.reconciliation;
      task.last_review_invalidation = {
        invalidated_at: invalidatedAt,
        reason: input.reason,
      };
      reopened.push(taskId);
    }
    return reopened.length > 0 ? tasks : undefined;
  });
  return reopened;
}

function recordMissionIntentDriftGateFailure(input: {
  missionId: string;
  state: any;
  missionDir: string;
  reason: string;
  agentRuntimeEventPath: string;
}): string {
  const now = nowIso();
  const context = input.state.context || {};
  const failureCount = Number(context.intent_drift_gate_failure_count || 0) + 1;
  const nextStatus =
    input.state.status === 'active' || input.state.status === 'validating'
      ? 'validating'
      : input.state.status;

  input.state.context = {
    ...context,
    intent_drift_gate_failure_count: failureCount,
    intent_drift_gate_last_reason: input.reason,
    intent_drift_gate_last_checked_at: now,
  };
  const repairTaskIds = upsertMissionGateRepairTask({
    missionDir: input.missionDir,
    gateId: 'intent-drift',
    reason: input.reason,
    pendingTasks: [],
  });
  input.state.status = nextStatus;
  input.state.history.push({
    ts: now,
    event: 'REALIGN',
    note: `Intent drift detected; realigning mission. Reason: ${input.reason}`,
  });
  recordAgentRuntimeEvent(input.agentRuntimeEventPath, {
    event: 'MISSION_INTENT_DRIFT_BLOCKED',
    mission_id: input.missionId,
    gate_id: 'intent-drift',
    failure_count: failureCount,
    reason: input.reason,
    next_status: input.state.status,
    repair_task_ids: repairTaskIds,
  });
  const gatePath = recordMissionGateOverride({
    missionId: input.missionId,
    gateId: 'intent-drift',
    outcome: 'rejected',
    note: input.reason,
    actorId: 'mission_controller',
    evidenceDir: path.join(input.missionDir, 'gates'),
  });
  input.state.context = {
    ...(input.state.context || {}),
    intent_drift_gate_last_path: gatePath,
  };
  return gatePath;
}

function maybeRunVolatileGc(
  upperId: string,
  state: Pick<MissionState, 'tier' | 'tenant_slug'>,
  traceCtx: ReturnType<typeof createActuatorTrace>
): void {
  try {
    const runnerPath = pathResolver.rootResolve('dist/scripts/run_pipeline.js');
    if (!safeExistsSync(runnerPath)) {
      logger.warn(
        `⚠️ [VOLATILE_GC] skipped for ${upperId}: dist/scripts/run_pipeline.js not found.`
      );
      traceCtx.addEvent('volatile_gc.skipped', { reason: 'runner_not_built' });
      return;
    }
    traceCtx.startSpan('mission:volatile-gc');
    safeExec(process.execPath, [runnerPath, '--input', 'pipelines/volatile-gc.json'], {
      cwd: pathResolver.rootDir(),
      timeoutMs: 120000,
      env: {
        MISSION_ID: upperId,
        KYBERION_TENANT: state.tenant_slug ?? '',
        KYBERION_TIER: state.tier,
      },
    });
    traceCtx.endSpan('ok');
  } catch (err: any) {
    logger.warn(`⚠️ [VOLATILE_GC] skipped for ${upperId}: ${err?.message || err}`);
    traceCtx.endSpan('error', err?.message || String(err));
  }
}

export interface VerifyMissionOptions {
  /** Reason to verify despite open tasks; recorded in mission history. */
  allowOpenTasks?: string;
}

/** Statuses that do not keep a mission from being verified, beyond closed-for-gate. */
const VERIFY_IGNORED_TASK_STATUSES: ReadonlySet<string> = new Set(['skipped', 'cancelled']);
/**
 * Phases that legitimately close after `verify` (review.md: verify → distill
 * before the PR; delivery and the retrospective follow). The finish gate
 * still requires them.
 */
const VERIFY_POST_PHASES: ReadonlySet<string> = new Set(['delivery', 'retrospective']);

/**
 * NEXT_TASKS.json tasks that are not closed (completed, proven-superseded,
 * skipped or cancelled), excluding post-verify phases. Missing or unreadable
 * boards fail closed; they cannot prove that execution is complete.
 */
export function listOpenMissionTasksForVerify(
  missionDir: string
): Array<{ task_id: string; status: string }> {
  const tasks = readMissionNextTasks(missionDir, { strict: true });
  return tasks
    .filter((task) => {
      const status = String(task.status || 'planned').toLowerCase();
      if (VERIFY_IGNORED_TASK_STATUSES.has(status)) return false;
      if (VERIFY_POST_PHASES.has(String(task.phase || '').toLowerCase())) return false;
      return !isTaskClosedForGate(missionDir, task, 'the verify gate');
    })
    .map((task) => ({
      task_id: String(task.task_id || task.description || 'unknown-task'),
      status: String(task.status || 'planned').toLowerCase(),
    }));
}

export async function verifyMission(
  id: string,
  result: 'verified' | 'rejected',
  note: string,
  transitionStatus: (current: string, next: string) => any,
  syncProjectLedgerIfLinked: (missionId: string) => Promise<void>,
  verifyOptions: VerifyMissionOptions = {}
): Promise<void> {
  if (!id || !result || !['verified', 'rejected'].includes(result)) {
    logger.error('Usage: mission_controller verify <MISSION_ID> <verified|rejected> <note>');
    return;
  }
  const upperId = id.toUpperCase();
  const state = loadState(upperId);
  if (!state) {
    logger.error(`Mission ${upperId} not found. Run "list" to see available missions.`);
    return;
  }

  if (state.status !== 'active' && state.status !== 'validating') {
    logger.error(
      `❌ Cannot verify mission ${upperId} (status: ${state.status}). Only active or validating missions can be verified.`
    );
    return;
  }

  const missionDir = findMissionPath(upperId);
  if (!missionDir) {
    logger.error(`Mission directory for ${upperId} not found.`);
    return;
  }
  try {
    assertSafeRepositoryPath(missionDir);
    assertSafeRepositoryPath(path.join(missionDir, 'gates'), { allowMissingLeaf: true });
  } catch (error: any) {
    logger.error(`Mission ${upperId} path rejected: ${error?.message || String(error)}`);
    return;
  }
  const runtimeEventPath = path.join(missionDir, 'runtime-events.jsonl');

  logger.info(`🛡️ Verifying Mission ${upperId}: Result = ${result.toUpperCase()}`);

  let openTasksOverride: string | null = null;
  if (result === 'verified') {
    // A mission is not verified while its own task board says the work is
    // unfinished (0/8 tasks done was once verified). Override is explicit and
    // recorded in history with its reason.
    const openTasks = listOpenMissionTasksForVerify(missionDir);
    if (openTasks.length > 0) {
      const overrideReason = verifyOptions.allowOpenTasks?.trim();
      if (!overrideReason) {
        throw new Error(
          `❌ [OPEN_TASKS] Mission ${upperId} not verified — ${openTasks.length} task(s) not completed: ${openTasks
            .map((task) => `${task.task_id} (${task.status})`)
            .join(
              ', '
            )} | next: close them via record-evidence / review-task / supersede-task, or re-run verify with --allow-open-tasks "<reason>" | evidence: ${path.join(missionDir, 'NEXT_TASKS.json')}`
        );
      }
      openTasksOverride = `${openTasks.map((task) => task.task_id).join(', ')} — ${overrideReason}`;
      logger.warn(
        `verify with open tasks — override: ${overrideReason} | open: ${openTasks.map((task) => task.task_id).join(', ')} | mission=${upperId}`
      );
    }
    const driftSummary = evaluateMissionIntentDrift(upperId);
    const driftReview = summarizeReviewGateVerdicts({
      reviewMode: 'standard',
      results: [
        driftSummary
          ? {
              gate_id: 'INTENT_DRIFT',
              verdict: driftSummary.passed ? 'ready' : 'blocked',
              reason: driftSummary.message,
            }
          : {
              gate_id: 'INTENT_DRIFT',
              verdict: 'concerns',
              reason: 'Intent drift gate unavailable.',
            },
      ],
    });
    const driftGate = driftReview.gate_results[0];
    if (driftReview.overall_verdict === 'blocked') {
      logger.error(
        `❌ [INTENT_DRIFT] Mission ${upperId} blocked: ${driftGate.reason || 'drift gate blocked'}`
      );
      recordMissionIntentDriftGateFailure({
        missionId: upperId,
        state,
        missionDir,
        reason: driftGate.reason || 'intent drift gate blocked',
        agentRuntimeEventPath: runtimeEventPath,
      });
      await saveState(upperId, state);
      await syncProjectLedgerIfLinked(upperId);
      return;
    }
    state.context = {
      ...(state.context || {}),
      intent_review_summary: driftReview,
    } as any;
    writeMissionGateRecord({
      missionId: upperId,
      gateId: 'intent-drift',
      evidenceDir: path.join(missionDir, 'gates'),
      payload: {
        verdict: 'pass',
        checked_at: nowIso(),
        reason: driftGate.reason || 'intent drift gate passed',
        review_summary: driftReview,
      },
    });
    state.status = transitionStatus(state.status, 'distilling');
  } else if (state.status !== 'active') {
    state.status = transitionStatus(state.status, 'active');
  }

  if (state.delegation) {
    state.delegation.verification_status = result;
    updateTrustScore(state.delegation.agent_id, result);
  }

  state.verification = {
    status: result,
    verified_at: nowIso(),
    note,
  };

  if (openTasksOverride) {
    state.history.push({
      ts: nowIso(),
      event: 'VERIFY_OPEN_TASKS_OVERRIDE',
      note: `Verified with open tasks: ${openTasksOverride}`,
    });
  }
  state.history.push({
    ts: nowIso(),
    event: 'VERIFY',
    note: `Verification ${result}: ${note}`,
  });

  await saveState(upperId, state);
  await syncProjectLedgerIfLinked(upperId);
  await emitMissionLifecycleIntentSnapshot({
    missionId: upperId,
    stage: 'verification',
    text: note,
    source: 'mission_state',
    traceRef: state.correlation_id,
  });
  logger.success(`✅ Mission ${upperId} verification complete. Status: ${state.status}`);
}

/**
 * KL-04: ratify this mission's promoted pr_review memory candidates against
 * origin/main. Returns false (finish must stop) when a record is not on
 * origin/main yet, when a pr_review candidate was approved but never promoted,
 * or when the check itself fails (fail closed). Never changes mission status.
 */
function blockFinishOnUnratifiedMemory(
  missionId: string,
  missionDir: string,
  gitRunner?: GitRunner,
  ratifier: typeof ratifyPrReviewedMemoryCandidates = ratifyPrReviewedMemoryCandidates
): boolean {
  const evidenceDir = path.join(missionDir, 'gates');
  let ratification: ReturnType<typeof ratifyPrReviewedMemoryCandidates>;
  try {
    ratification = ratifier({ missionId, gitRunner });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = `pr_review ratification check failed: ${message}`;
    writeMissionGateRecord({
      missionId,
      gateId: 'memory-ratification',
      evidenceDir,
      payload: { verdict: 'fail', checked_at: nowIso(), reason },
    });
    logger.error(
      `❌ [MEMORY_RATIFICATION] Mission ${missionId} finish blocked — ${reason} | next: inspect the memory promotion queue (\`mission_controller memory-queue\`) and the local git state (\`git rev-parse origin/main\`), fix the cause, then re-run finish | evidence: ${path.join(evidenceDir, 'memory-ratification-*')}`
    );
    return false;
  }
  const unpromoted = ratification.unpromoted || [];
  if (ratification.missing.length > 0 || unpromoted.length > 0) {
    const reasons: string[] = [];
    if (unpromoted.length > 0) {
      reasons.push(
        `${unpromoted.length} pr_review candidate(s) approved but never promoted: ${unpromoted.join(', ')}`
      );
    }
    if (ratification.missing.length > 0) {
      const missing = ratification.missing
        .map(
          (item) =>
            `${item.candidate_id} (${item.promoted_ref || 'no promoted_ref'}: ${item.reason})`
        )
        .join('; ');
      reasons.push(
        `${ratification.missing.length} pr_review knowledge record(s) not found on ${ratification.target}: ${missing}`
      );
    }
    const reason = reasons.join('; ');
    writeMissionGateRecord({
      missionId,
      gateId: 'memory-ratification',
      evidenceDir,
      payload: { verdict: 'fail', checked_at: nowIso(), reason },
    });
    const next: string[] = [];
    if (unpromoted.length > 0) {
      next.push(
        `promote each approved candidate into the PR worktree with \`mission_controller memory-promote <CANDIDATE_ID> --target-root <PR_WORKTREE>\` (or \`memory-promote-pending --mission ${missionId} --target-root <PR_WORKTREE>\`), or drop it with \`mission_controller memory-reject <CANDIDATE_ID>\``
      );
    }
    if (ratification.missing.length > 0) {
      next.push(
        `merge the PR carrying the record, run \`git fetch origin main\`, then re-run finish; if the PR dropped a record, run \`mission_controller memory-reject <CANDIDATE_ID>\``
      );
    }
    const targetEvidence =
      ratification.missing.length > 0
        ? `${ratification.target}${ratification.target_commit ? `@${ratification.target_commit.slice(0, 12)}` : ' (ref missing locally)'}, `
        : '';
    logger.error(
      `❌ [MEMORY_RATIFICATION] Mission ${missionId} finish waiting — ${reason} | next: ${next.join('; ')} | evidence: ${targetEvidence}${path.join(evidenceDir, 'memory-ratification-*')}`
    );
    return false;
  }
  if (ratification.ratified.length > 0) {
    writeMissionGateRecord({
      missionId,
      gateId: 'memory-ratification',
      evidenceDir,
      payload: {
        verdict: 'pass',
        checked_at: nowIso(),
        reason: `ratified ${ratification.ratified.map((c) => c.candidate_id).join(', ')} at ${ratification.target}@${ratification.target_commit}`,
      },
    });
    logger.info(
      `🧠 [MEMORY_RATIFICATION] ratified ${ratification.ratified.length} pr_review candidate(s) at ${ratification.target}@${String(ratification.target_commit).slice(0, 12)}.`
    );
  }
  return true;
}

export async function finishMission(
  id: string,
  seal: boolean,
  args: {
    archiveDir: string;
    agentRuntimeEventPath: string;
    getGitHash: (cwd: string) => string;
    sealMission: (missionId: string) => Promise<string | undefined>;
    syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
    transitionStatus: (current: string, next: string) => any;
    /** KL-04 test seam: git runner for the pr_review ratification check. */
    gitRunner?: GitRunner;
    /** KL-04 test seam: replaces the pr_review ratification check itself. */
    ratifyMemory?: typeof ratifyPrReviewedMemoryCandidates;
  }
): Promise<void> {
  if (!id) {
    logger.error('Usage: mission_controller finish <MISSION_ID> [--seal]');
    return;
  }
  const upperId = id.toUpperCase();
  const preState = loadState(upperId);
  if (!preState) {
    if (loadMissionStateIncludingArchive(upperId)?.status === 'archived') {
      logger.info(`Mission ${upperId} is already archived.`);
      return;
    }
    logger.error(`❌ Mission ${upperId} not found. Run "list" to see available missions.`);
    return;
  }
  if (preState.status === 'archived') {
    logger.info(`Mission ${upperId} is already archived.`);
    return;
  }
  if (
    preState.status !== 'completed' &&
    preState.status !== 'distilling' &&
    preState.status !== 'validating'
  ) {
    const steps: Record<string, string> = {
      planned: 'Run "start" to activate the mission first.',
      active: 'Run "verify" → "distill" to complete the mission lifecycle first.',
      validating: 'Re-run finish after addressing the validation gap.',
      paused: 'Run "start" to resume, then complete the lifecycle.',
      failed: 'Run "start" to retry, then complete the lifecycle.',
    };
    logger.error(
      `❌ Cannot finish mission ${upperId} (status: ${preState.status}). ${steps[preState.status] || ''}`
    );
    return;
  }

  const missionDir = findMissionPath(upperId);
  if (!missionDir) return;
  try {
    assertSafeRepositoryPath(missionDir);
    assertSafeRepositoryPath(path.join(missionDir, 'gates'), { allowMissingLeaf: true });
    assertSafeRepositoryPath(args.agentRuntimeEventPath, { allowMissingLeaf: true });
    assertSafeRepositoryPath(args.archiveDir, { allowMissingLeaf: true });
  } catch (error: any) {
    logger.error(`Mission ${upperId} path rejected: ${error?.message || String(error)}`);
    return;
  }
  // KL-04: pr_review knowledge is ratified by its PR reaching origin/main.
  // Checked first, before any side effect (intent snapshot, gate state): a
  // missing record is an expected wait (PR not merged / not fetched yet), not
  // a quality failure, so the mission status is left as-is and `finish` can
  // simply be re-run.
  if (!blockFinishOnUnratifiedMemory(upperId, missionDir, args.gitRunner, args.ratifyMemory))
    return;
  await emitMissionLifecycleIntentSnapshot({
    missionId: upperId,
    stage: 'delivery',
    text: latestSnapshot(upperId)?.intent.goal || `Mission ${upperId} progressing through learn`,
    source: 'mission_state',
    traceRef: preState.correlation_id,
  });
  const missionHead = args.getGitHash(missionDir);
  if (preState.git?.latest_commit !== missionHead) {
    const headSubject = safeExec('git', ['log', '-1', '--pretty=%s'], { cwd: missionDir }).trim();
    const interruptedFinishSubject = `feat: complete mission ${upperId}`;
    if (headSubject === interruptedFinishSubject && hasLifecycleClosureEvidence(preState)) {
      preState.git.latest_commit = missionHead;
      preState.context = {
        ...(preState.context || {}),
        mission_finish_recovered_commit: missionHead,
      };
      preState.history.push({
        ts: nowIso(),
        event: 'FINISH_RECOVER',
        note: `Recovered interrupted finish commit ${missionHead.slice(0, 8)} before resuming gates.`,
      });
      await saveState(upperId, preState);
    }
  }
  const driftSummary = evaluateMissionIntentDrift(upperId);
  if (driftSummary && !driftSummary.passed) {
    logger.error(`❌ [INTENT_DRIFT] Mission ${upperId} blocked: ${driftSummary.message}`);
    const state = loadState(upperId);
    if (state) {
      recordMissionFinishGateFailure({
        missionId: upperId,
        state,
        missionDir,
        gateId: 'intent-drift',
        reason: driftSummary.message,
        agentRuntimeEventPath: args.agentRuntimeEventPath,
        pendingTasks: [],
      });
      await saveState(upperId, state);
    }
    return;
  }
  writeMissionGateRecord({
    missionId: upperId,
    gateId: 'intent-drift',
    evidenceDir: path.join(missionDir, 'gates'),
    payload: {
      verdict: 'pass',
      checked_at: nowIso(),
      reason: driftSummary?.message || 'intent drift gate passed',
    },
  });

  const exitGate = evaluateMissionFinishExitGate(missionDir, preState, upperId);
  if (exitGate.ok) {
    try {
      const { assertMissionSandboxSettled } = await import('./mission-sandbox-settlement.js');
      assertMissionSandboxSettled(
        upperId,
        missionDir,
        preState.tenant_slug,
        preState.git?.checkpoints ?? []
      );
    } catch (error) {
      exitGate.ok = false;
      exitGate.reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (!exitGate.ok) {
    logger.error(`❌ [EXIT_GATE] Mission ${upperId} blocked: ${exitGate.reason}`);
    const state = loadState(upperId);
    if (state) {
      recordMissionFinishGateFailure({
        missionId: upperId,
        state,
        missionDir,
        gateId: 'finish-exit',
        reason: exitGate.reason || 'exit gate blocked',
        agentRuntimeEventPath: args.agentRuntimeEventPath,
        pendingTasks: exitGate.pendingTasks,
        repairStrategy: 'existing_tasks',
        actionTaskIds: exitGate.pendingTasks,
      });
      await saveState(upperId, state);
    }
    return;
  }
  writeMissionGateRecord({
    missionId: upperId,
    gateId: 'finish-exit',
    evidenceDir: path.join(missionDir, 'gates'),
    payload: {
      verdict: 'pass',
      checked_at: nowIso(),
      reason: 'No pending tasks remain',
    },
  });

  const quality = await validateMissionQuality(upperId);
  if (!quality.ok) {
    logger.error(
      `❌ [QUALITY_REJECTION] Mission ${upperId} does not meet governance requirements: ${quality.reason}`
    );
    const state = loadState(upperId);
    if (state) {
      const reopenedReviewTaskIds = quality.reviewTaskIds?.length
        ? reopenArtifactReviewTasks({
            missionDir,
            taskIds: quality.reviewTaskIds,
            reason: quality.reason || 'artifact review gate blocked',
          })
        : [];
      recordMissionFinishGateFailure({
        missionId: upperId,
        state,
        missionDir,
        gateId: 'finish-quality',
        reason: quality.reason || 'quality gate blocked',
        agentRuntimeEventPath: args.agentRuntimeEventPath,
        pendingTasks: [],
        repairStrategy: reopenedReviewTaskIds.length > 0 ? 'artifact_review' : 'operator',
        actionTaskIds: reopenedReviewTaskIds,
      });
      await saveState(upperId, state);
    }
    return;
  }
  writeMissionGateRecord({
    missionId: upperId,
    gateId: 'finish-quality',
    evidenceDir: path.join(missionDir, 'gates'),
    payload: {
      verdict: 'pass',
      checked_at: nowIso(),
      reason: 'Mission quality validation passed',
    },
  });

  const state = loadState(upperId);
  if (!state) throw new Error(`Mission ${upperId} not found.`);
  if (driftSummary) {
    state.context = {
      ...(state.context || {}),
      intent_delta_summary: driftSummary,
    };
  }

  const reconciliationContext = buildMissionCompletionReconciliationInput(upperId, {
    state,
    missionDir,
  });
  if (!reconciliationContext) throw new Error(`Mission ${upperId} not found.`);
  const { reconciliationInput, completionGoal, evidence, evidenceRefs } = reconciliationContext;
  const structuralReconciliation = reconcileLifecycleClosureCriteria(
    reconcileCompletionStructurally(reconciliationInput),
    state
  );
  // SO-05: this is an orchestrator-judgment call (finish decision), not a
  // conversation-front call — declare 'deep' explicitly rather than leaving
  // it at intent-reconciliation.ts's undeclared default.
  const rawCompletionReconciliation = structuralReconciliation.satisfied
    ? structuralReconciliation
    : reconcileLifecycleClosureCriteria(
        await reconcileCompletion(reconciliationInput, { model_tier: 'deep' }),
        state
      );

  // LC-11: pending human review rejections are goal gaps too — merge them so
  // the goal loop below converts "the reviewer said no" into rework tasks
  // with the reviewer's reason as the brief, instead of finishing anyway.
  let pendingReviewReentries: ReturnType<typeof listPendingReviewReentryRequests> = [];
  try {
    pendingReviewReentries = listPendingReviewReentryRequests(upperId);
  } catch {
    pendingReviewReentries = [];
  }
  const completionReconciliation =
    pendingReviewReentries.length > 0
      ? {
          ...rawCompletionReconciliation,
          satisfied: false,
          gaps: [
            ...rawCompletionReconciliation.gaps,
            ...pendingReviewReentries.map((request) => buildReviewGapText(request)),
          ],
          confidence: Math.min(rawCompletionReconciliation.confidence, 0.5),
        }
      : rawCompletionReconciliation;
  const completionNextAction = buildCompletionNextAction({
    goal: completionGoal,
    reconciliation: completionReconciliation,
  });

  // Goal Satisfaction Loop (E2E series follow-up): "completed" must mean the
  // USER'S goal is satisfied, not that all planned tasks ran. Unsatisfied
  // reconciliation feeds its gaps back into the team as work — the mission
  // only finishes when the outcome contract holds or the operator decides.
  const goalLoopMaxRounds = Number(getRegisteredEnvText('KYBERION_GOAL_LOOP_MAX_ROUNDS') ?? 2);
  if (
    goalLoopMaxRounds > 0 &&
    !completionReconciliation.satisfied &&
    completionReconciliation.gaps.length > 0
  ) {
    const currentRound = Number(state.context?.goal_reconciliation_round || 0);
    const gapSummary = completionReconciliation.gaps.slice(0, 3).join(' / ');
    if (currentRound < goalLoopMaxRounds) {
      const nextRound = currentRound + 1;
      const reentryDispatch = dispatchReviewReentryWithPolicy({
        missionDir,
        round: nextRound,
        state,
        pendingReviewReentries,
        rawGoalGaps: rawCompletionReconciliation.gaps,
        fallbackAllGaps: completionReconciliation.gaps,
        goal: completionGoal,
        legacyUpsertGoalGapTasks: upsertGoalGapTasks,
      });
      const gapTaskIds = reentryDispatch.gapTaskIds;
      for (const request of pendingReviewReentries) {
        try {
          markReviewReentryProcessed('mission_controller', upperId, request.request_id, gapTaskIds);
        } catch {
          // Best-effort: an unprocessable marker leaves the request pending,
          // which re-merges it next round instead of losing it.
        }
      }
      const routeOutcome =
        reentryDispatch.nextStatus === 'paused'
          ? 'mission paused pending alignment re-approval'
          : 'mission realigned to active for rework';
      state.context = {
        ...(state.context || {}),
        ...reentryDispatch.contextPatch,
        goal_reconciliation_round: nextRound,
        goal_reconciliation_last_gaps: completionReconciliation.gaps.slice(0, 5),
        // Record a fresh gate reason so the controller reports the real
        // outcome (gap tasks dispatched, realigned/paused) instead of the
        // misleading "archive was not confirmed" fallback.
        mission_finish_gate_last_reason: `goal gaps remain (round ${nextRound}/${goalLoopMaxRounds}): ${gapSummary} — gap tasks dispatched (${gapTaskIds.join(', ')}), ${routeOutcome}`,
        mission_finish_gate_last_checked_at: nowIso(),
      };
      state.status = reentryDispatch.nextStatus;
      state.history.push({
        ts: nowIso(),
        event: 'GOAL_GAP_REALIGN',
        note: `Goal not yet satisfied (round ${nextRound}/${goalLoopMaxRounds}). Gap tasks dispatched: ${gapTaskIds.join(', ')}${reentryDispatch.routedSummary ? ` [${reentryDispatch.routedSummary}]` : ''} — ${gapSummary}`,
      });
      writeMissionGateRecord({
        missionId: upperId,
        gateId: 'goal-satisfaction',
        evidenceDir: path.join(missionDir, 'gates'),
        payload: {
          verdict: 'fail',
          checked_at: nowIso(),
          reason: `goal gaps remain (round ${nextRound}/${goalLoopMaxRounds}): ${gapSummary}`,
        },
      });
      recordAgentRuntimeEvent(args.agentRuntimeEventPath, {
        event: 'MISSION_GOAL_GAP_REALIGN',
        mission_id: upperId,
        round: nextRound,
        max_rounds: goalLoopMaxRounds,
        gaps: completionReconciliation.gaps.slice(0, 5),
        gap_task_ids: gapTaskIds,
      });
      await saveState(upperId, state);
      logger.warn(
        `🔁 [GOAL_LOOP] Mission ${upperId} not yet satisfying its goal — dispatched ${gapTaskIds.length} gap task(s) (round ${nextRound}/${goalLoopMaxRounds}). Re-run the orchestration worker, then finish again.`
      );
      return;
    }
    // Rounds exhausted: the team could not close the gap autonomously —
    // block finish and put the decision in front of the operator.
    recordMissionFinishGateFailure({
      missionId: upperId,
      state,
      missionDir,
      gateId: 'goal-satisfaction',
      reason: `goal not satisfied after ${goalLoopMaxRounds} gap-closing rounds: ${gapSummary}`,
      agentRuntimeEventPath: args.agentRuntimeEventPath,
      pendingTasks: [],
      repairStrategy: 'operator',
    });
    await saveState(upperId, state);
    return;
  }
  writeMissionGateRecord({
    missionId: upperId,
    gateId: 'goal-satisfaction',
    evidenceDir: path.join(missionDir, 'gates'),
    payload: {
      verdict: 'pass',
      checked_at: nowIso(),
      reason: completionReconciliation.satisfied
        ? `goal satisfied (confidence=${completionReconciliation.confidence})`
        : 'goal loop disabled or no actionable gaps — completing with reported next action',
    },
  });

  const traceCtx = createActuatorTrace('mission-controller', 'finish', {
    pipelineId: upperId,
    missionId: upperId,
  });
  traceCtx.startSpan('mission:finish', {
    evidence_count: evidence.length,
    tier: state.tier,
  });

  logger.info(`🏁 Finishing Mission: ${upperId}...`);

  try {
    traceCtx.startSpan('mission:commit');
    safeExec('git', ['add', '.'], { cwd: missionDir });
    safeExec('git', ['commit', '-m', `feat: complete mission ${upperId}`], { cwd: missionDir });
    state.git.latest_commit = args.getGitHash(missionDir);
    traceCtx.endSpan('ok');
  } catch (_) {
    logger.info('No changes to commit in mission repo.');
    traceCtx.endSpan('ok');
  }

  if (state.status !== 'completed') {
    traceCtx.startSpan('mission:complete-state');
    if (state.status === 'validating') {
      state.status = args.transitionStatus(state.status, 'distilling');
    }
    state.status = args.transitionStatus(state.status, 'completed');
    state.history.push({
      ts: nowIso(),
      event: 'FINISH',
      note: 'Mission completed.',
    });
    traceCtx.endSpan('ok');
  }
  traceCtx.startSpan('mission:evidence');
  for (const item of evidence) {
    traceCtx.addArtifact('file', item.ref, 'mission evidence ref');
  }
  traceCtx.endSpan('ok');
  await saveState(upperId, state);
  await args.syncProjectLedgerIfLinked(upperId);
  traceCtx.addEvent('ledger.synced', { evidence_count: evidence.length });

  // E2E-04 Tasks 2+3: deliverables land in the operator inbox and the
  // completion is pushed to the configured channel (failure-tolerant).
  try {
    if (evidenceRefs.length > 0) {
      addInboxEntry({
        missionId: upperId,
        title: completionGoal.summary,
        // Tenant-bound missions must stamp their tenant — an untenanted entry
        // is invisible to every tenant-scoped outcome feed it belongs to.
        tenantSlug: state.tenant_slug || undefined,
        artifactPaths: evidenceRefs,
        summary:
          (typeof completionNextAction === 'string'
            ? completionNextAction
            : completionNextAction?.next_step) || `Mission ${upperId} completed.`,
      });
      void notifyOperator('deliverable_ready', {
        title: completionGoal.summary,
        body: t('mission_ops:deliverables_in_inbox', { count: evidenceRefs.length }),
        link_hint: 'pnpm kyberion inbox',
        correlation_id: upperId,
      });
    }
    void notifyOperator('mission_completed', {
      title: `Mission ${upperId} completed`,
      body: completionGoal.summary,
      link_hint: `pnpm mission status ${upperId}`,
      correlation_id: upperId,
    });
  } catch (err: any) {
    logger.warn(
      `⚠️ [NOTIFY] Completion notification failed for ${upperId}: ${err?.message || err}`
    );
  }

  // CD-10: a mission with a customer decision case gets the bolt review as
  // the operator's next step (a command only; the operator picks what the
  // customer sees). Best-effort. Resolved now (the state is still active) and
  // printed as the closing line after the archive, where the operator looks —
  // not buried among the retrospective / distill lines that follow.
  let boltReviewCommand: string | null = null;
  try {
    const { boltReviewNextStep } = await import('./mission-bolt-review.js');
    boltReviewCommand = boltReviewNextStep(upperId);
  } catch (err: unknown) {
    logger.warn(
      `bolt review next step skipped — ${err instanceof Error ? err.message : String(err)} | run customer-decision bolt-review by hand | mission=${upperId}`
    );
  }

  // Retrospective Loop (⑤ Review の自動化): measure how the team worked,
  // persist token/cost statistics, and queue process/team improvement
  // proposals for operator ratification. The mission is already completed
  // above, so the caller receives a completed mission only after this
  // post-success evidence has been attempted.
  try {
    await runMissionRetrospective(upperId);
  } catch (err: unknown) {
    logger.warn(
      `⚠️ [RETROSPECTIVE] skipped for ${upperId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  traceCtx.startSpan('mission:customer-delivery');
  try {
    publishMeetingDeliverablesIfNeeded({
      missionId: upperId,
      missionDir,
      state,
      completionNextAction,
      traceCtx,
    });
    traceCtx.endSpan('ok');
  } catch (err: any) {
    logger.warn(`⚠️ [DELIVERY] Meeting deliverables failed for ${upperId}: ${err?.message || err}`);
    traceCtx.endSpan('error', err?.message || String(err));
  }

  if (seal || (state.tier === 'personal' && getRegisteredEnvBool('KYBERION_AUTO_SEAL') === true)) {
    traceCtx.startSpan('mission:seal');
    await args.sealMission(upperId);
    traceCtx.endSpan('ok');
  }

  try {
    traceCtx.startSpan('mission:memory-promotion');
    const memoryPath = path.join(
      pathResolver.volatile('mission', upperId, { tier: state.tier }),
      'MEMORY.md'
    );
    const safeMemoryPath = assertSafeRepositoryPath(memoryPath, { allowMissingLeaf: true });
    const memorySummary = safeExistsSync(safeMemoryPath)
      ? extractPromotableMissionMemory(readTextFile(safeMemoryPath))
      : null;
    const memoryEvidenceRefs = memorySummary
      ? [...evidence.map((item) => item.ref), safeMemoryPath]
      : evidence.map((item) => item.ref);
    const existingCandidate = listMemoryPromotionCandidates()
      .filter((candidate) => candidate.source_ref === `mission:${upperId}`)
      .find((candidate) => candidate.scope?.tenant_slug === state.tenant_slug);
    const queued =
      existingCandidate ||
      queueMissionMemoryPromotionCandidate({
        missionId: upperId,
        missionType: state.mission_type,
        tier: state.tier,
        summary:
          memorySummary ||
          state.outcome_contract?.requested_result ||
          `Mission ${upperId} completed and yielded reusable operational memory.`,
        evidenceRefs: memoryEvidenceRefs,
        // R6: share the distill-path identity (candidate_id + scope) so the
        // enqueue merge finds the distill row instead of appending a duplicate.
        candidateId: `mem-${upperId}-${nowIso().slice(0, 10).replace(/-/g, '_')}`,
        ...(state.tenant_slug
          ? {
              scope: {
                tier: state.tier,
                tenant_slug: state.tenant_slug,
                mission_id: upperId,
                ...(state.organization_id ? { organization_id: state.organization_id } : {}),
              },
            }
          : {}),
      });
    if (memorySummary) updateMissionMemorySidecar(safeMemoryPath, queued.candidate_id);
    logger.info(
      `🧠 [MEMORY_PROMOTION] queued candidate ${queued.candidate_id} (${queued.proposed_memory_kind}).`
    );
    traceCtx.endSpan('ok');
  } catch (err: any) {
    logger.warn(`⚠️ [MEMORY_PROMOTION] queue skipped for ${upperId}: ${err?.message || err}`);
    traceCtx.endSpan('error', err?.message || String(err));
  }

  maybeRunVolatileGc(upperId, state, traceCtx);

  // D9: a tenant mission's ledger events live in its tenant's ledger partition,
  // so its chain is verified with the system ledger's.
  let ledgerIntact = false;
  try {
    ledgerIntact = ledger.verifyScopedIntegrity({
      tier: state.tier,
      tenant_slug: state.tenant_slug,
    });
  } catch (err: any) {
    logger.warn(
      `[LEDGER_INTEGRITY] ledger integrity for mission ${upperId} could not be checked — ${err?.message || err} | next: run pnpm audit:verify from an operator process | evidence: tenant ${state.tenant_slug ?? '(none)'}`
    );
  }
  if (!ledgerIntact) {
    logger.warn(
      `⚠️ [LEDGER_INTEGRITY] Ledger integrity check failed for mission ${upperId} (system ledger${state.tenant_slug ? ` and tenant '${state.tenant_slug}' ledger` : ''}). The ledger may be corrupted — review ${upperId} audit trail before relying on it.`
    );
    traceCtx.addEvent('ledger.integrity_failed');
  }

  traceCtx.startSpan('mission:ledger-record');
  ledger.record('MISSION_FINISH', {
    mission_id: upperId,
    status: 'completed',
    sealed: seal,
    archive_path: args.archiveDir,
  });
  traceCtx.endSpan('ok');

  recordAgentRuntimeEvent(args.agentRuntimeEventPath, {
    event: 'MISSION_FINISH_REFRESH_RECOMMENDED',
    mission_id: upperId,
    tier: state.tier,
    note: 'Mission finished. Control surfaces may refresh or restart mission-bound agents to reduce stale context.',
  });

  // AL-03: retention closure — reached only on a successful finish (every
  // gate above passed and the state already transitioned to `completed`), so
  // failed finishes never touch the tree. Deletes disposable classes
  // (cache/tmp) per the retention catalog, bundles the per-mission git repo
  // into evidence/ and removes the nested `.git` (KM-04), and audits the
  // deletions. Idempotent and best-effort: closure must never fail a finish
  // that already succeeded.
  traceCtx.startSpan('mission:artifact-closure');
  try {
    const closure = closeMissionArtifacts({ missionId: upperId, missionDir });
    state.context = {
      ...(state.context || {}),
      mission_artifact_closure: {
        status: closure.status,
        deleted_directories: closure.deleted_directories,
        deleted_index_entry_count: closure.deleted_index_entries.length,
        bundle_status: closure.bundle?.status,
      },
    };
    traceCtx.endSpan('ok');
  } catch (err: any) {
    logger.warn(`⚠️ [ARTIFACT_CLOSURE] skipped for ${upperId}: ${err?.message || err}`);
    traceCtx.endSpan('error', err?.message || String(err));
  }

  // Hand published deliverables (report/export) of a project-linked mission to
  // the project before the archive move: copied into the project scope and
  // the ArtifactRecord re-pointed; the original is archived with the mission.
  // Best-effort like closure — never fails a finish that already succeeded.
  traceCtx.startSpan('mission:artifact-promotion');
  try {
    const projectPromotion = promoteMissionArtifactsToProject({
      missionId: upperId,
      missionDir,
      state,
    });
    // No project to hand deliverables to: land them on the owner's durable
    // floor instead so published records survive the archive move.
    const promotion =
      projectPromotion.reason === 'no_project'
        ? promoteMissionArtifactsToOwnerFloor({ missionId: upperId, missionDir, state })
        : projectPromotion;
    if (promotion.status !== 'skipped' || promotion.reason !== 'no_project') {
      state.context = {
        ...(state.context || {}),
        mission_artifact_promotion: {
          status: promotion.status,
          ...(promotion.reason ? { reason: promotion.reason } : {}),
          project_id: promotion.project_id,
          promoted: promotion.promoted,
          ...(promotion.failed.length > 0 ? { failed: promotion.failed } : {}),
        },
      };
    }
    traceCtx.endSpan(promotion.failed.length > 0 ? 'error' : 'ok');
  } catch (err: any) {
    logger.warn(`⚠️ [ARTIFACT_PROMOTION] skipped for ${upperId}: ${err?.message || err}`);
    traceCtx.endSpan('error', err?.message || String(err));
  }

  // SHIP-01: advisory — finishing while the checkout branch carries commits
  // that are not on origin/main means declared deliverables are not shipped
  // yet (observed: MSN-VCS-ACTUATOR-UNIFY-20261006 finished while its diff sat
  // unpushed/unmerged and had to be re-shipped via a second PR). Advisory only
  // — ops/documentation missions legitimately ship no code.
  try {
    const repoRoot = pathResolver.rootDir();
    const branchName = safeExec('git', ['branch', '--show-current'], { cwd: repoRoot }).trim();
    const aheadRaw = safeExec('git', ['rev-list', '--count', 'origin/main..HEAD'], {
      cwd: repoRoot,
    }).trim();
    const aheadCount = Number(aheadRaw);
    if (
      Number.isFinite(aheadCount) &&
      aheadCount > 0 &&
      branchName &&
      branchName !== 'main' &&
      branchName !== 'master'
    ) {
      state.context = {
        ...(state.context || {}),
        mission_finish_unshipped_commits: {
          branch: branchName,
          ahead_of_origin_main: aheadCount,
          checked_at: nowIso(),
        },
      };
      logger.warn(
        `⚠️ [UNSHIPPED_COMMITS] ${aheadCount} commit(s) on '${branchName}' are not on origin/main — verify the deliverable PR landed before treating the mission as shipped.`
      );
    }
  } catch {
    // Advisory only — git inspection must never block finish.
  }

  const missionTmpDir = pathResolver.sharedTmp(path.join('missions', upperId));
  const safeMissionTmpDir = assertSafeRepositoryPath(missionTmpDir, { allowMissingLeaf: true });
  if (safeExistsSync(safeMissionTmpDir)) {
    traceCtx.startSpan('mission:purge-temp');
    logger.info('🧹 Purging mission runtime temp...');
    safeRmSync(safeMissionTmpDir, { recursive: true, force: true });
    traceCtx.endSpan('ok');
  }

  const safeArchiveDir = assertSafeRepositoryPath(args.archiveDir, { allowMissingLeaf: true });
  if (!safeExistsSync(safeArchiveDir)) safeMkdir(safeArchiveDir, { recursive: true });
  // Canonical archive layout mirrors the active one — <root>/<tier>/<tenant|shared>/<id> —
  // so archived confidential/personal content stays under tenant_scope's protected prefixes.
  const archiveTier = [...STORAGE_DATA_TIERS, 'ephemeral'].includes(String(state.tier || ''))
    ? String(state.tier)
    : 'public';
  const archivePath = assertSafeRepositoryPath(
    path.join(
      safeArchiveDir,
      archiveTier,
      String(state.tenant_slug || '')
        .trim()
        .toLowerCase() || 'shared',
      upperId
    ),
    { allowMissingLeaf: true }
  );
  traceCtx.startSpan('mission:archive');
  if (safeExistsSync(archivePath)) safeRmSync(archivePath, { recursive: true, force: true });
  const archiveParent = path.dirname(archivePath);
  if (!safeExistsSync(archiveParent)) safeMkdir(archiveParent, { recursive: true });
  safeMoveSync(missionDir, archivePath);
  // The mission dir just moved: entry refs pointing inside it are rewritten to
  // the archived location (deliverables were already promoted out), and any
  // legacy machine-absolute refs are normalized while the store is touched.
  try {
    repointMissionInboxPaths(
      upperId,
      pathResolver.toRepoRelative(missionDir),
      pathResolver.toRepoRelative(archivePath)
    );
    normalizeStoredInboxPaths();
  } catch (error) {
    logger.warn(
      `[deliverable-inbox] post-archive repoint for ${upperId} failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  traceCtx.endSpan('ok');

  state.status = args.transitionStatus(state.status, 'archived');
  state.history.push({
    ts: nowIso(),
    event: 'ARCHIVE',
    note: `Mission archived to ${archivePath}.`,
  });
  // The active directory is gone: persist into the archive copy so no state
  // stub is recreated at the active path (dependents read it from there).
  await saveState(upperId, state, { missionDir: archivePath });
  traceCtx.endSpan('ok');
  const traceResult = finalizeActuatorTrace(traceCtx);
  state.context = {
    ...(state.context || {}),
    mission_completion_next_action: completionNextAction,
    mission_completion_summary: {
      requested_result: completionNextAction.request,
      satisfied: completionNextAction.satisfied,
      delivered: completionNextAction.delivered,
      gaps: completionNextAction.gaps,
      next_step: completionNextAction.next_step,
      confidence: completionNextAction.confidence,
    },
    mission_completion_reconciliation: completionReconciliation,
    mission_finish_trace_summary: traceResult.trace_summary,
    mission_finish_trace_persisted_path: traceResult.trace_persisted_path,
  };
  await saveState(upperId, state, { missionDir: archivePath });
  logger.success(`📦 Mission ${upperId} archived and finalized.`);
  // Surfacing the promotion backlog at the moment lessons are freshest:
  // queued candidates are invisible unless someone runs `memory-queue`.
  // Fail-open — a malformed queue row must not break mission finish.
  try {
    const queuedCount = countQueuedMemoryPromotionCandidates();
    if (queuedCount > 0) {
      logger.info(
        `🧠 [memory-queue] ${queuedCount} candidate(s) queued for promotion — review via \`pnpm mission memory-queue\` / \`memory-review <ID>\``
      );
    }
  } catch (error) {
    logger.warn(
      `[memory-queue] backlog count skipped: ${error instanceof Error ? error.message : error}`
    );
  }
  if (boltReviewCommand) {
    logger.success(t('customer_decision:bolt_review_next_step', { command: boltReviewCommand }));
  }
}

/**
 * LC-11: process pending human review re-entry requests for a mission that
 * already finished (or is otherwise idle). Rides the IL-04 goal loop: each
 * request becomes goal-gap rework tasks whose brief carries the reviewer's
 * verdict, category, and comment; the mission returns to `active` for the
 * orchestration worker. In-flight missions don't need this command — finish
 * merges pending requests into reconciliation automatically.
 */
export async function reenterMissionFromReview(
  id: string
): Promise<{ status: 'no_pending' | 'reentered'; gapTaskIds: string[] }> {
  if (!id) {
    logger.error('Usage: mission_controller review-reenter <MISSION_ID>');
    return { status: 'no_pending', gapTaskIds: [] };
  }
  const upperId = id.toUpperCase();
  const state = loadState(upperId);
  if (!state) {
    logger.error(`Mission ${upperId} not found.`);
    return { status: 'no_pending', gapTaskIds: [] };
  }
  const pending = listPendingReviewReentryRequests(upperId);
  if (pending.length === 0) {
    logger.info(`Mission ${upperId} has no pending review re-entry requests.`);
    return { status: 'no_pending', gapTaskIds: [] };
  }
  const missionDir = findMissionPath(upperId);
  if (!missionDir) {
    logger.error(`Mission directory not found for ${upperId}.`);
    return { status: 'no_pending', gapTaskIds: [] };
  }

  const goal = {
    summary:
      state.intent?.goal_summary ||
      state.outcome_contract?.requested_result ||
      `Mission ${upperId}`,
    success_condition:
      state.intent?.success_condition ||
      state.outcome_contract?.success_criteria?.join('; ') ||
      state.outcome_contract?.requested_result ||
      `Mission ${upperId}`,
  };
  // Share the goal-loop round counter so task ids never collide with
  // finish-time gap tasks; an operator-invoked re-entry is deliberate, so it
  // is not capped by KYBERION_GOAL_LOOP_MAX_ROUNDS.
  const nextRound = Number(state.context?.goal_reconciliation_round || 0) + 1;
  const gaps = pending.map((request) => buildReviewGapText(request));
  const reentryDispatch = dispatchReviewReentryWithPolicy({
    missionDir,
    round: nextRound,
    state,
    pendingReviewReentries: pending,
    fallbackAllGaps: gaps,
    goal,
    legacyUpsertGoalGapTasks: upsertGoalGapTasks,
  });
  const gapTaskIds = reentryDispatch.gapTaskIds;
  for (const request of pending) {
    try {
      markReviewReentryProcessed('mission_controller', upperId, request.request_id, gapTaskIds);
    } catch {
      // Leaving the request pending re-merges it at the next finish attempt.
    }
  }

  const previousStatus = state.status;
  state.status = reentryDispatch.nextStatus;
  state.context = {
    ...(state.context || {}),
    ...reentryDispatch.contextPatch,
    goal_reconciliation_round: nextRound,
    review_reentry_last_gaps: gaps.slice(0, 5),
  };
  state.history.push({
    ts: nowIso(),
    event: 'REVIEW_GAP_REALIGN',
    note: `Human review re-entry (${pending.length} request(s), was ${previousStatus})${reentryDispatch.routedSummary ? ` [${reentryDispatch.routedSummary}]` : ''}. Rework tasks: ${gapTaskIds.join(', ')}`,
  });
  await saveState(upperId, state);
  recordAgentRuntimeEvent(
    pathResolver.shared('observability/mission-control/agent-runtime-events.jsonl'),
    {
      event: 'MISSION_REVIEW_GAP_REALIGN',
      mission_id: upperId,
      round: nextRound,
      requests: pending.map((request) => request.request_id),
      gap_task_ids: gapTaskIds,
    }
  );
  logger.warn(
    `🔁 [REVIEW_LOOP] Mission ${upperId} re-entered from human review (${pending.length} request(s)) — dispatched ${gapTaskIds.length} rework task(s). Run the orchestration worker, then finish again.`
  );
  return { status: 'reentered', gapTaskIds };
}
