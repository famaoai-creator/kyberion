/**
 * libs/core/mission/mission-workitem-dispatch.ts
 * Mission work item execution dispatch for registered tickets.
 */

import { ledger } from '../governance/ledger.js';
import { logger } from '../core.js';
import { ensureMissionTeamRuntimeViaSupervisor } from '../agent/agent-runtime-supervisor.js';
import * as pathResolver from '../path-resolver.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import {
  getAgentPromptApprovalPort,
  getPipelineApprovalStatus,
  isAgentRuntimeApprovalPendingError,
} from '../agent/agent-prompt-approval-port.js';
import { loadMissionTeamPlan, resolveMissionTeamReceiver } from './mission-team-plan-composer.js';
import {
  getWorkItem,
  updateWorkItem,
  type WorkItemStatus,
} from '../workforce/work-coordination.js';
import { formatCognitiveRouteDecision } from '../provider/cognitive-routing.js';
import { findMissionPath } from '../path-resolver.js';
import { deriveAgentNhiId } from '../agent/agent-identity.js';
import { issueTaskGrantBestEffort } from '../task/task-scoped-grants.js';
import type { MissionState } from './mission-types.js';
import { appendDispatchEvent, writeDispatchArtifact } from './mission-dispatch-lifecycle.js';
import { evaluatePhaseEntryGate } from './mission-process-planning.js';
import { pendingHumanHoldBeforePhase } from './mission-gate-hold-proof.js';
import { unchangedAiDlcContractFailure } from './mission-aidlc-gate-projection.js';
import { recordTask } from './mission-maintenance.js';
import { recordModelRoleOutcomes } from '../reasoning/model-performance-index.js';

export type MissionWorkItemDispatchMode = 'auto' | 'agent' | 'subagent';
export type MissionWorkItemDispatchFinalStatus = 'review' | 'done' | 'blocked';

/**
 * Confidential missions default to external_egress=deny. A model-backed
 * WorkItem may opt into one provider only when both provider-tier policy and
 * tenant-specific domain policy approve it; all other providers remain denied.
 */

import {
  dispatchEventPath,
  manifestPath,
  resolveWorkItemExecutionSurface,
  resolveWorkItemArtifactReviewContext,
  isResolvedArtifactReviewContext,
  buildArtifactReviewPromptLines,
  persistWorkItemArtifactReviewReceipt,
  readManifest,
  getTeamRole,
  getTaskDescription,
  getTaskModelHintAssisted,
  isIndependentReviewRequired,
  runIndependentReviewerReview,
  workItemReviewPasses,
  getWorkItemTaskId,
  updateNextTasksReflection,
  reflectTicketOutcome,
  validateWorkItemGranularity,
  selectWorkItems,
  resolveAssigneePeerId,
  buildDispatchResponseArtifact,
  evaluateWorkItemDrift,
  buildWorkItemDispatchContext,
  summarizeDispatchObservability,
  buildTaskResultClarificationPacket,
  buildClarificationArtifactPath,
  obtainTaskResultResponse,
} from './mission-workitem-dispatch-internals.js';
import {
  classifyDispatchFailure,
  classifyDispatchAttemptOutcome,
  nextTaskModelTier,
  recordRoutingOutcome,
  routingOutcomeLedgerPath,
} from '../task/task-routing-judgment.js';
import type {
  MissionWorkItemDispatchOptions,
  MissionWorkItemDispatchRecord,
  MissionWorkItemDispatchManifest,
  WorkItemDispatchAdapters,
} from './mission-workitem-dispatch-internals.js';
export type {
  WorkItemExecutionOutcome,
  MissionWorkItemDispatchOptions,
  MissionWorkItemDispatchRecord,
  MissionWorkItemDispatchManifest,
  WorkItemDispatchAdapters,
  WorkItemDispatchReviewerVerdict,
  WorkItemReviewPlannedTask,
  WorkItemArtifactReviewContext,
  ResolvedWorkItemArtifactReviewContext,
} from './mission-workitem-dispatch-internals.js';

export async function dispatchMissionWorkItems(
  state: MissionState,
  options: MissionWorkItemDispatchOptions = {},
  adapters: WorkItemDispatchAdapters = {}
): Promise<MissionWorkItemDispatchManifest> {
  const maxRounds = Math.max(
    1,
    Number(options.rounds ?? getRegisteredEnvText('KYBERION_DISPATCH_MAX_ROUNDS') ?? 1)
  );
  let manifest = await dispatchMissionWorkItemsRound(state, options, adapters, 1);
  let previousRemaining = Number.POSITIVE_INFINITY;
  for (let round = 2; round <= maxRounds; round += 1) {
    const retryStatuses: WorkItemStatus[] = Array.from(
      new Set<WorkItemStatus>([...(options.statuses || ['ready', 'backlog']), 'blocked'])
    );
    const remaining = selectWorkItems(state, { ...options, statuses: retryStatuses });
    if (remaining.length === 0) break;
    if (remaining.length >= previousRemaining) {
      logger.warn(
        `[workitem-dispatch] round ${round}: no progress (${remaining.length} item(s) still actionable) — stopping auto-rounds.`
      );
      break;
    }
    previousRemaining = remaining.length;
    logger.info(
      `[workitem-dispatch] auto-round ${round}/${maxRounds}: retrying ${remaining.length} actionable item(s).`
    );
    manifest = await dispatchMissionWorkItemsRound(
      state,
      { ...options, statuses: retryStatuses },
      adapters,
      round
    );
  }
  return manifest;
}

