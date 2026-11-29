import { t } from '../localization/t.js';
import { baseRoleEnvText } from '../foundation/base-role-env.js';
import { appendJsonLine, readJsonLines } from '../foundation/json.js';
/**
 * libs/core/mission/mission-maintenance.ts
 * Maintenance and recovery operations for missions.
 */

import * as path from 'node:path';
import { getRegisteredEnvText } from '../foundation/env.js';
import { requireMissionScopeRegistration } from './mission-creation.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { nowIso } from '../foundation/time.js';
import * as pathResolver from '../path-resolver.js';
import { findMissionPath } from '../path-resolver.js';
import { logger } from '../core.js';
import {
  assertSafeRepositoryPath,
  safeExec,
  safeExistsSync,
  safeMkdir,
  safeLstat,
  safeRmSync,
  safeStat,
  safeWriteFile,
} from '../secure-io.js';
import { sendOpsAlert } from '../daemon/ops-alert.js';
import { withLock } from '../foundation/lock-utils.js';
import {
  withTaskEvidenceFence,
  type TaskEvidenceBinding,
} from './mission-task-evidence-binding.js';
import { assertMissionSnapshotExpectation } from './mission-mutation-snapshot.js';
import {
  appendMissionExecutionLedgerEntry,
  type MissionActorType,
} from './mission-team-binding.js';
import { buildReviewCloseOutStep } from './mission-review-close-out.js';
import { TraceContext, persistTrace } from '../analysis/trace.js';
import { loadMissionOrchestrationReplayPlan } from './mission-orchestration-journal.js';
import {
  enqueueMissionOrchestrationEvent,
  startMissionOrchestrationWorker,
} from './mission-orchestration-events.js';
import {
  recoverMissionRequestedTasks,
  reissueBlockedMissionTasks,
} from './mission-task-recovery.js';
import {
  assertValidArtifactReviewReceipt,
  buildArtifactReviewReceipt,
  evaluateArtifactReviews,
  hashArtifactForReview,
  inferArtifactReviewKind,
  receiptToArtifactReviewDecision,
  type ArtifactReviewFinding,
} from '../workforce/artifact-review.js';
import { recordApprovedIntentScopeChange } from '../intent/intent-snapshot-store.js';
import {
  assertCanGrantMissionAuthority,
  listActiveMissions,
  listMissionsInSearchDirs,
  loadState,
  requireMissionDependencies,
  saveState,
} from './mission-state.js';
import {
  buildCanonicalIntentBody,
  emitMissionLifecycleIntentSnapshot,
} from './mission-intent-delta.js';
import {
  supersededTaskRefusal,
  MISSION_TASK_CLOSED_STATUSES,
  readMissionNextTasks,
  tryAutoCompleteTaskFromEvidence,
  type TaskCompletionBlockers,
  writeMissionNextTasks,
} from './mission-lifecycle.js';
import { gcMissionRuntimeResidue } from '../storage/scope-offboarding.js';
import { retireIdentitiesForScopeBestEffort } from '../agent/nhi-lifecycle-governance.js';
import { writeDispatchArtifact } from './mission-dispatch-lifecycle.js';
import { generateMissionWorkReconciliationScaffold } from './mission-work-reconciliation.js';
import { recordDirectCliTaskUsage } from './mission-direct-cli-usage.js';
import { stageMissionRepoChanges } from './mission-git.js';
import {
  isTaskAwaitingCustomerDecision,
  pinTaskDecisions,
  reconcileTaskDecisions,
} from './mission-decision-lock.js';
import {
  assertApprovalUsable,
  computeApprovalPayloadHash,
  isApprovalRequestExpired,
  loadApprovalRequest,
  recordApprovalApplyResult,
  validateHumanFinalDecision,
  type ApprovalRequestRecord,
} from '../governance/approval-store.js';
import { hasAuthority, resolveIdentityContext } from '../authority.js';
import {
  MISSION_SCOPE_APPROVAL_CHANNEL,
  scopeApproveApprovalPayload,
  scopeApproveEffectBinding,
} from './mission-scope-payload.js';
import { loadMissionStateAtPath } from './mission-state-reader.js';
import { formatHumanHoldWait, humanHoldTaskBlocker } from './mission-gate-hold-proof.js';

function safeMissionRoot(missionDir: string): string {
  return assertSafeRepositoryPath(missionDir, { allowMissingLeaf: true });
}

function safeMissionArtifactPath(missionDir: string, relativePath: string): string {
  return assertSafeRepositoryPath(path.join(safeMissionRoot(missionDir), relativePath), {
    allowMissingLeaf: true,
  });
}

interface MissionFlightRecorder {
  ts: string;
  description: string;
  details: Record<string, unknown>;
}

const MISSION_FLIGHT_RECORDER_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/mission-flight-recorder.schema.json'
);
function missionFlightRecorderCatalogAtPath(filePath: string) {
  return defineCatalog<MissionFlightRecorder>({
    id: 'mission-flight-recorder',
    path: filePath,
    schema: MISSION_FLIGHT_RECORDER_SCHEMA_PATH,
  });
}

/** Load the human-facing flight recorder through schema and regular-file checks. */
export function loadMissionFlightRecorderAtPath(filePath: string): MissionFlightRecorder {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  if (!safeLstat(safeFilePath).isFile()) {
    throw new Error(`[MISSION_FLIGHT_RECORDER] record must be a regular file: ${filePath}`);
  }
  return missionFlightRecorderCatalogAtPath(safeFilePath).load();
}

function resolveApprovalActor(requestedBy?: string): string {
  const resolvedActor = baseRoleEnvText() || getRegisteredEnvText('USER') || 'mission_controller';
  const requested = String(requestedBy || '').trim();
  if (requested && requested !== resolvedActor) {
    throw new Error(
      `Approved-by identity mismatch: expected ${resolvedActor} but received ${requested}.`
    );
  }
  return resolvedActor;
}

/**
 * Materialize the operator-editable reconcile-work scaffold once a recovery
 * plan finds an interrupted provisioned write. Applying the manifest remains
 * a separate human-gated operation; resume only creates the bounded handoff.
 */
export function ensureRecoveryScaffold(missionId: string): string {
  const relativePath = `active/shared/tmp/reconciliation-${missionId}.scaffold.json`;
  const outputPath = assertSafeRepositoryPath(pathResolver.rootResolve(relativePath), {
    allowMissingLeaf: true,
  });
  if (safeExistsSync(outputPath)) return pathResolver.toRepoRelative(outputPath);
  return generateMissionWorkReconciliationScaffold({
    missionId,
    outputPath: relativePath,
    reason: 'Recover an interrupted provisioned artifact before orchestration replay.',
  }).manifest_path;
}

export async function createCheckpoint(args: {
  taskId: string;
  note: string;
  explicitMissionId?: string;
  readFocusedMissionId: () => string | null;
  writeFocusedMissionId: (missionId: string) => void;
  getGitHash: (cwd: string) => string;
  syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
}): Promise<void> {
  const { explicitMissionId, readFocusedMissionId } = args;
  if (explicitMissionId) {
    const targetMissionId = explicitMissionId.toUpperCase();
    const explicitState = loadState(targetMissionId);
    const explicitPath = findMissionPath(targetMissionId);
    if (explicitState?.status === 'active' && explicitPath) {
      return recordCheckpointForMission(targetMissionId, explicitPath, args);
    }
    logger.error(
      `Mission ${targetMissionId} is not active or could not be found. Checkpoint aborted.`
    );
    return;
  }

  const focusedMissionId = readFocusedMissionId();
  if (focusedMissionId) {
    const focusedState = loadState(focusedMissionId);
    const focusedPath = findMissionPath(focusedMissionId);
    if (focusedState?.status === 'active' && focusedPath) {
      return recordCheckpointForMission(focusedMissionId, focusedPath, args);
    }
  }

  const activeMissions = listActiveMissions();

  if (activeMissions.length === 0) {
    logger.error('No active mission found. Checkpoint aborted.');
    logger.info('  To activate a mission:  mission_controller start <MISSION_ID>');
    logger.info('  To see all missions:    mission_controller list');
    return;
  }

  if (activeMissions.length > 1) {
    logger.error(
      'Multiple active missions found. Checkpoint aborted to avoid writing to the wrong mission.'
    );
    logger.info(
      '  Specify the target mission explicitly: mission_controller checkpoint <MISSION_ID> <TASK_ID> "<NOTE>"'
    );
    logger.info(
      '  Or use: mission_controller checkpoint --mission-id <MISSION_ID> <TASK_ID> "<NOTE>"'
    );
    return;
  }

  const [activeMission] = activeMissions;
  return recordCheckpointForMission(activeMission.missionId, activeMission.missionPath, args);
}

