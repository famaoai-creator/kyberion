import type { ApprovalRequestRecord } from '@agent/core/governance/approval-store';
import { evaluateVetoWindow } from '@agent/core/governance/approval-veto-window';
import { isOperationsHalted } from '@agent/core/governance/operations-halt';
import type { PipelineJournalScope } from '@agent/core/pipeline/pipeline-run-journal';
import { getReasoningPayloadScope } from '@agent/core/reasoning/reasoning-egress-scope';
import { resolveScopeContext } from '@agent/core/scope-context';
import type { RunStepsOptions } from './pipeline-execution-part-bootstrap.js';

/** Internal await_decision/escalation records bind to the run's declared
 * payload scope (opts.payloadScope — the scope the journal snapshot records)
 * so resume validation agrees; the ALS payload scope covers non-public runs,
 * and the ambient scope is the last-resort fallback. Scope-less records fail
 * every tier/tenant check downstream. */
export function awaitDecisionRequestScope(
  opts: RunStepsOptions,
  concreteTarget:
    { tenantSlug?: string; source?: { missionId?: string; taskId?: string } } | undefined
): Record<string, unknown> {
  const runScope = opts.payloadScope ?? getReasoningPayloadScope() ?? resolveScopeContext();
  const tenant = concreteTarget?.tenantSlug ?? runScope.tenant_slug;
  return {
    tier: runScope.tier,
    ...(tenant ? { tenant_slug: tenant } : {}),
    ...(concreteTarget?.source?.missionId ? { mission_id: concreteTarget.source.missionId } : {}),
    ...(concreteTarget?.source?.taskId ? { task_id: concreteTarget.source.taskId } : {}),
  };
}

/** The suspended approval must name the exact run, step, channel and scope —
 * every durable binding the original suspension recorded. */
export function assertSuspendedApprovalBinding(
  approval: ApprovalRequestRecord | undefined,
  runId: string,
  suspended: { step_id: string; approval_correlation_id?: string },
  scope: PipelineJournalScope
): asserts approval is ApprovalRequestRecord {
  // External-operation suspensions carry the admission correlation
  // (`external:*`); pipeline-internal mission gates use `pipeline:*`.
  const expectedCorrelation =
    suspended.approval_correlation_id ?? `pipeline:${runId}:${suspended.step_id}`;
  if (
    !approval ||
    approval.kind !== 'mission_gate' ||
    approval.requestedBy !== `pipeline:${runId}` ||
    approval.requestedByContext?.pipelineRunId !== runId ||
    approval.requestedByContext?.stepId !== suspended.step_id ||
    approval.correlationId !== expectedCorrelation ||
    approval.scope?.tier !== scope.tier ||
    approval.scope?.tenant_slug !== scope.tenantSlug
  ) {
    throw new Error(
      '[PIPELINE_RESUME_DENIED] Approval does not bind the original scoped suspension'
    );
  }
}

/** A pending veto whose window elapsed is approved-equivalent — the external
 * gate evaluates it on re-dispatch (it never decides records). Silent consent
 * stays frozen while operations are halted. */
export function assertSuspendedApprovalSettled(approval: ApprovalRequestRecord): void {
  const settled =
    approval.status === 'approved' ||
    (approval.status === 'pending' &&
      approval.veto !== undefined &&
      evaluateVetoWindow(approval.veto) === 'elapsed' &&
      !isOperationsHalted());
  if (!settled)
    throw new Error(
      approval.status === 'pending' && approval.veto
        ? `[PIPELINE_RESUME_DENIED] Veto window is still counting (proceeds at ${approval.veto.proceedsAt ?? 'after delivery'} unless objected) — resume again once it elapses, or decide the request`
        : '[PIPELINE_RESUME_DENIED] Approval is not decided'
    );
}