async function dispatchMissionWorkItemsRound(
  state: MissionState,
  options: MissionWorkItemDispatchOptions = {},
  adapters: WorkItemDispatchAdapters = {},
  round = 1
): Promise<MissionWorkItemDispatchManifest> {
  const missionId = state.mission_id.toUpperCase();
  const missionPath = findMissionPath(missionId) || pathResolver.missionDir(missionId, state.tier);
  if (!missionPath) {
    throw new Error(`Mission path not found for ${missionId}`);
  }

  if (state.tier === 'confidential' || state.requires_factory_project_delivery) {
    const { assertFactoryMissionHasDispatchReservation } = await import(
      './mission-project-delivery-dispatch.js'
    );
    assertFactoryMissionHasDispatchReservation(state, missionPath);
  }

  // A human decision resumes only the matching blocked task. The runtime
  // consumes the approval when the exact tool request is actually relayed.
  const approvalPort = getAgentPromptApprovalPort();
  {
    for (const waiting of selectWorkItems(state, { ...options, statuses: ['blocked'] })) {
      if (
        waiting.metadata?.awaiting_approval !== true ||
        typeof waiting.metadata.approval_request_id !== 'string'
      )
        continue;
      const channel = waiting.metadata.approval_storage_channel;
      const pipelineApproval =
        waiting.metadata.approval_kind === 'pipeline' && typeof channel === 'string'
          ? getPipelineApprovalStatus(channel, waiting.metadata.approval_request_id)
          : undefined;
      const decision =
        waiting.metadata.approval_kind === 'pipeline'
          ? (pipelineApproval ?? 'closed')
          : (approvalPort?.status(waiting.metadata.approval_request_id) ?? 'closed');
      if (decision === 'pending') continue;
      updateWorkItem({
        itemId: waiting.item_id,
        expectedVersion: waiting.version,
        status: decision === 'approved' ? 'ready' : 'blocked',
        metadata: { ...waiting.metadata, awaiting_approval: false, approval_decision: decision },
      });
    }
  }
  const workItems = selectWorkItems(state, options);
  const existingManifest = readManifest(missionPath);
  const records: MissionWorkItemDispatchRecord[] = [];
  const finalStatus = options.finalStatus || 'review';
  const mode = options.mode || 'auto';
  const limit =
    typeof options.limit === 'number' && options.limit > 0 ? options.limit : workItems.length;
  const selectedWorkItems = workItems.slice(0, limit);
  const demandedRoles = Array.from(
    new Set(
      selectedWorkItems
        .map((item) => getTeamRole(item))
        .filter((role): role is string => Boolean(role))
    )
  );
  const plan = loadMissionTeamPlan(missionId);
  const standbyRoles = demandedRoles.filter((role) =>
    plan?.assignments.some(
      (assignment) => assignment.team_role === role && assignment.status === 'standby'
    )
  );
  if (standbyRoles.length > 0 && plan) {
    await ensureMissionTeamRuntimeViaSupervisor({
      missionId,
      teamRoles: standbyRoles,
      scope: {
        scope_kind: 'mission',
        tier: state.tier,
        mission_id: missionId,
        ...(state.tenant_slug ? { tenant_slug: state.tenant_slug } : {}),
        ...(state.organization_id ? { organization_id: state.organization_id } : {}),
        ...((state.organization_id ||
          (state.tier === 'public' && !state.tenant_slug && !state.tenant_id)) &&
        state.relationships?.project?.project_id
          ? { project_id: state.relationships.project.project_id }
          : {}),
      },
      requestedBy: 'mission_workitem_dispatch',
      reason: 'Role demanded by work-item dispatch.',
    });
  }

  // Keep the round boundary explicit in the mission event stream. The
  // retrospective collector uses this event rather than inferring rounds
  // from item outcomes, which would miss empty/deferred rounds and could
  // double-count retries.
  appendDispatchEvent(dispatchEventPath(missionPath), {
    event: 'dispatch_started',
    event_type: 'workitem_dispatch_started',
    mission_id: missionId,
    round,
    mode,
    execution_surface: options.executionSurface,
    review_execution_surface: options.reviewExecutionSurface,
    selected_count: Math.min(workItems.length, limit),
    statuses: options.statuses || ['ready', 'backlog'],
  });

  for (const item of selectedWorkItems) {
    options.signal?.throwIfAborted();
    const teamRole = getTeamRole(item);
    const independentReviewRequired = isIndependentReviewRequired(item);
    const executionSurfaceDecision = resolveWorkItemExecutionSurface(
      item,
      'implementation',
      options.executionSurface
    );
    const reviewExecutionSurfaceDecision = independentReviewRequired
      ? resolveWorkItemExecutionSurface(item, 'review', options.reviewExecutionSurface)
      : undefined;
    const artifactReviewContext = resolveWorkItemArtifactReviewContext({
      missionPath,
      missionId,
      missionState: state,
      item,
      teamRole,
    });
    const assigneePeerId = isResolvedArtifactReviewContext(artifactReviewContext)
      ? artifactReviewContext.reviewerAgentId
      : resolveAssigneePeerId({ missionId, item, teamRole });
    const routing = await getTaskModelHintAssisted(item, 'implement', {
      tier: state.tier,
      missionId,
      tenantSlug: state.tenant_slug || state.tenant_id,
    });
    const taskModelHint = routing.hint;
    /**
     * The label, derived from however this item ended up.
     *
     * A failure is the most valuable label there is — "this tier was chosen
     * and could not finish the task" is exactly what a router needs to learn
     * — so this must run on every exit from the loop, not only the reviewed
     * ones. Recorded whether or not a judgment narrowed the tier, because a
     * baseline run that succeeded is evidence about that tier too.
     */
    const recordRouting = (input: { attempted: boolean | 'unknown'; succeeded: boolean }): void => {
      // A refusal before the model runs is not the model failing.
      const blockedBy = classifyDispatchFailure(record.notes || []);
      recordRoutingOutcome(
        {
          task: [item.title, item.description].filter(Boolean).join('\n'),
          phase_kind: 'implement',
          baseline_tier: routing.baseline.tier,
          chosen_tier: taskModelHint.tier,
          ...(record.model_evaluation_excluded
            ? { model_evaluation_excluded: record.model_evaluation_excluded }
            : {}),
          ...(record.model_id_source === 'provider_reported'
            ? { actual_model_id: record.model_id }
            : {}),
          chosen_by: routing.downgraded ? 'judgment' : 'baseline',
          succeeded: input.succeeded,
          outcome:
            input.attempted === 'unknown'
              ? 'unknown'
              : input.attempted
                ? 'attempted'
                : 'not_attempted',
          ...(input.attempted === 'unknown'
            ? { unknown_reason: blockedBy || 'transport_outcome_unknown' }
            : {}),
          ...(!input.attempted ? { not_attempted_reason: blockedBy || 'dispatch_preflight' } : {}),
        },
        { ledgerPath: routingOutcomeLedgerPath(missionPath) }
      );
    };
    const teamAssignment = teamRole
      ? resolveMissionTeamReceiver({ missionId, teamRole })
      : undefined;
    const validation = validateWorkItemGranularity(item, assigneePeerId);
    const record: MissionWorkItemDispatchRecord = {
      item_id: item.item_id,
      title: getTaskDescription(item),
      team_role: teamRole,
      assignee_peer_id: assigneePeerId,
      execution_mode: mode,
      execution_surface: executionSurfaceDecision.surface,
      ...(reviewExecutionSurfaceDecision
        ? {
            review_execution_surface: reviewExecutionSurfaceDecision.surface,
          }
        : {}),
      status: validation.ok ? 'created' : 'failed',
      work_item_status_before: item.status,
      task_model_hint: taskModelHint,
      notes: [...validation.notes],
    };

    if (artifactReviewContext?.blockingReason) {
      record.status = 'failed';
      record.work_item_status_after = 'blocked';
      record.notes.push(artifactReviewContext.blockingReason);
      updateWorkItem({
        itemId: item.item_id,
        status: 'blocked',
        assigneePeerId: assigneePeerId || item.assignee_peer_id,
        metadata: {
          ...(item.metadata || {}),
          artifact_review_blocked_reason: artifactReviewContext.blockingReason,
        },
      });
      updateNextTasksReflection(
        missionPath,
        missionId,
        artifactReviewContext.reviewTaskId,
        {
          result_status: 'blocked',
          blocked: true,
          review_required: true,
          artifact_review_blocked_reason: artifactReviewContext.blockingReason,
        },
        'blocked'
      );
      recordRouting({ attempted: false, succeeded: false });
      records.push(record);
      appendDispatchEvent(dispatchEventPath(missionPath), {
        event_type: 'workitem_dispatch_blocked',
        mission_id: missionId,
        item_id: item.item_id,
        team_role: teamRole,
        reason: artifactReviewContext.blockingReason,
        policy_used: 'artifact_review_independence_v1',
      });
      continue;
    }

    if (!validation.ok) {
      recordRouting({ attempted: false, succeeded: false });
      records.push(record);
      appendDispatchEvent(dispatchEventPath(missionPath), {
        event_type: 'workitem_dispatch_failed',
        mission_id: missionId,
        item_id: item.item_id,
        team_role: teamRole,
        assignee_peer_id: assigneePeerId,
        notes: validation.notes,
      });
      continue;
    }

    // MO-01/MO-02: a process-template phase with an unmet entry gate defers
    // its tasks — same UX as unmet dependencies, re-dispatched once the gate
    // passes.
    const itemPhase = (item.metadata as Record<string, unknown> | undefined)?.phase;
    // A phase (or a phaseless item) behind an unapproved human hold is not dispatched (MO-02).
    const hold = pendingHumanHoldBeforePhase(
      missionId,
      typeof itemPhase === 'string' ? itemPhase : '',
      missionPath
    );
    if (hold) {
      record.status = 'deferred';
      record.notes.push(
        `human hold ${hold.gateId} (phase ${hold.phase}) not approved: ${hold.reason}`
      );
      recordRouting({ attempted: false, succeeded: false });
      records.push(record);
      appendDispatchEvent(dispatchEventPath(missionPath), {
        event_type: 'workitem_dispatch_deferred',
        mission_id: missionId,
        item_id: item.item_id,
        team_role: teamRole,
        phase: typeof itemPhase === 'string' ? itemPhase : undefined,
        gate_id: hold.gateId,
        notes: record.notes,
      });
      continue;
    }
    if (typeof itemPhase === 'string' && itemPhase) {
      const failedContract = unchangedAiDlcContractFailure(missionId, itemPhase);
      if (failedContract) {
        record.status = 'deferred';
        record.notes.push(
          `${failedContract.reason} gate=${failedContract.gateId} evidence=${failedContract.receiptRef}`
        );
        recordRouting({ attempted: false, succeeded: false });
        records.push(record);
        appendDispatchEvent(dispatchEventPath(missionPath), {
          event_type: 'workitem_dispatch_deferred',
          mission_id: missionId,
          item_id: item.item_id,
          team_role: teamRole,
          phase: itemPhase,
          gate_id: failedContract.gateId,
          notes: record.notes,
        });
        continue;
      }
      const entryGate = await evaluatePhaseEntryGate({ missionId, phase: itemPhase });
      if (entryGate && entryGate.verdict === 'fail') {
        record.status = 'deferred';
        record.notes.push(
          `entry gate ${entryGate.gateId} not passed: ${entryGate.reasons.join('; ') || 'checks failed'}`
        );
        recordRouting({ attempted: false, succeeded: false });
        records.push(record);
        appendDispatchEvent(dispatchEventPath(missionPath), {
          event_type: 'workitem_dispatch_deferred',
          mission_id: missionId,
          item_id: item.item_id,
          team_role: teamRole,
          phase: itemPhase,
          gate_id: entryGate.gateId,
          notes: entryGate.reasons,
        });
        continue;
      }
    }

    const dispatchContext = await buildWorkItemDispatchContext({
      missionPath,
      missionId,
      missionState: state,
      item,
      teamRole,
      assigneePeerId,
      taskModelHint,
    });
    const dispatchPrompt = isResolvedArtifactReviewContext(artifactReviewContext)
      ? [dispatchContext.prompt, ...buildArtifactReviewPromptLines(artifactReviewContext)].join(
          '\n'
        )
      : dispatchContext.prompt;

    // NI-04: short-lived, audience-bound task grant for the dispatched
    // worker (RFC 8707 analogue — see task-scoped-grants.ts). Grantee = the
    // assignee's agent-registry runtime identity mapped to its NI-01 nhi_id
    // (the same slug the NI-03 delegation chain's worker link carries);
    // audience = this mission/task. Work item contracts declare no
    // capability needs today, so the scope is empty: the grant proves task
    // membership without conferring extra authorities. Best-effort — a grant
    // failure never blocks the dispatch itself. Revoked at
    // reflectTicketOutcome (done/blocked); lazy expiry covers the rest.
    options.signal?.throwIfAborted();
    const grantTaskId = getWorkItemTaskId(item);
    const grantTenant = item.context?.tenant_slug || state.tenant_slug || state.tenant_id;
    const granteeNhiId = assigneePeerId
      ? deriveAgentNhiId(assigneePeerId, item.context?.organization_id, grantTenant)
      : null;
    if (grantTaskId && granteeNhiId && grantTenant) {
      const taskGrant = issueTaskGrantBestEffort({
        granteeNhiId,
        audience: { missionId, taskId: grantTaskId },
        scope: {
          tenant_slug: grantTenant,
        },
        issuedBy: 'workitem-dispatch',
      });
      if (taskGrant) {
        record.notes.push(`task grant issued: ${taskGrant.grant_id}`);
      }
    } else if (grantTaskId && granteeNhiId && state.tier === 'public') {
      logger.debug(
        '[task-scoped-grants] Public shared task has no tenant grant; governed task lease and capability binding remain required'
      );
    }

    let response: Awaited<ReturnType<typeof obtainTaskResultResponse>>;
    try {
      response = await obtainTaskResultResponse({
        missionId,
        item,
        teamRole,
        assigneePeerId,
        provider: teamAssignment?.provider || undefined,
        providerModelId: teamAssignment?.modelId || undefined,
        prompt: dispatchPrompt,
        taskModelHint,
        mode,
        executionSurface: options.executionSurface,
        signal: options.signal,
        securityScope: dispatchContext.securityScope,
        adapters,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (isAgentRuntimeApprovalPendingError(error)) {
        record.status = 'deferred';
        record.work_item_status_after = 'blocked';
        record.notes.push(
          reason,
          `next action: decide approval ${error.approvalRequestId}; dispatch resumes the task after approval`
        );
        const current = getWorkItem(item.item_id);
        updateWorkItem({
          itemId: item.item_id,
          ...(current ? { expectedVersion: current.version } : {}),
          status: 'blocked',
          metadata: {
            ...(current?.metadata || item.metadata || {}),
            awaiting_approval: true,
            approval_request_id: error.approvalRequestId,
            approval_storage_channel: error.approvalStorageChannel,
            approval_kind: error.approvalKind,
            response_wait_status: 'awaiting_approval',
            response_wait_next_action: `decide approval ${error.approvalRequestId}; dispatch resumes after approval`,
          },
        });
        recordRouting({ attempted: false, succeeded: false });
        records.push(record);
        continue;
      }
      record.status = 'failed';
      record.work_item_status_after = 'blocked';
      record.notes.push(`response wait failed: ${reason}`);
      record.notes.push(
        reason.includes('[WORKITEM_RESPONSE_TIMEOUT]')
          ? 'next action: inspect the provider/session and re-dispatch after recovery'
          : 'next action: inspect the provider error before re-dispatching'
      );
      const blockedBy = classifyDispatchFailure(record.notes);
      const escalatedTo = blockedBy ? undefined : nextTaskModelTier(taskModelHint.tier);
      const catchMetadata = {
        ...((getWorkItem(item.item_id)?.metadata || item.metadata || {}) as Record<
          string,
          unknown
        >),
      };
      if (!blockedBy) {
        delete catchMetadata.routing_minimum_tier;
        if (escalatedTo) catchMetadata.routing_minimum_tier = escalatedTo;
      }
      updateWorkItem({
        itemId: item.item_id,
        status: 'blocked',
        assigneePeerId: assigneePeerId || item.assignee_peer_id,
        metadata: {
          ...catchMetadata,
          last_dispatch_at: nowIso(),
          last_dispatch_mission_id: missionId,
          last_dispatch_error: reason,
          response_wait_status: reason.includes('[WORKITEM_RESPONSE_TIMEOUT]')
            ? 'timed_out'
            : 'failed',
          response_wait_next_action: 'inspect provider/session and re-dispatch after recovery',
        },
      });
      appendDispatchEvent(dispatchEventPath(missionPath), {
        event_type: 'workitem_dispatch_failed',
        mission_id: missionId,
        item_id: item.item_id,
        team_role: teamRole,
        assignee_peer_id: assigneePeerId,
        reason,
        response_wait_status: reason.includes('[WORKITEM_RESPONSE_TIMEOUT]')
          ? 'timed_out'
          : 'failed',
        next_action: 'inspect provider/session and re-dispatch after recovery',
      });
      recordRouting({
        attempted:
          classifyDispatchAttemptOutcome(record.notes) === 'unknown' ? 'unknown' : !blockedBy,
        succeeded: false,
      });
      records.push(record);
      continue;
    }
    const cognitiveRouteSummary = formatCognitiveRouteDecision(dispatchContext.cognitiveRoute);
    let reviewerResult: Awaited<ReturnType<typeof runIndependentReviewerReview>> | null = null;
    let reviewGatePassed = !independentReviewRequired;
    if (independentReviewRequired) {
      reviewerResult = await runIndependentReviewerReview({
        missionPath,
        missionId,
        missionState: state,
        item,
        teamRole,
        assigneePeerId,
        executionEvidence: response.taskResult ?? undefined,
        implementationActor: response.executorAgentId,
        implementationRuntime: response.runtimeId,
        implementationScope: dispatchContext.securityScope,
        taskModelHint,
        reviewExecutionSurface: options.reviewExecutionSurface,
        signal: options.signal,
        adapters,
      });
      reviewGatePassed = workItemReviewPasses(
        reviewerResult.verdict.approved,
        reviewerResult.independence,
        independentReviewRequired
      );
      record.reviewer_path = reviewerResult.reviewerPath;
      record.reviewer_excerpt = reviewerResult.reviewerExcerpt;
      record.reviewer_status = reviewGatePassed
        ? 'approved'
        : reviewerResult.verdict.refuted
          ? 'refuted'
          : 'blocked';
      record.reviewer_notes = [
        ...(reviewerResult.verdict.rationale ? [reviewerResult.verdict.rationale] : []),
        ...reviewerResult.verdict.findings,
      ].filter(Boolean);
      if (!reviewGatePassed) {
        record.notes.push(
          `review gate requires separate reviewer approval (${reviewerResult.independence})`
        );
      }
      record.notes.push(`review context pack: ${reviewerResult.reviewerContextPackId}`);
      record.review_independence = reviewerResult.independence;
      record.review_execution_surface = reviewerResult.reviewerExecutionSurface;
      record.review_execution_surface_used = reviewerResult.reviewerExecutionSurfaceUsed;
      record.reviewer_agent_id = reviewerResult.reviewerAgentId;
      record.review_attempt_id = reviewerResult.reviewerAttemptId;
      record.review_runtime_id = reviewerResult.reviewerRuntimeId;
      record.review_output_ref = reviewerResult.reviewerOutputRef;
      record.review_provider = reviewerResult.reviewerProvider;
    }
    const taskResultNeeds = response.taskResult?.needs || [];
    const taskResultObservability = summarizeDispatchObservability({
      pruning: dispatchContext.contextPackPruningSummary,
      scopeAudit: dispatchContext.contextPackScopeAudit,
      taskResult: response.taskResult,
      parseErrors: response.parseErrors,
    });
    const clarificationPacket =
      taskResultNeeds.length > 0 && response.taskResult
        ? buildTaskResultClarificationPacket({
            missionId,
            item,
            taskResult: response.taskResult,
          })
        : undefined;
    const clarificationPacketPath = clarificationPacket
      ? buildClarificationArtifactPath(missionPath, item.item_id)
      : undefined;
    const driftWatchdog = evaluateWorkItemDrift({
      missionId,
      item,
      prompt: dispatchPrompt,
      responseText: response.responseText,
      cognitiveRouteSummary,
      executionMode: response.executionMode,
      ticketState: finalStatus,
    });
    const artifactReviewReceipt = isResolvedArtifactReviewContext(artifactReviewContext)
      ? persistWorkItemArtifactReviewReceipt({
          missionPath,
          missionId,
          item,
          context: artifactReviewContext,
          taskResult: response.taskResult,
        })
      : null;
    if (artifactReviewReceipt) {
      record.artifact_review_receipt = artifactReviewReceipt.relativePath;
      record.notes.push(`artifact review receipt: ${artifactReviewReceipt.relativePath}`);
    }
    const effectiveFinalStatus = driftWatchdog.shouldStop
      ? 'blocked'
      : !response.taskResult || response.parseErrors.length > 0 || taskResultNeeds.length > 0
        ? 'blocked'
        : response.repairRequiresReview
          ? 'review'
          : artifactReviewReceipt && artifactReviewReceipt.receipt.verdict !== 'approved'
            ? 'review'
            : !reviewGatePassed
              ? 'review'
              : finalStatus;
    const routingSucceeded =
      Boolean(response.taskResult) &&
      response.parseErrors.length === 0 &&
      taskResultNeeds.length === 0 &&
      !response.repairRequiresReview &&
      !driftWatchdog.shouldStop &&
      (!artifactReviewReceipt || artifactReviewReceipt.receipt.verdict === 'approved') &&
      reviewGatePassed;
    // A clarification request is a valid model outcome, not evidence that
    // the chosen tier lacked capability. Keep the item blocked for input, but
    // do not spend more compute on a higher tier for the same missing facts.
    const nextRoutingTier =
      routingSucceeded || taskResultNeeds.length > 0
        ? undefined
        : nextTaskModelTier(taskModelHint.tier);
    record.execution_mode = response.executionMode;
    record.execution_surface_used = response.executionSurfaceUsed;
    record.notes.push(...response.notes);
    if (response.repairs.length > 0) {
      record.task_result_repairs = response.repairs;
      record.notes.push(`task_result repairs: ${response.repairs.join('; ')}`);
    }
    if (response.repairRequiresReview) {
      record.task_result_repair_requires_review = true;
      record.notes.push('task_result semantic repair remained after retry; review required');
    }
    if (response.taskResult) {
      record.task_result = response.taskResult;
    }
    if (response.parseErrors.length > 0) {
      record.task_result_errors = response.parseErrors;
      record.notes.push(`task_result parse errors: ${response.parseErrors.join('; ')}`);
    }
    if (taskResultNeeds.length > 0) {
      record.notes.push(`task_result needs: ${taskResultNeeds.join('; ')}`);
      record.notes.push('needs_input');
    }
    if (clarificationPacket && clarificationPacketPath) {
      writeDispatchArtifact(
        clarificationPacketPath,
        {
          mission_id: missionId,
          item_id: item.item_id,
          task_result: response.taskResult,
          clarification_packet: clarificationPacket,
          clarification_packet_path: clarificationPacketPath,
          needs: taskResultNeeds,
          status: 'needs_input',
          written_at: nowIso(),
        },
        { missionId, missionPath }
      );
      record.clarification_packet = clarificationPacket;
      record.clarification_packet_path = clarificationPacketPath;
      record.notes.push(`clarification packet: ${clarificationPacketPath}`);
    }
    if (driftWatchdog.shouldStop) {
      record.notes.push(driftWatchdog.decision.reason);
      record.notes.push('needs_attention');
    }
    record.cognitive_route = dispatchContext.cognitiveRoute;
    record.cognitive_route_summary = cognitiveRouteSummary;
    record.drift_watchdog = {
      ...driftWatchdog.stateUpdates,
      should_stop: driftWatchdog.shouldStop,
      needs_attention: driftWatchdog.decision.needs_attention,
      budget_exceeded: driftWatchdog.decision.budget_exceeded,
      repeated_signature: driftWatchdog.decision.repeated_signature,
      signature: driftWatchdog.decision.signature,
      reason: driftWatchdog.decision.reason,
    };
    record.drift_watchdog_summary = driftWatchdog.decisionSummary;
    record.attempt_id = response.attemptId;
    record.runtime_id = response.runtimeId;
    record.output_ref = response.outputRef;
    record.executor_agent_id = response.executorAgentId;
    record.provider = response.provider;
    record.model_id = response.modelId;
    if (response.modelId) record.model_id_source = 'provider_reported';
    if (taskResultNeeds.length) record.model_evaluation_excluded = 'clarification';
    else if (record.reviewer_status === 'blocked')
      record.model_evaluation_excluded = 'review_unavailable';
    else if (driftWatchdog.decision.budget_exceeded) record.model_evaluation_excluded = 'budget';
    record.native_subagent = response.nativeSubagent;

    const artifact = buildDispatchResponseArtifact({
      missionPath,
      missionId,
      item,
      teamRole,
      assigneePeerId,
      contextPackId: dispatchContext.contextPackId,
      contextPackPath: dispatchContext.contextPackPath,
      cognitiveRoute: dispatchContext.cognitiveRoute,
      cognitiveRouteSummary,
      taskModelHint,
      driftWatchdogSummary: driftWatchdog.decisionSummary,
      reviewerStatus: record.reviewer_status,
      reviewerPath: record.reviewer_path,
      reviewerExcerpt: record.reviewer_excerpt,
      taskResult: response.taskResult,
      clarificationPacket,
      clarificationPacketPath,
      executionMode: response.executionMode,
      executionSurface: executionSurfaceDecision.surface,
      executionSurfaceUsed: response.executionSurfaceUsed,
      attemptId: response.attemptId,
      runtimeId: response.runtimeId,
      outputRef: response.outputRef,
      executorAgentId: response.executorAgentId,
      provider: response.provider,
      modelId: response.modelId,
      nativeSubagent: response.nativeSubagent,
      reviewExecutionSurface: record.review_execution_surface,
      reviewExecutionSurfaceUsed: record.review_execution_surface_used,
      reviewerAgentId: record.reviewer_agent_id,
      reviewAttemptId: record.review_attempt_id,
      reviewRuntimeId: record.review_runtime_id,
      reviewOutputRef: record.review_output_ref,
      reviewProvider: record.review_provider,
      responseText: response.responseText,
      prompt: dispatchPrompt,
      taskResultRepairs: response.repairs,
      taskResultRepairRequiresReview: response.repairRequiresReview,
    });
    writeDispatchArtifact(artifact.filePath, artifact.payload, { missionId, missionPath });
    record.response_path = artifact.filePath;
    record.response_excerpt = response.responseText.slice(0, 400);
    record.context_pack_id = dispatchContext.contextPackId;
    record.context_pack_path = dispatchContext.contextPackPath;
    record.task_model_hint = taskModelHint;

    const reflection = await reflectTicketOutcome({
      missionPath,
      missionId,
      item,
      teamRole,
      assigneePeerId,
      contextPackId: dispatchContext.contextPackId,
      contextPackPath: dispatchContext.contextPackPath,
      cognitiveRoute: dispatchContext.cognitiveRoute,
      driftWatchdogSummary: driftWatchdog.decisionSummary,
      finalStatus: effectiveFinalStatus,
      responseText: response.responseText,
      responsePath: artifact.filePath,
      responseExcerpt: record.response_excerpt || response.responseText.slice(0, 400),
      notes: record.notes,
      reviewerStatus: record.reviewer_status,
      reviewerPath: record.reviewer_path,
      reviewerExcerpt: record.reviewer_excerpt,
      artifactReviewReceipt: artifactReviewReceipt || undefined,
      taskResult: response.taskResult,
      clarificationPacket,
      clarificationPacketPath,
      executionMode: response.executionMode,
      taskModelHint,
    });
    record.reflection_status = reflection.ticketState;
    if (reflection.reflectionPath) {
      record.reflection_path = reflection.reflectionPath;
    }
    record.reflection_excerpt = record.response_excerpt;
    record.reflected_at = nowIso();
    record.ticket_state_after = reflection.ticketState;
    record.notes.push(...reflection.notes);

    const currentItem = getWorkItem(item.item_id);
    const currentMetadata = (currentItem?.metadata || item.metadata || {}) as Record<
      string,
      unknown
    >;
    const nextMetadata = { ...currentMetadata };
    delete nextMetadata.routing_minimum_tier;
    if (nextRoutingTier) nextMetadata.routing_minimum_tier = nextRoutingTier;
    updateWorkItem({
      itemId: item.item_id,
      status: reflection.ticketState,
      assigneePeerId: assigneePeerId || item.assignee_peer_id,
      metadata: {
        ...nextMetadata,
        last_dispatch_at: nowIso(),
        last_dispatch_mode: response.executionMode,
        execution_surface: executionSurfaceDecision.surface,
        execution_surface_used: response.executionSurfaceUsed,
        ...(response.attemptId ? { last_dispatch_attempt_id: response.attemptId } : {}),
        ...(response.runtimeId ? { last_dispatch_runtime_id: response.runtimeId } : {}),
        ...(response.outputRef ? { last_dispatch_output_ref: response.outputRef } : {}),
        ...(response.executorAgentId
          ? { last_dispatch_executor_agent_id: response.executorAgentId }
          : {}),
        ...(response.provider ? { last_dispatch_provider: response.provider } : {}),
        ...(reviewExecutionSurfaceDecision
          ? {
              review_execution_surface: reviewExecutionSurfaceDecision.surface,
              review_execution_surface_used: record.review_execution_surface_used,
            }
          : {}),
        last_dispatch_mission_id: missionId,
        last_dispatch_response_path: artifact.filePath,
        last_dispatch_response_excerpt: record.response_excerpt,
        resolved_agent_id: assigneePeerId,
        last_context_pack_id: dispatchContext.contextPackId,
        last_context_pack_path: dispatchContext.contextPackPath,
        last_cognitive_route_tier: dispatchContext.cognitiveRoute.tier,
        last_cognitive_route_reason: dispatchContext.cognitiveRoute.reason,
        last_cognitive_route_summary: cognitiveRouteSummary,
        last_task_model_hint: taskModelHint,
        last_task_result_needs: taskResultNeeds,
        last_clarification_packet_path: clarificationPacketPath,
        needs_input: Boolean(clarificationPacket),
        ...(artifactReviewReceipt
          ? { last_artifact_review_receipt: artifactReviewReceipt.relativePath }
          : {}),
        ...(reviewerResult
          ? {
              last_independent_reviewer_status: record.reviewer_status,
              last_review_independence: record.review_independence,
              last_independent_reviewer_path: record.reviewer_path,
              last_independent_reviewer_excerpt: record.reviewer_excerpt,
              last_review_execution_surface: record.review_execution_surface,
              last_review_execution_surface_used: record.review_execution_surface_used,
              ...(record.reviewer_agent_id
                ? { last_reviewer_agent_id: record.reviewer_agent_id }
                : {}),
              ...(record.review_attempt_id
                ? { last_review_attempt_id: record.review_attempt_id }
                : {}),
              ...(record.review_runtime_id
                ? { last_review_runtime_id: record.review_runtime_id }
                : {}),
              ...(record.review_output_ref
                ? { last_review_output_ref: record.review_output_ref }
                : {}),
              ...(record.review_provider ? { last_review_provider: record.review_provider } : {}),
            }
          : {}),
        ...driftWatchdog.stateUpdates,
        last_drift_watchdog_summary: driftWatchdog.decisionSummary,
        last_drift_watchdog_reason: driftWatchdog.decision.reason,
      },
    });

    appendDispatchEvent(dispatchEventPath(missionPath), {
      event_type: 'workitem_dispatched',
      mission_id: missionId,
      item_id: item.item_id,
      team_role: teamRole,
      assignee_peer_id: assigneePeerId,
      execution_mode: response.executionMode,
      execution_surface: executionSurfaceDecision.surface,
      execution_surface_used: response.executionSurfaceUsed,
      attempt_id: response.attemptId,
      runtime_id: response.runtimeId,
      output_ref: response.outputRef,
      executor_agent_id: response.executorAgentId,
      provider: response.provider,
      ...(record.review_execution_surface
        ? {
            review_execution_surface: record.review_execution_surface,
            review_execution_surface_used: record.review_execution_surface_used,
            review_independence: record.review_independence,
            reviewer_agent_id: record.reviewer_agent_id,
            review_attempt_id: record.review_attempt_id,
            review_runtime_id: record.review_runtime_id,
            review_output_ref: record.review_output_ref,
            review_provider: record.review_provider,
          }
        : {}),
      response_path: artifact.filePath,
      status_after: reflection.ticketState,
      ticket_state_after: reflection.ticketState,
      ticket_reflection_path: reflection.reflectionPath || undefined,
      reviewer_status: record.reviewer_status,
      reviewer_path: record.reviewer_path,
      artifact_review_receipt: record.artifact_review_receipt,
      context_pack_id: dispatchContext.contextPackId,
      context_pack_path: dispatchContext.contextPackPath,
      ...taskResultObservability,
      cognitive_route: dispatchContext.cognitiveRoute,
      cognitive_route_summary: cognitiveRouteSummary,
      drift_watchdog: record.drift_watchdog,
      drift_watchdog_summary: driftWatchdog.decisionSummary,
      clarification_packet_path: clarificationPacketPath,
    });
    await recordTask(missionId, `Dispatched work item ${item.item_id}`, {
      next_step:
        reflection.ticketState === 'blocked'
          ? 'resolve the blocker before continuing'
          : 'await the dispatched response and continue reconciliation',
      work_item_id: item.item_id,
      team_role: teamRole,
      assignee_peer_id: assigneePeerId,
      execution_mode: response.executionMode,
      execution_surface: executionSurfaceDecision.surface,
      execution_surface_used: response.executionSurfaceUsed,
      attempt_id: response.attemptId,
      runtime_id: response.runtimeId,
      output_ref: response.outputRef,
      executor_agent_id: response.executorAgentId,
      provider: response.provider,
      context_pack_id: dispatchContext.contextPackId,
      context_pack_path: dispatchContext.contextPackPath,
      context_pack_summary: dispatchContext.contextPackSummary,
      context_pack_pruning_summary: dispatchContext.contextPackPruningSummary,
      ...taskResultObservability,
      cognitive_route_summary: cognitiveRouteSummary,
      drift_watchdog_summary: driftWatchdog.decisionSummary,
      ticket_state_after: reflection.ticketState,
      response_path: artifact.filePath,
      reviewer_agent_id: record.reviewer_agent_id,
      review_attempt_id: record.review_attempt_id,
      review_runtime_id: record.review_runtime_id,
      review_output_ref: record.review_output_ref,
      review_provider: record.review_provider,
    });
    record.status = 'updated';
    record.work_item_status_after = reflection.ticketState;
    // Capture each reflected result before the next round replaces the dispatch manifest.
    // The retrospective replays the same mission/task/role/model key.
    if (
      !record.model_evaluation_excluded &&
      record.model_id_source === 'provider_reported' &&
      record.model_id &&
      teamRole
    ) {
      try {
        recordModelRoleOutcomes(
          [
            {
              mission_id: missionId,
              task_id: item.item_id,
              team_role: teamRole,
              model_id: record.model_id,
              model_id_source: 'provider_reported',
              provider: record.provider,
              final_status: reflection.ticketState,
              recorded_at: nowIso(),
            },
          ],
          {
            tier: state.tier,
            tenant_slug: state.tenant_slug || state.tenant_id,
            mission_id: missionId,
          }
        );
      } catch (error) {
        logger.warn(
          `[workitem-dispatch] Model outcome recording failed — ${error instanceof Error ? error.message : String(error)} | next: replay the mission retrospective | evidence: workitem-dispatch-manifest.json`
        );
      }
    }
    recordRouting({
      attempted: true,
      succeeded: routingSucceeded,
    });
    records.push(record);
  }

  const manifest: MissionWorkItemDispatchManifest = {
    mission_id: missionId,
    mission_type: state.mission_type,
    tier: state.tier,
    tenant_slug: state.tenant_slug,
    created_at: existingManifest?.created_at || nowIso(),
    updated_at: nowIso(),
    mode,
    final_status: finalStatus,
    work_item_count: records.length,
    records,
  };

  const manifestFilePath = manifestPath(missionPath);
  manifest.manifest_path = manifestFilePath;
  manifest.event_path = dispatchEventPath(missionPath);
  writeDispatchArtifact(manifestFilePath, manifest, { missionId, missionPath });

  appendDispatchEvent(dispatchEventPath(missionPath), {
    event: 'dispatch_completed',
    event_type: 'workitem_dispatch_completed',
    mission_id: missionId,
    round,
    mode,
    selected_count: Math.min(workItems.length, limit),
    processed_count: records.length,
    status_counts: records.reduce<Record<string, number>>((counts, record) => {
      counts[record.status] = (counts[record.status] || 0) + 1;
      return counts;
    }, {}),
  });

  ledger.record('MISSION_WORKITEMS_DISPATCHED', {
    mission_id: missionId,
    work_item_count: records.length,
    mode,
    final_status: finalStatus,
    manifest_path: manifestFilePath,
  });

  logger.info(
    `[workitems] mission=${missionId} mode=${mode} count=${records.length} final=${finalStatus}`
  );
  return manifest;
}