async function recordCheckpointForMission(
  activeMissionId: string,
  missionPath: string,
  args: {
    taskId: string;
    note: string;
    writeFocusedMissionId: (missionId: string) => void;
    getGitHash: (cwd: string) => string;
    syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
  }
): Promise<void> {
  const { taskId, note, writeFocusedMissionId, getGitHash, syncProjectLedgerIfLinked } = args;
  const safeMissionDir = safeMissionRoot(missionPath);
  writeFocusedMissionId(activeMissionId);

  const state = loadState(activeMissionId);
  if (!state) return;

  // Phase B-1.5: every checkpoint emits a Trace, so the structured observability
  // pipeline (Chronos viewer, distill, error-classifier) can correlate
  // checkpoint events with surrounding actuator activity.
  const traceCtx = new TraceContext(`mission_controller:checkpoint:${activeMissionId}`, {
    actuator: 'mission_controller',
    missionId: activeMissionId,
    correlationId: state.correlation_id,
  });
  traceCtx.addEvent('checkpoint.requested', { task_id: taskId, note: note.slice(0, 200) });

  logger.info(`📸 Checkpoint for ${activeMissionId}: ${taskId}...`);
  let traceStatus: 'ok' | 'error' = 'ok';
  try {
    await withLock(`mission-${activeMissionId}`, async () => {
      traceCtx.startSpan('git.stage');
      try {
        safeExec('git', ['add', '.'], { cwd: safeMissionDir });
        traceCtx.endSpan('ok');
      } catch (err: any) {
        traceCtx.endSpan('error', err?.message);
        throw err;
      }

      let commitCreated = true;
      traceCtx.startSpan('git.commit');
      try {
        safeExec('git', ['commit', '-m', `checkpoint(${activeMissionId}): ${taskId} - ${note}`], {
          cwd: safeMissionDir,
        });
        traceCtx.endSpan('ok');
      } catch (_) {
        // git commit fails when there are no staged changes — that is the
        // "state-only checkpoint" path, NOT an error condition.
        logger.info('No new changes in mission repo — recording state-only checkpoint.');
        commitCreated = false;
        traceCtx.addEvent('git.commit.skipped_no_changes');
        traceCtx.endSpan('ok');
      }

      const hash = getGitHash(safeMissionDir);
      traceCtx.startSpan('state.save');
      const currentState = loadState(activeMissionId)!;
      currentState.git.latest_commit = hash;
      currentState.git.checkpoints.push({
        task_id: taskId,
        commit_hash: hash,
        ts: nowIso(),
      });
      await saveState(activeMissionId, currentState, { alreadyLocked: true });
      traceCtx.addEvent('checkpoint.recorded', {
        commit_hash: hash,
        commit_created: commitCreated,
        checkpoint_count: currentState.git.checkpoints.length,
      });
      traceCtx.endSpan('ok');

      logger.success(
        `✅ Recorded checkpoint ${hash} in mission repo${commitCreated ? '' : ' (state-only)'}.`
      );
    });

    traceCtx.startSpan('project_ledger.sync');
    try {
      await syncProjectLedgerIfLinked(activeMissionId);
      traceCtx.endSpan('ok');
    } catch (err: any) {
      // Ledger sync failure must not fail the checkpoint, but we record it.
      traceCtx.endSpan('error', err?.message);
      throw err;
    }

    traceCtx.startSpan('intent_delta.emit');
    try {
      await emitMissionLifecycleIntentSnapshot({
        missionId: activeMissionId,
        stage: 'execution',
        text: note || taskId,
        source: 'mission_state',
        traceRef: state.correlation_id,
      });
      traceCtx.endSpan('ok');
    } catch (err: any) {
      traceCtx.endSpan('error', err?.message);
      throw err;
    }
  } catch (err: any) {
    traceStatus = 'error';
    logger.error(`Checkpoint failed: ${err.message}`);
  } finally {
    // Persistence must never break the checkpoint flow itself.
    try {
      const trace = traceCtx.finalize();
      // If finalize ran via the inner try/finally already setting status, force
      // the rootSpan status to reflect outer outcome (children may have all been ok
      // but a step after the lock could still have thrown).
      if (traceStatus === 'error' && trace.rootSpan.status !== 'error') {
        trace.rootSpan.status = 'error';
      }
      persistTrace(trace);
    } catch (persistErr: any) {
      logger.warn(
        `[mission-maintenance] Failed to persist checkpoint trace: ${persistErr?.message || persistErr}`
      );
    }
  }
}

export interface ScopeChangeApprovalResult {
  approval: ApprovalRequestRecord;
  /** The authenticated human who approved — recorded as approved_by. */
  humanDecider: string;
}

/**
 * Same contract as mission-work-reconciliation: requesting and applying an
 * approval-mediated mutation requires the mission_controller role (the
 * controller CLI self-identifies as it) or SUDO. What it does NOT require is
 * SUDO itself — that is the point of the approval path.
 */
function assertScopeApprovalAuthority(): void {
  const identity = resolveIdentityContext();
  if (identity.role !== 'mission_controller' && !hasAuthority('SUDO')) {
    throw new Error('Mission controller authority is required for scope approval mediation.');
  }
}

/**
 * Fail-closed validation that an approval record authorizes THIS scope
 * change: approved status, unexpired, bound to this mission, this exact
 * goal/reason/success-condition (payloadHash), and this effect. Mirrors
 * `assertReconciliationApproval` in mission-work-reconciliation.ts. Kept
 * here (inside the lifecycle SCC) rather than in mission-scope-approval.ts
 * so the apply side does not import the request side — that edge would close
 * a module cycle via approval-store.
 */
export function assertScopeChangeApproval(input: {
  approvalRequestId: string;
  missionId: string;
  goalSummary: string;
  reason: string;
  successCondition: string;
}): ScopeChangeApprovalResult {
  const missionId = input.missionId.toUpperCase();
  const approval = loadApprovalRequest(MISSION_SCOPE_APPROVAL_CHANNEL, input.approvalRequestId);
  const humanApproval = approval?.workflow?.approvals?.find(
    (entry) =>
      entry.status === 'approved' && entry.decidedByType === 'human' && entry.authenticated === true
  );
  if (!approval || approval.kind !== 'mission_gate' || approval.status !== 'approved') {
    throw new Error(
      `[POLICY_VIOLATION] scope-approve requires an approved mission_gate request: ${input.approvalRequestId}`
    );
  }
  if (isApprovalRequestExpired(approval)) {
    throw new Error(`[POLICY_VIOLATION] scope approval has expired: ${approval.id}`);
  }
  assertApprovalUsable(approval, { consumer: 'mission_scope_approve' });
  if (approval.source?.missionId?.toUpperCase() !== missionId) {
    throw new Error('[POLICY_VIOLATION] scope approval is bound to a different mission');
  }
  const effectBinding = scopeApproveEffectBinding(missionId);
  if (approval.accountability?.effectBinding !== effectBinding) {
    throw new Error('[POLICY_VIOLATION] scope approval is bound to a different effect');
  }
  const payloadHash = computeApprovalPayloadHash(
    scopeApproveApprovalPayload(missionId, input.goalSummary, input.reason, input.successCondition)
  );
  if (approval.accountability?.payloadHash !== payloadHash) {
    throw new Error(
      '[POLICY_VIOLATION] scope approval is bound to a different goal/reason/success-condition'
    );
  }
  if (!humanApproval) {
    throw new Error('[POLICY_VIOLATION] scope-approve requires an authenticated human approval');
  }
  validateHumanFinalDecision({
    accountability: approval.accountability,
    decidedByType: humanApproval.decidedByType,
    authenticated: humanApproval.authenticated,
    authMethod: humanApproval.authMethod,
    payloadHash: humanApproval.payloadHash,
    effectBinding: humanApproval.effectBinding,
    phase: 'recheck',
  });
  return {
    approval,
    humanDecider: humanApproval.approvedBy || approval.decidedBy || 'unknown-human',
  };
}

export async function approveScopeChange(args: {
  missionId: string;
  approvedBy?: string;
  reason: string;
  goalSummary: string;
  successCondition?: string;
  /**
   * When set, an authenticated human approval from the `mission-scope`
   * approval channel substitutes for SUDO: the request must be an approved,
   * unexpired `mission_gate` record hash-bound to this mission and this exact
   * goal/reason/success-condition (see mission-scope-approval.ts). The human
   * decider on the record becomes `approvedBy` — env identity is ignored.
   */
  approvalRequestId?: string;
  syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
}): Promise<void> {
  const approvalRequestId = String(args.approvalRequestId || '').trim();
  if (approvalRequestId) {
    assertScopeApprovalAuthority();
  } else {
    assertCanGrantMissionAuthority();
  }
  const missionId = args.missionId.toUpperCase();
  const missionPathCandidate = findMissionPath(missionId);
  if (!missionPathCandidate) {
    throw new Error(`Mission directory for ${missionId} not found.`);
  }
  safeMissionRoot(missionPathCandidate);

  const goalSummary = String(args.goalSummary || '').trim();
  if (!goalSummary) {
    throw new Error('A non-empty goal summary is required to approve a scope change.');
  }
  const successCondition = String(args.successCondition || goalSummary).trim();
  const approvedAt = nowIso();
  const approvalResult = approvalRequestId
    ? assertScopeChangeApproval({
        approvalRequestId,
        missionId,
        goalSummary,
        reason: args.reason,
        successCondition,
      })
    : null;
  const approvedBy = approvalResult
    ? approvalResult.humanDecider
    : resolveApprovalActor(args.approvedBy);

  await withLock(`mission-${missionId}`, async () => {
    const state = loadState(missionId);
    if (!state) {
      throw new Error(`Mission ${missionId} not found.`);
    }

    const intent = buildCanonicalIntentBody(state, goalSummary) ?? { goal: goalSummary };

    const change = recordApprovedIntentScopeChange({
      missionId,
      approvedBy,
      reason: args.reason,
      intent,
      stage: 'scope_change',
      approvedAt,
    });

    state.intent = {
      ...(state.intent || {}),
      goal_summary: goalSummary,
      success_condition: successCondition,
      outcome_ids: state.intent?.outcome_ids || [],
    };
    state.context = {
      ...(state.context || {}),
      approved_scope_change: {
        approved_by: change.change.approved_by,
        approved_at: change.change.approved_at,
        reason: change.change.reason,
        previous_origin_snapshot_id: change.change.previous_origin_snapshot_id,
        new_origin_snapshot_id: change.change.new_origin_snapshot_id,
        goal_summary: goalSummary,
        success_condition: successCondition,
      },
    };
    state.history.push({
      ts: approvedAt,
      event: 'SCOPE_APPROVED',
      note: `Approved scope change by ${approvedBy}: ${args.reason}`,
    });

    await saveState(missionId, state, { alreadyLocked: true });
    // recordApprovedIntentScopeChange already emitted the new `origin`
    // snapshot. Do not append a second goal-only `current` snapshot here:
    // dropping the approved constraints/deliverables from that same event
    // would manufacture a minor field-churn delta immediately after a
    // legitimate rebaseline.

    // The approved rebaseline IS the repair the intent-drift gate failure
    // asked for: a blocked verify/finish upserts `repair-intent-drift` into
    // NEXT_TASKS.json, and leaving it open re-blocks the finish exit gate
    // and bounces the mission back to active. Close it with evidence.
    const driftRepairTaskId = 'repair-intent-drift';
    writeMissionNextTasks(missionPathCandidate, (tasks) => {
      const driftRepair = tasks.find(
        (task) =>
          String(task.task_id || '') === driftRepairTaskId &&
          !MISSION_TASK_CLOSED_STATUSES.has(String(task.status || 'planned').toLowerCase())
      );
      if (!driftRepair) return undefined;
      const reportPath = safeMissionArtifactPath(
        missionPathCandidate,
        `evidence/${driftRepairTaskId}.md`
      );
      safeWriteFile(
        reportPath,
        [
          `# ${driftRepairTaskId}`,
          '',
          'The intent-drift gate failure was resolved by an approved scope rebaseline.',
          '',
          `- approved_by: ${approvedBy}`,
          `- approved_at: ${approvedAt}`,
          `- reason: ${args.reason}`,
          `- new goal: ${goalSummary}`,
          `- previous origin snapshot: ${change.change.previous_origin_snapshot_id}`,
          `- new origin snapshot: ${change.change.new_origin_snapshot_id}`,
          '',
        ].join('\n')
      );
      driftRepair.status = 'completed';
      return tasks;
    });
  });

  try {
    await args.syncProjectLedgerIfLinked(missionId);
  } catch (err: any) {
    logger.warn(
      `[mission-maintenance] scope approval ledger sync skipped for ${missionId}: ${err?.message || err}`
    );
  }
  if (approvalResult && approvalRequestId) {
    try {
      recordApprovalApplyResult('mission_controller', {
        channel: MISSION_SCOPE_APPROVAL_CHANNEL,
        requestId: approvalRequestId,
        applyResult: {
          appliedAt: nowIso(),
          appliedBy: baseRoleEnvText() || getRegisteredEnvText('USER') || 'mission_controller',
          result: 'success',
        },
      });
    } catch (err: any) {
      logger.warn(
        `[mission-maintenance] scope approval apply-result recording skipped for ${missionId}: ${err?.message || err}`
      );
    }
  }
  logger.success(
    `✅ Approved scope change for ${missionId} by ${approvedBy} and reset the origin baseline to "${goalSummary}".`
  );
}

/**
 * Window in milliseconds during which repeated RESUME calls are coalesced
 * into a single history entry. Prevents history bloat across orchestrator
 * restarts / supervisor flapping for long-running (24h+) missions.
 */
export const RESUME_IDEMPOTENCY_WINDOW_MS = 60_000;

/**
 * Returns true if a fresh RESUME entry should be skipped because the most
 * recent history entry is already a RESUME within the idempotency window.
 * Pure function — exported for unit testing.
 */
export function shouldSkipResumeEntry(
  history: Array<{ ts: string; event: string }>,
  now: Date = new Date(),
  windowMs: number = RESUME_IDEMPOTENCY_WINDOW_MS
): boolean {
  const last = history[history.length - 1];
  if (!last || last.event !== 'RESUME') return false;
  const lastMs = new Date(last.ts).getTime();
  if (Number.isNaN(lastMs)) return false;
  return now.getTime() - lastMs < windowMs;
}

export async function resumeMission(
  id: string | undefined,
  args: {
    readFocusedMissionId: () => string | null;
    writeFocusedMissionId: (missionId: string) => void;
    getCurrentBranch: (cwd: string) => string;
    syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
  }
): Promise<void> {
  let targetId = id?.toUpperCase();

  if (!targetId) {
    for (const { missionId: active } of listActiveMissions()) {
      targetId = active;
      break;
    }

    if (!targetId) {
      logger.warn('No active mission found to resume.');
      return;
    }
  }

  // Pre-flight read (no mutation) — used only for branch switch decision and flight recorder display.
  const preState = loadState(targetId);
  if (!preState) throw new Error(`Mission ${targetId} not found.`);

  if (!['active', 'paused', 'failed', 'validating', 'distilling'].includes(preState.status)) {
    throw new Error(
      `[MISSION_RESUME_NOT_READY] Mission ${targetId} is ${preState.status}. Start a planned Mission before replaying work.`
    );
  }
  requireMissionScopeRegistration({
    tenantSlug: preState.tenant_slug,
    organizationId: preState.organization_id,
  });
  requireMissionDependencies({ id: targetId, state: preState });

  logger.info(`🔄 Resuming Mission: ${targetId}...`);
  const missionPathCandidate = findMissionPath(targetId);
  if (!missionPathCandidate) throw new Error(`Mission ${targetId} path not found.`);
  const missionPath = safeMissionRoot(missionPathCandidate);

  const replayPlan = loadMissionOrchestrationReplayPlan(targetId);
  if (replayPlan.recovery_required) {
    let scaffoldPath = 'unavailable';
    try {
      scaffoldPath = ensureRecoveryScaffold(targetId);
    } catch (error) {
      logger.warn(
        `Journal recovery scaffold could not be generated: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    logger.warn(
      `Journal recovery blocked: ${replayPlan.unverified_provisioned_entries.length} unverified and ${replayPlan.missing_provisioned_entries.length} missing provision receipt(s) detected; automatic replay is stopped. Complete reconcile-work using scaffold=${scaffoldPath}.`
    );
    throw new Error(
      `[MISSION_RECOVERY_REQUIRED] Complete reconcile-work using scaffold=${scaffoldPath} before resuming ${targetId}.`
    );
  }
  const currentBranch = args.getCurrentBranch(missionPath);
  if (currentBranch !== preState.git.branch) {
    safeExec('git', ['checkout', preState.git.branch], { cwd: missionPath });
  }

  if (replayPlan.next_event) {
    logger.info(
      t('mission_ops:resume_journal_next_event', {
        eventType: replayPlan.next_event.event_type,
        eventId: replayPlan.next_event.event_id,
        count: replayPlan.replay_count,
      })
    );
    // Restart the detached worker for the pending event. The replay plan used
    // to be display-only, so a failed chain stayed stalled until a surface
    // re-enqueued it by hand — resume is the operator's retry lever.
    const replayEventPath = startMissionOrchestrationWorker(replayPlan.next_event);
    logger.info(
      t('mission_ops:resume_worker_restarted', {
        eventId: replayPlan.next_event.event_id,
        path: replayEventPath,
      })
    );
  } else {
    logger.info(t('mission_ops:resume_journal_nothing'));
  }
  const recovery = recoverMissionRequestedTasks(targetId);
  logger.info(
    `lease 回収: requested=${recovery.requested_count} / waiting=${recovery.waiting_count} / reissued=${recovery.reissued_count}`
  );
  const blockedRetry = reissueBlockedMissionTasks(targetId);
  if (blockedRetry.reissued_task_ids.length > 0) {
    logger.info(
      t('mission_ops:resume_blocked_reissued', {
        taskIds: blockedRetry.reissued_task_ids.join(', '),
      })
    );
  }

  const flightRecorderPath = safeMissionArtifactPath(missionPath, 'LATEST_TASK.json');
  if (safeExistsSync(flightRecorderPath)) {
    const task = loadMissionFlightRecorderAtPath(flightRecorderPath);
    logger.warn(`📍 FLIGHT RECORDER DETECTED: Last intended task was: ${task.description}`);
    logger.info('Please verify the physical state and continue from this point.');
  }

  // Atomic RESUME: re-load fresh state inside the lock to avoid clobbering
  // a concurrent checkpoint, and dedupe RESUMEs within the idempotency window.
  let resumeEntryRecorded = false;
  await withLock(`mission-${targetId}`, async () => {
    const fresh = loadState(targetId!)!;
    const now = new Date();
    if (shouldSkipResumeEntry(fresh.history, now)) {
      const lastTs = new Date(fresh.history[fresh.history.length - 1].ts).getTime();
      logger.info(
        `↳ Skipping RESUME entry (last RESUME was ${Math.round(
          (now.getTime() - lastTs) / 1000
        )}s ago, within idempotency window).`
      );
    } else {
      fresh.history.push({
        ts: now.toISOString(),
        event: 'RESUME',
        note: 'Session re-established.',
      });
      resumeEntryRecorded = true;
      await saveState(targetId!, fresh, { alreadyLocked: true });
    }
  });

  // The provider runtime supervisor owns provider/agent process prewarm. A
  // paused goal is a mission-worker concern, so hand it to a dedicated,
  // journaled orchestration event after the explicit resume is recorded.
  // A resume coalesced with a recent one already has a recovery event.
  if (resumeEntryRecorded) {
    const recoveryEvent = enqueueMissionOrchestrationEvent({
      eventType: 'mission_worker_recovery_requested',
      missionId: targetId,
      requestedBy: 'mission_controller',
      correlationId: `mission-resume:${targetId}`,
      payload: { operation: 'resume_goal_driven' },
    });
    const recoveryEventPath = startMissionOrchestrationWorker(recoveryEvent);
    logger.info(
      `Mission worker recovery started: ${recoveryEvent.event_id} (${recoveryEventPath})`
    );
  }

  await args.syncProjectLedgerIfLinked(targetId);
  args.writeFocusedMissionId(targetId);
  logger.success(`✅ Mission ${targetId} is back in focus.`);
}

export async function recordTask(
  missionId: string,
  description: string,
  details: any = {}
): Promise<void> {
  const upperId = missionId.toUpperCase();
  const missionDir = findMissionPath(upperId);
  if (!missionDir) throw new Error(`Mission ${upperId} not found.`);
  const detailRecord =
    details && typeof details === 'object' ? (details as Record<string, unknown>) : {};

  const safeMissionDir = safeMissionRoot(missionDir);
  const flightRecorderPath = safeMissionArtifactPath(safeMissionDir, 'LATEST_TASK.json');
  const flightRecorder = missionFlightRecorderCatalogAtPath(flightRecorderPath).validate(
    {
      ts: nowIso(),
      description,
      details: detailRecord,
    },
    flightRecorderPath
  );
  safeWriteFile(flightRecorderPath, JSON.stringify(flightRecorder, null, 2));

  await withLock(`mission-${upperId}`, async () => {
    const state = loadState(upperId);
    if (!state) return;
    const context = { ...(state.context || {}) } as Record<string, unknown>;
    context.last_action = description;
    if (typeof detailRecord.next_step === 'string' && detailRecord.next_step.trim()) {
      context.next_step = detailRecord.next_step.trim();
    }
    if (
      typeof detailRecord.routing_decision_summary === 'string' &&
      detailRecord.routing_decision_summary.trim()
    ) {
      context.routing_decision_summary = detailRecord.routing_decision_summary.trim();
    }
    if (typeof detailRecord.context_pack_id === 'string' && detailRecord.context_pack_id.trim()) {
      context.context_pack_id = detailRecord.context_pack_id.trim();
    }
    if (
      typeof detailRecord.context_pack_path === 'string' &&
      detailRecord.context_pack_path.trim()
    ) {
      context.context_pack_path = detailRecord.context_pack_path.trim();
    }
    if (
      typeof detailRecord.context_pack_summary === 'string' &&
      detailRecord.context_pack_summary.trim()
    ) {
      context.context_pack_summary = detailRecord.context_pack_summary.trim();
    }
    if (
      typeof detailRecord.context_chars === 'number' &&
      Number.isFinite(detailRecord.context_chars)
    ) {
      context.context_chars = detailRecord.context_chars;
    }
    if (
      typeof detailRecord.pruned_chars === 'number' &&
      Number.isFinite(detailRecord.pruned_chars)
    ) {
      context.pruned_chars = detailRecord.pruned_chars;
    }
    if (typeof detailRecord.rollup_used === 'boolean') {
      context.rollup_used = detailRecord.rollup_used;
    }
    if (typeof detailRecord.result_schema_ok === 'boolean') {
      context.result_schema_ok = detailRecord.result_schema_ok;
    }
    if (typeof detailRecord.needs_count === 'number' && Number.isFinite(detailRecord.needs_count)) {
      context.needs_count = detailRecord.needs_count;
    }
    if (
      detailRecord.context_pack_pruning_summary &&
      typeof detailRecord.context_pack_pruning_summary === 'object'
    ) {
      context.context_pack_pruning_summary = detailRecord.context_pack_pruning_summary;
    }
    if (
      detailRecord.work_item_dispatch_summary &&
      typeof detailRecord.work_item_dispatch_summary === 'object'
    ) {
      context.work_item_dispatch_summary = detailRecord.work_item_dispatch_summary;
    }
    if (
      detailRecord.ticket_dispatch_summary &&
      typeof detailRecord.ticket_dispatch_summary === 'object'
    ) {
      context.ticket_dispatch_summary = detailRecord.ticket_dispatch_summary;
    }
    if (
      typeof detailRecord.drift_watchdog_summary === 'string' &&
      detailRecord.drift_watchdog_summary.trim()
    ) {
      context.work_item_dispatch_summary = {
        ...(context.work_item_dispatch_summary &&
        typeof context.work_item_dispatch_summary === 'object'
          ? (context.work_item_dispatch_summary as Record<string, unknown>)
          : {}),
        drift_watchdog_summary: detailRecord.drift_watchdog_summary.trim(),
      };
    }
    state.context = context as NonNullable<typeof state.context>;
    state.history.push({
      ts: nowIso(),
      event: 'RECORD_TASK',
      note: description,
    });
    await saveState(upperId, state, { alreadyLocked: true });
  });

  // CD-09: a record-task naming a task pins the customer decisions it starts
  // on (once: a later record-task for the same task keeps the pin).
  if (typeof detailRecord.task_id === 'string' && detailRecord.task_id.trim()) {
    pinTaskDecisions({
      missionId: upperId,
      taskId: detailRecord.task_id.trim(),
      mode: 'if_absent',
    });
  }

  logger.info(`📝 [FlightRecorder] Intention recorded: ${description}`);
}

export async function recordEvidence(args: {
  missionId: string;
  taskId: string;
  note: string;
  evidence?: string[];
  teamRole?: string;
  actorId?: string;
  actorType?: MissionActorType;
  provider?: string; // estimated usage entry; inferred from actorId when omitted
  taskBinding?: TaskEvidenceBinding;
  getGitHash: (cwd: string) => string;
  syncProjectLedgerIfLinked: (missionId: string) => Promise<void>;
}): Promise<RecordEvidenceResult> {
  const upperId = args.missionId.toUpperCase();
  const missionPathCandidate = findMissionPath(upperId);
  if (!missionPathCandidate) throw new Error(`Mission ${upperId} not found.`);
  const missionPath = safeMissionRoot(missionPathCandidate);
  let taskCompletion: RecordEvidenceResult['task_completion'];
  let evidenceTaskId: string | undefined;

  // Runtime claims carry a verified actor. Reuse it when the caller did not
  // redundantly pass --actor-id; the fence below still validates the claim.
  const actorId = args.actorId ?? args.taskBinding?.actorId;
  const state = loadState(upperId);
  if (!state) throw new Error(`Mission ${upperId} state not found.`);
  if (state.status === 'archived') {
    throw new Error(`Mission ${upperId} is archived. Evidence cannot be recorded.`);
  }

  logger.info(`🧾 Evidence for ${upperId}: ${args.taskId}...`);

  // A task replaced by supersede-task is closed: evidence for it would
  // re-open nothing and only confuse the ledger (record it on the replacement).
  const recordedTask = (() => {
    try {
      return readMissionNextTasks(missionPath).find(
        (entry) => String(entry.task_id || '') === args.taskId
      );
    } catch {
      return undefined;
    }
  })();
  // N1: any superseded status is refused (an unproven one is reported for repair).
  const supersededRefusal = supersededTaskRefusal(missionPath, recordedTask, 'record-evidence');
  if (supersededRefusal) throw new Error(supersededRefusal);

  // Stamp the deliverable's file mtime so the retrospective can tell
  // record-as-you-go apart from evidence reconstructed at mission close —
  // deliverables written long after the work look identical without it.
  const deliverableRelPath = (() => {
    try {
      const task = recordedTask;
      const rel = String(task?.deliverable || '');
      if (!rel) return null;
      const candidate = path.resolve(missionPath, rel);
      if (!pathResolver.isPathInside(missionPath, candidate) || !safeExistsSync(candidate))
        return null;
      return { rel, mtime: new Date(safeStat(candidate).mtimeMs).toISOString() };
    } catch {
      return null;
    }
  })();

  // CD-09: reconcile the task's pinned customer decisions before the evidence
  // is recorded. A stale result does not block it; it files a rework WorkItem.
  // Only counts, the consumer id and WorkItem ids reach the (public) ledger.
  await withLock(`mission-${upperId}`, async () => {
    // m4: re-checked under the mission lock (a supersede may have landed since).
    const lockedTask = readMissionNextTasks(missionPath).find(
      (entry) => String(entry.task_id || '') === args.taskId
    );
    const lockedRefusal = supersededTaskRefusal(missionPath, lockedTask, 'record-evidence');
    if (lockedRefusal) throw new Error(lockedRefusal);
    assertMissionSnapshotExpectation(upperId);
    const mutationState = loadState(upperId);
    if (!mutationState) throw new Error(`Mission ${upperId} state not found.`);
    withTaskEvidenceFence(
      args.taskBinding,
      {
        missionId: upperId,
        taskId: args.taskId,
        actorId,
        missionPath,
        tier: mutationState.tier,
        tenantSlug: mutationState.tenant_slug,
        status: mutationState.status,
      },
      (verified) => {
        const decisionCheck = reconcileTaskDecisions({ missionId: upperId, taskId: args.taskId });
        appendMissionExecutionLedgerEntry({
          mission_id: upperId,
          mission_path_hint: missionPath,
          event_type: 'evidence_recorded',
          task_id: args.taskId,
          team_role: args.teamRole,
          actor_id: actorId,
          actor_type: args.actorType || (actorId ? 'agent' : undefined),
          decision: args.note,
          evidence: args.evidence || [],
          payload: {
            mission_status: state.status,
            ...(args.taskBinding
              ? {
                  task_binding: {
                    work_item_id: args.taskBinding.workItemId,
                    lease_id: args.taskBinding.leaseId,
                    artifact_path: args.taskBinding.artifactPath,
                    artifact_sha256: args.taskBinding.artifactSha256,
                    verified_sources: args.taskBinding.verifiedSources ?? [],
                  },
                }
              : {}),
            ...(deliverableRelPath
              ? {
                  deliverable_path: deliverableRelPath.rel,
                  deliverable_mtime: deliverableRelPath.mtime,
                  deliverable_age_seconds: Math.max(
                    0,
                    Math.round((Date.now() - Date.parse(deliverableRelPath.mtime)) / 1000)
                  ),
                }
              : {}),
            ...(decisionCheck.consumer ? { customer_decision_lock: decisionCheck } : {}),
          },
        });
        evidenceTaskId = lockedTask ? args.taskId : undefined;

        // Close the NEXT_TASKS.json task out when its deliverable now exists and
        // its dependencies are already done — otherwise the documented
        // checkpoint+record-evidence flow (execution.md) silently never closes a
        // task, and `finish` fails with "Pending tasks remain" even though every
        // deliverable is in place. Gated on this explicit, task_id-scoped call so
        // a bare file-existence check is never trusted without an agent
        // deliberately asserting the work for THAT task is done.
        // CD-09: a task waiting for a customer decision keeps its evidence but is
        // not closed (nor any cascade candidate that is itself held).
        const heldIds = decisionCheck.held_proposal_ids ?? [];
        if (heldIds.length > 0) {
          logger.warn(
            `task ${args.taskId} not completed — it waits for a customer decision (requires_customer) | the evidence is recorded; confirm the customer decision (customer-decision confirm), then resume the mission | mission=${upperId} consumer=${decisionCheck.consumer ?? ''} proposals=${heldIds.join(',')}`
          );
        }
        // A task after an unapproved required human hold keeps its evidence too.
        const holdBlocker = humanHoldTaskBlocker(upperId, missionPath, () =>
          readMissionNextTasks(missionPath)
        );
        const ownHold = holdBlocker(args.taskId);
        if (ownHold) logger.warn(formatHumanHoldWait(upperId, args.taskId, ownHold));
        const autoComplete = tryAutoCompleteTaskFromEvidence(missionPath, args.taskId, {
          verifiedSourceTarget: verified.sourceTarget,
          canCascade: reviewTargetCascadeGuard(missionPath),
          // The task's own check re-reads its lock too, so a failed reconcile never
          // lets a held task close (the hold check fails closed).
          isHeld: (taskId) =>
            (taskId === args.taskId && heldIds.length > 0) ||
            Boolean(holdBlocker(taskId)) ||
            isTaskAwaitingCustomerDecision({ missionId: upperId, taskId }),
        });
        taskCompletion = {
          completed: autoComplete.completed,
          reason: autoComplete.reason,
          cascaded: autoComplete.cascaded,
          ...(autoComplete.blockers ? { blockers: autoComplete.blockers } : {}),
        };
        if (
          !autoComplete.completed &&
          autoComplete.reason !== 'already completed' &&
          heldIds.length === 0 &&
          !ownHold
        ) {
          const nextStep = autoComplete.blockers?.review_receipt_missing
            ? `record the review via pnpm mission review-task ${upperId} ${args.taskId} <reviewer-agent-id> (a review task closes only through review-task, never through record-evidence)`
            : 'write the deliverable / close the listed dependencies, then record-evidence again';
          logger.warn(
            `task ${args.taskId} not completed — ${autoComplete.reason} | next: ${nextStep} | mission=${upperId}`
          );
        }
        if (autoComplete.completed) {
          logger.info(`✅ Task "${args.taskId}" auto-completed (${autoComplete.reason}).`);
          recordDirectCliTaskUsage({
            ...args,
            actorId,
            ...autoComplete,
            state,
            event: 'record_evidence',
          });
          for (const cascadedId of autoComplete.cascaded) {
            logger.info(
              `✅ Task "${cascadedId}" auto-completed (dependencies satisfied via cascade).`
            );
          }
        }
      }
    );
    // Large media (meeting audio) is gitignored first — existing missions get
    // the ignore lazily here — and a failed add never aborts the evidence record.
    stageMissionRepoChanges(missionPath);
    try {
      safeExec('git', ['commit', '-m', `evidence(${upperId}): ${args.taskId} - ${args.note}`], {
        cwd: missionPath,
      });
    } catch (_) {
      logger.info('No new changes in mission repo after evidence record.');
    }

    const hash = args.getGitHash(missionPath);
    const currentState = loadState(upperId)!;
    currentState.git.latest_commit = hash;
    currentState.history.push({
      ts: nowIso(),
      event: 'EVIDENCE',
      note: `${args.taskId}: ${args.note}`,
    });
    await saveState(upperId, currentState, { alreadyLocked: true });
  });

  await args.syncProjectLedgerIfLinked(upperId);
  logger.success(`✅ Recorded evidence for ${upperId}.`);
  return {
    mission_id: upperId,
    task_id: args.taskId,
    task_completion: taskCompletion,
    ...(evidenceTaskId ? { evidence_task_id: evidenceTaskId } : {}),
  };
}

export interface RecordEvidenceResult {
  mission_id: string;
  task_id: string;
  evidence_task_id?: string;
  /** Auto-complete outcome for the task (absent when the fence skipped it). */
  task_completion?: {
    completed: boolean;
    reason: string;
    cascaded: string[];
    blockers?: TaskCompletionBlockers;
  };
}

/** Distinct actor_ids that recorded evidence for `taskId` in this mission's execution ledger. */
function findLedgerActorIdsForTask(missionPath: string, taskId: string): string[] {
  const ledgerPath = safeMissionArtifactPath(missionPath, 'execution-ledger.jsonl');
  if (!safeExistsSync(ledgerPath)) return [];
  const actorIds = new Set<string>();
  const entries = readJsonLines<Record<string, unknown> | null>(ledgerPath, {
    onMalformed: 'skip',
    map: (value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null,
  });
  for (const entry of entries) {
    // Dispatchers, observers and reviewers may also name this task. Only the
    // task-scoped evidence assertion identifies its producer for direct work.
    if (entry?.event_type !== 'evidence_recorded' || entry.task_id !== taskId) continue;
    const actorId = typeof entry.actor_id === 'string' ? entry.actor_id.trim() : '';
    if (actorId) actorIds.add(actorId);
  }
  return Array.from(actorIds);
}

/** Refuse a review whose task or target supersede-task closed (ids only). */
function assertReviewNotSuperseded(
  missionPath: string,
  tasks: Array<Record<string, unknown>>,
  reviewTaskId: string,
  reviewTargetId: string
): void {
  for (const taskId of [reviewTaskId, reviewTargetId]) {
    const task = tasks.find((entry) => String(entry.task_id || '') === taskId);
    const refusal = supersededTaskRefusal(missionPath, task, 'review-task');
    if (refusal) throw new Error(refusal);
  }
}

/** File existence never identifies who produced a different task's output. */
function reviewTargetCascadeGuard(missionPath: string): (taskId: string) => boolean {
  const reviewTargets = new Set(
    readMissionNextTasks(missionPath)
      .map((task) => String(task.review_target || ''))
      .filter(Boolean)
  );
  return (taskId) =>
    !reviewTargets.has(taskId) || findLedgerActorIdsForTask(missionPath, taskId).length > 0;
}

export interface RecordArtifactReviewResult {
  /** Whether the receipt satisfies legacy actor-claim separation + no-blocking-findings. */
  status: 'recorded' | 'blocked';
  /** Whether the review task itself was auto-completed as a result. */
  taskCompleted: boolean;
  /** Non-empty only when status === 'blocked' — why the receipt doesn't clear the gate. */
  reasons: string[];
  receiptPath: string;
  /** Close-out guidance; see buildReviewCloseOutStep. Present while the task is open. */
  next_step?: string;
}

/**
 * Record a REAL review verdict for a review-kind task — the strict
 * counterpart to `recordEvidence` that `isReviewTaskSatisfied`
 * (mission-lifecycle.ts) requires before a review-kind task can complete.
 *
 * The legacy separation check derives `implementer_agent_ids` from this
 * mission's execution ledger rather than accepting the list from the reviewer.
 * Matching actor labels fail, but ledger actor IDs and reviewerAgentId remain
 * attribution claims, not authenticated actor/execution provenance. Different
 * labels can still name the same actor or runtime. See artifact-review.ts's
 * explicit assurance and opt-in authenticated_execution policy.
 */
export async function recordArtifactReview(args: {
  missionId: string;
  reviewTaskId: string;
  reviewerAgentId: string;
  findings?: ArtifactReviewFinding[];
  reviewerTeamRole?: 'reviewer' | 'qa';
  specialistRoles?: string[];
  provider?: string; // estimated usage entry; inferred from reviewerAgentId when omitted
  getGitHash: (cwd: string) => string;
}): Promise<RecordArtifactReviewResult> {
  const upperId = args.missionId.toUpperCase();
  const missionPathCandidate = findMissionPath(upperId);
  if (!missionPathCandidate) throw new Error(`Mission ${upperId} not found.`);
  const missionPath = safeMissionRoot(missionPathCandidate);

  const state = loadState(upperId);
  if (!state) throw new Error(`Mission ${upperId} state not found.`);
  if (state.status === 'archived') {
    throw new Error(`Mission ${upperId} is archived. Reviews cannot be recorded.`);
  }

  const nextTasks = readMissionNextTasks(missionPath);
  const task = nextTasks.find((entry) => String(entry.task_id || '') === args.reviewTaskId);
  if (!task) throw new Error(`Task "${args.reviewTaskId}" not found in NEXT_TASKS.json.`);
  const reviewTargetId = String(task.review_target || '');
  if (!reviewTargetId) {
    throw new Error(
      `Task "${args.reviewTaskId}" has no review_target — it is not a review-kind task.`
    );
  }
  const targetTask = nextTasks.find((entry) => String(entry.task_id || '') === reviewTargetId);
  // m4: a superseded review task, or a review of a superseded task, records nothing.
  assertReviewNotSuperseded(missionPath, nextTasks, args.reviewTaskId, reviewTargetId);
  const deliverable = String(targetTask?.deliverable || targetTask?.target_path || '');
  if (!deliverable) {
    throw new Error(`Review target "${reviewTargetId}" has no deliverable to review.`);
  }
  const artifactCandidate = path.resolve(missionPath, deliverable);
  if (!pathResolver.isPathInside(missionPath, artifactCandidate)) {
    throw new Error(`Reviewed artifact must remain inside the mission directory: ${deliverable}`);
  }
  const artifactPath = assertSafeRepositoryPath(artifactCandidate, { allowMissingLeaf: false });
  if (!safeExistsSync(artifactPath)) {
    throw new Error(`Reviewed artifact does not exist yet: ${deliverable}`);
  }
  // artifact_review_profile / the receipt store the artifact path
  // repo-root-relative (matching validateMissionArtifactReviewGate's
  // pathResolver.rootResolve, and mission-governance.test.ts's convention),
  // not mission-relative.
  const artifactReference = pathResolver.toRepoRelative(artifactPath);

  logger.info(
    `🔍 Recording review for ${upperId}: ${args.reviewTaskId} (target: ${reviewTargetId})...`
  );

  const implementerAgentIds = findLedgerActorIdsForTask(missionPath, reviewTargetId);
  const sha256Value = hashArtifactForReview(artifactPath);
  const kind = inferArtifactReviewKind(deliverable);

  const reviewerTeamRole = args.reviewerTeamRole || 'reviewer';
  // The receipt schema requires at least one entry in both arrays — fall
  // back to the team role / a generic review scope rather than let an
  // empty-array caller silently produce a receipt that fails validation.
  const specialistRoles =
    args.specialistRoles && args.specialistRoles.length > 0
      ? args.specialistRoles
      : [reviewerTeamRole];
  const acceptanceCriteria =
    Array.isArray(task.acceptance_criteria) && task.acceptance_criteria.length > 0
      ? task.acceptance_criteria.map(String)
      : ['Reviewed for correctness, security, and regression risk.'];

  const receipt = buildArtifactReviewReceipt({
    reviewId: `${args.reviewTaskId}-r1`,
    missionId: upperId,
    reviewTaskId: args.reviewTaskId,
    reviewTargetTaskId: reviewTargetId,
    artifact: { path: artifactReference, sha256: sha256Value, kind },
    reviewerAgentId: args.reviewerAgentId,
    reviewerTeamRole,
    specialistRoles,
    independentFrom: implementerAgentIds,
    findings: args.findings || [],
    acceptanceCriteria,
  });

  assertValidArtifactReviewReceipt(receipt);

  const receiptRelPath = `evidence/reviews/${args.reviewTaskId}-r1.json`;
  const receiptPath = safeMissionArtifactPath(missionPath, receiptRelPath);

  let evaluation: { ready: boolean; reasons: string[] } = { ready: false, reasons: [] };
  let autoComplete: ReturnType<typeof tryAutoCompleteTaskFromEvidence> | undefined;
  await withLock(`mission-${upperId}`, async () => {
    assertMissionSnapshotExpectation(upperId);
    const reviewsDir = safeMissionArtifactPath(missionPath, 'evidence/reviews');
    if (!safeExistsSync(reviewsDir)) safeMkdir(reviewsDir, { recursive: true });
    writeDispatchArtifact(receiptPath, receipt, {
      missionId: upperId,
      missionPath,
    });

    // Read and stamped under the board's writer lease: writing back an earlier
    // copy would undo a supersede-task or a worker's status write made since.
    writeMissionNextTasks(missionPath, (lockedTasks) => {
      assertReviewNotSuperseded(missionPath, lockedTasks, args.reviewTaskId, reviewTargetId);
      const lockedTask = lockedTasks.find(
        (entry) => String(entry.task_id || '') === args.reviewTaskId
      );
      if (!lockedTask) throw new Error(`Task "${args.reviewTaskId}" not found in NEXT_TASKS.json.`);
      // Stamp the task so both isReviewTaskSatisfied (record-evidence-time) and
      // validateMissionArtifactReviewGate (finish-time) see the same receipt.
      lockedTask.artifact_review_receipt = receiptRelPath;
      lockedTask.artifact_review_profile = {
        artifact_kind: kind,
        artifact_path: artifactReference,
        artifact_sha256: sha256Value,
        required_reviewer_roles: [],
        independence_required: true,
        implementer_agent_ids: implementerAgentIds,
      };
      return lockedTasks;
    });

    appendMissionExecutionLedgerEntry({
      mission_id: upperId,
      mission_path_hint: missionPath,
      event_type: 'artifact_review_recorded',
      task_id: args.reviewTaskId,
      actor_id: args.reviewerAgentId,
      actor_type: 'agent',
      decision: receipt.verdict,
      evidence: [receiptRelPath],
      payload: {
        review_target_task_id: reviewTargetId,
        independence_verified: receipt.reviewer.independence_verified,
      },
    });

    safeExec('git', ['add', '.'], { cwd: missionPath });
    try {
      safeExec(
        'git',
        ['commit', '-m', `review(${upperId}): ${args.reviewTaskId} - ${receipt.verdict}`],
        { cwd: missionPath }
      );
    } catch (_) {
      logger.info('No new changes in mission repo after review record.');
    }

    evaluation = evaluateArtifactReviews({
      artifacts: [{ path: artifactReference, sha256: sha256Value, kind }],
      reviews: [receiptToArtifactReviewDecision(receipt)],
      requiredReviewerRoles: [],
      implementerAgentIds,
      requireIndependence: true,
    });

    const hash = args.getGitHash(missionPath);
    const currentState = loadState(upperId)!;
    currentState.git.latest_commit = hash;
    currentState.history.push({
      ts: nowIso(),
      event: 'ARTIFACT_REVIEW',
      note: `${args.reviewTaskId}: ${receipt.verdict} (${evaluation.ready ? 'ready' : 'blocked'})`,
    });
    await saveState(upperId, currentState, { alreadyLocked: true });

    // Under the same lock as the stamp: closing the task reads and writes the
    // board, and outside the lock it could write back a copy read before a
    // concurrent write. A task held for a customer decision stays open, as in
    // record-evidence.
    if (evaluation.ready) {
      const holdBlocker = humanHoldTaskBlocker(upperId, missionPath, () =>
        readMissionNextTasks(missionPath)
      );
      const ownHold = holdBlocker(args.reviewTaskId);
      if (ownHold) logger.warn(formatHumanHoldWait(upperId, args.reviewTaskId, ownHold));
      autoComplete = tryAutoCompleteTaskFromEvidence(missionPath, args.reviewTaskId, {
        canCascade: reviewTargetCascadeGuard(missionPath),
        isHeld: (taskId) =>
          Boolean(holdBlocker(taskId)) ||
          isTaskAwaitingCustomerDecision({ missionId: upperId, taskId }),
      });
    }
  });

  let taskCompleted = false;
  if (autoComplete) {
    taskCompleted = autoComplete.completed;
    const reviewer = { taskId: args.reviewTaskId, actorId: args.reviewerAgentId, state };
    if (taskCompleted)
      recordDirectCliTaskUsage({ ...args, ...autoComplete, ...reviewer, event: 'review_task' });
    for (const cascadedId of autoComplete.cascaded) {
      logger.info(`✅ Task "${cascadedId}" auto-completed (dependencies satisfied via cascade).`);
    }
  }

  if (evaluation.ready && taskCompleted) {
    logger.success(
      `✅ Review recorded and task "${args.reviewTaskId}" satisfied: ${receipt.verdict}.`
    );
  } else if (evaluation.ready) {
    logger.warn(
      `⚠️ Review recorded (${receipt.verdict}) but task "${args.reviewTaskId}" stays open — it waits for a customer decision or another completion check | confirm the customer decision (customer-decision confirm), then resume the mission | mission=${upperId}`
    );
  } else {
    logger.warn(
      `⚠️ Review recorded but task "${args.reviewTaskId}" is still blocked: ${evaluation.reasons.join('; ')}`
    );
  }

  const tenantArg = state.tenant_slug ? ` --tenant-slug ${state.tenant_slug}` : '';
  return {
    status: evaluation.ready ? 'recorded' : 'blocked',
    taskCompleted,
    reasons: evaluation.reasons,
    receiptPath: receiptRelPath,
    ...(taskCompleted
      ? {}
      : {
          next_step:
            implementerAgentIds.length === 0
              ? `Record the actual author's evidence for review target ${reviewTargetId}: pnpm mission record-evidence ${upperId} ${reviewTargetId} "<author evidence>" --actor-id <actual-author-id>${tenantArg}; then retry review-task with an independent reviewer. Recording evidence on ${args.reviewTaskId} cannot establish target authorship.`
              : implementerAgentIds.includes(args.reviewerAgentId)
                ? `Retry pnpm mission review-task ${upperId} ${args.reviewTaskId} <independent-reviewer-id>${tenantArg} with a reviewer who did not produce ${reviewTargetId}.`
                : buildReviewCloseOutStep(args, task, missionPath, state.tenant_slug),
        }),
  };
}

export interface PurgeMissionCandidate {
  mission: string;
  missionDir: string;
  targetPath: string;
  policyName: string;
}

export interface PurgeMissionsResult {
  status: 'ok' | 'adf_missing';
  adfPath: string;
  dryRun: boolean;
  candidates: PurgeMissionCandidate[];
  /** Missions actually moved to their archive target (empty on dry-run / adf_missing). */
  archived: PurgeMissionCandidate[];
}

function readMissionStatus(missionDir: string): string | null {
  let statePath: string;
  try {
    statePath = safeMissionArtifactPath(missionDir, 'mission-state.json');
  } catch {
    return null;
  }
  if (!safeExistsSync(statePath)) return null;
  return loadMissionStateAtPath(statePath)?.status || null;
}

interface MissionLifecyclePolicy {
  name: string;
  condition: { has_file?: string; max_age_days?: number; status?: string };
  target_dir: string;
  naming_pattern: string;
}

interface MissionLifecyclePolicyFile {
  policies: MissionLifecyclePolicy[];
}

const MISSION_LIFECYCLE_POLICY_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/mission-lifecycle-policy.schema.json'
);
const missionLifecyclePolicyCatalog = defineCatalog<MissionLifecyclePolicyFile>({
  id: 'mission-lifecycle-policy',
  path: () => pathResolver.knowledge('product/governance/mission-lifecycle.json'),
  schema: MISSION_LIFECYCLE_POLICY_SCHEMA_PATH,
});

/**
 * Loads the mission lifecycle ADF policies. AL-01: the ADF lives under
 * knowledge/product/governance/ — the former `knowledge('governance/...')`
 * path pointed at a file that never existed, so automatic archival was
 * silently dead. A missing ADF escalates (no-silent-noop) and returns
 * `policies: null`.
 */
function loadMissionLifecyclePolicies(): {
  adfPath: string;
  policies: MissionLifecyclePolicy[] | null;
} {
  const adfPath = pathResolver.knowledge('product/governance/mission-lifecycle.json');
  if (!safeExistsSync(adfPath)) {
    logger.error(`Mission lifecycle ADF not found: ${adfPath}`);
    sendOpsAlert({
      severity: 'critical',
      title: 'Mission lifecycle ADF missing — automatic mission archival is disabled',
      context: { adf_path: adfPath },
      recommendation:
        'Restore knowledge/product/governance/mission-lifecycle.json so mission purge/archive policies can run again.',
      dedupe_key: 'mission-purge:adf-missing',
    });
    return { adfPath, policies: null };
  }
  const adf = missionLifecyclePolicyCatalog.load();
  return { adfPath, policies: adf.policies };
}

/** Resolves a policy's absolute archive target path for a mission id. */
function resolvePolicyTargetPath(policy: MissionLifecyclePolicy, mission: string): string {
  const now = new Date();
  const targetDir = policy.target_dir.replace(
    '{YYYY-MM}',
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  );
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(
      path.join(targetDir, policy.naming_pattern.replace('{mission_id}', mission))
    ),
    { allowMissingLeaf: true }
  );
}

/**
 * AL-01/AL-03 acceptance: archival leaves an audit record of what moved
 * where. Best-effort — an unwritable audit log never blocks the archival
 * that already happened.
 */
function appendMissionPurgeAudit(record: Record<string, unknown>): void {
  try {
    const auditPath = pathResolver.sharedLogsAudit('mission-purge.jsonl');
    safeMkdir(path.dirname(auditPath), { recursive: true });
    appendJsonLine(auditPath, { ts: nowIso(), ...record });
  } catch (err) {
    logger.warn(
      `Failed to record mission purge audit entry for ${String(record.mission)}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Never writes to stdout (the weekly-audit op emits JSON there): `onCandidates`
 * lets the CLI render its table before any mission is moved.
 */
export async function purgeMissions(
  rootDir: string,
  dryRun = false,
  options: { onCandidates?: (candidates: PurgeMissionCandidate[]) => void } = {}
): Promise<PurgeMissionsResult> {
  const { adfPath, policies } = loadMissionLifecyclePolicies();
  if (!policies) {
    return { status: 'adf_missing', adfPath, dryRun, candidates: [], archived: [] };
  }
  const candidates: PurgeMissionCandidate[] = [];

  for (const { missionId: mission, missionPath: missionDir } of listMissionsInSearchDirs()) {
    let safeMissionDir: string;
    try {
      safeMissionDir = safeMissionRoot(missionDir);
    } catch (error) {
      logger.warn(
        `Skipping unsafe mission path ${mission}: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    for (const policy of policies) {
      const { condition } = policy;

      // AND semantics across every declared condition field. The real ADF
      // declares `status` (e.g. purge-orphaned = failed AND >30d); ignoring
      // it would archive active missions by age alone. An empty/unknown
      // condition never matches (fail-safe).
      const checks: boolean[] = [];
      if (condition.has_file) {
        try {
          checks.push(safeExistsSync(safeMissionArtifactPath(safeMissionDir, condition.has_file)));
        } catch {
          checks.push(false);
        }
      }
      if (condition.max_age_days) {
        const stat = safeStat(safeMissionDir);
        const ageDays = (Date.now() - stat.mtimeMs) / (1000 * 60 * 60 * 24);
        checks.push(ageDays > condition.max_age_days);
      }
      if (condition.status) {
        checks.push(readMissionStatus(safeMissionDir) === condition.status);
      }
      const match = checks.length > 0 && checks.every(Boolean);
      if (!match) continue;

      let targetPath: string;
      try {
        targetPath = resolvePolicyTargetPath(policy, mission);
      } catch (error) {
        logger.warn(
          `Skipping unsafe archive target for ${mission}: ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      candidates.push({ mission, missionDir: safeMissionDir, targetPath, policyName: policy.name });
      break;
    }
  }

  if (candidates.length === 0) {
    logger.info('No missions match purge policies. Nothing to do.');
    return { status: 'ok', adfPath, dryRun, candidates: [], archived: [] };
  }

  options.onCandidates?.(candidates);

  if (dryRun) {
    logger.info('Dry run complete. No missions were moved. Run "purge --execute" to apply.');
    return { status: 'ok', adfPath, dryRun, candidates, archived: [] };
  }

  // Revalidate every source and destination before the first move so one
  // late symlink/configuration violation cannot leave a partially archived
  // sweep.
  for (const candidate of candidates) {
    safeMissionRoot(candidate.missionDir);
    const safeTarget = assertSafeRepositoryPath(candidate.targetPath, { allowMissingLeaf: true });
    assertSafeRepositoryPath(path.dirname(safeTarget), { allowMissingLeaf: true });
  }

  const archived: PurgeMissionCandidate[] = [];
  for (const candidate of candidates) {
    const safeSource = safeMissionRoot(candidate.missionDir);
    const safeTarget = assertSafeRepositoryPath(candidate.targetPath, { allowMissingLeaf: true });
    logger.info(
      `Archiving mission ${candidate.mission} to ${safeTarget} (Policy: ${candidate.policyName})`
    );
    const targetDir = assertSafeRepositoryPath(path.dirname(safeTarget), {
      allowMissingLeaf: true,
    });
    if (!safeExistsSync(targetDir)) {
      safeMkdir(targetDir, { recursive: true });
    }
    safeExec('cp', ['-r', safeSource, safeTarget]);
    safeRmSync(safeSource, { recursive: true, force: true });
    archived.push(candidate);
    appendMissionPurgeAudit({
      event: 'MISSION_PURGE_ARCHIVED',
      mission: candidate.mission,
      from: safeSource,
      to: safeTarget,
      policy: candidate.policyName,
    });
    // AL-04: the mission tree moved to the archive — reclaim the runtime
    // residue that now points at nothing (best-effort by contract).
    gcMissionRuntimeResidue({ missionId: candidate.mission });
    // NI-05: and retire the identities affiliated with it (idempotent — the
    // finish ceremony already tried; a mission archived without a finish
    // closure is exactly the case this catches).
    retireIdentitiesForScopeBestEffort({
      scope: 'mission',
      scopeId: candidate.mission,
      reason: `mission ${candidate.mission} archived by policy ${candidate.policyName}`,
    });
  }

  logger.success(`✅ ${archived.length} mission(s) purged.`);
  return { status: 'ok', adfPath, dryRun, candidates, archived };
}

export interface ArchiveMissionByIdResult {
  status: 'archived' | 'already_archived' | 'not_found' | 'not_archivable' | 'adf_missing';
  mission: string;
  from?: string;
  to?: string;
  policy?: string;
  reason?: string;
}

/**
 * AL-03: explicit operator-targeted archive of a single mission. Unlike the
 * policy sweep in `purgeMissions`, the mission is archived regardless of age
 * — but ONLY when its status is `completed` or `failed` (an explicit archive
 * still refuses to move live missions). The archive target comes from the
 * same lifecycle ADF policy that declares the mission's status, and the same
 * `mission-purge.jsonl` audit record is written (with `explicit: true`).
 *
 * Idempotent and structured: an already-archived or missing mission returns
 * a no-op result instead of throwing.
 */
export async function archiveMissionById(missionId: string): Promise<ArchiveMissionByIdResult> {
  const mission = String(missionId || '').toUpperCase();
  const { adfPath, policies } = loadMissionLifecyclePolicies();
  if (!policies) {
    return {
      status: 'adf_missing',
      mission,
      reason: `mission lifecycle ADF not found: ${adfPath}`,
    };
  }

  const missionDirCandidate = findMissionPath(mission);
  if (!missionDirCandidate) {
    for (const policy of policies) {
      let target: string;
      try {
        target = resolvePolicyTargetPath(policy, mission);
      } catch {
        continue;
      }
      if (safeExistsSync(target)) {
        return { status: 'already_archived', mission, to: target, policy: policy.name };
      }
    }
    return {
      status: 'not_found',
      mission,
      reason: 'mission directory not found in active mission roots or lifecycle archive targets',
    };
  }

  let missionDir: string;
  try {
    missionDir = safeMissionRoot(missionDirCandidate);
  } catch (error) {
    return {
      status: 'not_archivable',
      mission,
      reason: `mission path is unsafe: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const status = readMissionStatus(missionDir);
  if (status !== 'completed' && status !== 'failed') {
    return {
      status: 'not_archivable',
      mission,
      from: missionDir,
      reason: `mission status '${status ?? 'unknown'}' is not completed/failed — explicit archive refuses to move live missions`,
    };
  }

  // Match on the policy's declared status only: explicit targeting is the
  // operator's decision, so max_age_days is deliberately not applied here.
  const policy = policies.find((entry) => entry.condition?.status === status);
  if (!policy) {
    return {
      status: 'not_archivable',
      mission,
      from: missionDir,
      reason: `no lifecycle policy declares an archive target for status '${status}'`,
    };
  }

  let targetPath: string;
  try {
    targetPath = resolvePolicyTargetPath(policy, mission);
  } catch (error) {
    return {
      status: 'not_archivable',
      mission,
      from: missionDir,
      reason: `archive target is unsafe: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const targetDir = assertSafeRepositoryPath(path.dirname(targetPath), { allowMissingLeaf: true });
  if (!safeExistsSync(targetDir)) {
    safeMkdir(targetDir, { recursive: true });
  }
  if (safeExistsSync(targetPath)) safeRmSync(targetPath, { recursive: true, force: true });
  safeExec('cp', ['-r', missionDir, targetPath]);
  safeRmSync(missionDir, { recursive: true, force: true });
  appendMissionPurgeAudit({
    event: 'MISSION_PURGE_ARCHIVED',
    mission,
    from: missionDir,
    to: targetPath,
    policy: policy.name,
    explicit: true,
  });
  // AL-04: scope-linked GC — the mission's runtime residue follows its tree
  // into the archive. Best-effort: never fails an archive that succeeded.
  gcMissionRuntimeResidue({ missionId: mission });
  // NI-05: auto-offboard the mission's identities (idempotent with finish).
  retireIdentitiesForScopeBestEffort({
    scope: 'mission',
    scopeId: mission,
    reason: `mission ${mission} archived (explicit)`,
  });
  logger.success(`📦 Mission ${mission} archived to ${targetPath} (policy: ${policy.name}).`);
  return { status: 'archived', mission, from: missionDir, to: targetPath, policy: policy.name };
}
