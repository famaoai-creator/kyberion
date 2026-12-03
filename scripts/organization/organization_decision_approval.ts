import {
  assertApprovalUsable,
  computeApprovalPayloadHash,
  createApprovalRequest,
  loadApprovalRequest,
} from '@agent/core/governance/approval-store';
import { markApprovalConsumed } from '@agent/core/governance/approval-revocation';
import {
  approvalRequesterActorId,
  resolveApprovalRequesterInput,
  type ApprovalRequesterInput,
} from '@agent/core/governance/approval-requester';
import type { OrganizationDecisionRecord } from '@agent/core/organization/organization-operating-model';

/** Storage channel for organization decision approval requests. */
export const DECISION_APPROVAL_CHANNEL = 'terminal';

function decisionEffect(decisionId: string, status: 'approved' | 'rejected'): string {
  return `organization:decision:${decisionId}:${status}`;
}

/** Binds an approval to the exact decision and the option a human is asked to approve. */
export function decisionApprovalPayloadHash(
  decision: Pick<OrganizationDecisionRecord, 'decision_id'>,
  chosenOption: string
): string {
  return computeApprovalPayloadHash({
    decision_id: decision.decision_id,
    chosen_option: chosenOption,
  });
}

/**
 * Opens the human approval request that `decision transition --record-status approved`
 * later verifies. The request names the proposed option; deciding it happens on a
 * strongly authenticated surface (surface session, TOTP or passkey).
 */
export function requestDecisionApproval(input: {
  decision: OrganizationDecisionRecord;
  chosenOption: string;
  requestedBy?: string;
  /** The requester the CLI resolved (detected principal kept as actorId); overrides requestedBy. */
  requester?: ApprovalRequesterInput;
  rationale?: string;
}): { ref: string; request_id: string; effect: string } {
  const { decision, chosenOption } = input;
  if (!decision.options.includes(chosenOption)) {
    throw new Error(
      `--chosen-option '${chosenOption}' is not one of the decision options: ${decision.options.join(', ')}.`
    );
  }
  const effect = decisionEffect(decision.decision_id, 'approved');
  const requester = input.requester
    ? resolveApprovalRequesterInput(input.requester)
    : { requestedBy: input.requestedBy || 'organization-cli' };
  const record = createApprovalRequest('mission_controller', {
    channel: DECISION_APPROVAL_CHANNEL,
    threadTs: `organization-decision-${decision.decision_id}`,
    correlationId: `organization:${decision.organization_id}:decision:${decision.decision_id}`,
    requestedBy: requester.requestedBy,
    ...(requester.displayName ? { requestedByDisplayName: requester.displayName } : {}),
    kind: 'mission_gate',
    draft: {
      title: `Organization decision: ${decision.title}`,
      summary: `Approve option '${chosenOption}' for decision ${decision.decision_id} (${decision.organization_id}). Denying rejects the decision.`,
      details: [
        `Options: ${decision.options.join(', ')}`,
        `Proposed: ${chosenOption}`,
        ...(input.rationale ? [`Rationale: ${input.rationale}`] : []),
        ...(decision.due_at ? [`Due: ${decision.due_at}`] : []),
        'Decide on an authenticated surface (Chronos / concierge approvals); a CLI --approve is not accepted as decision evidence.',
      ].join('\n'),
      severity: 'medium',
    },
    requestedByContext: {
      surface: 'terminal',
      actorId: approvalRequesterActorId(requester),
      actorRole: 'organization_operator',
    },
    justification: {
      reason: `Organization decision ${decision.decision_id} needs a human approval before external action.`,
      impactSummary: `Records option '${chosenOption}' as the approved outcome.`,
      requestedEffects: [effect, decisionEffect(decision.decision_id, 'rejected')],
    },
    accountability: {
      finalDecision: 'human_only',
      payloadHash: decisionApprovalPayloadHash(decision, chosenOption),
      effectBinding: effect,
    },
    scope: {
      tier: decision.tier,
      tenant_slug: decision.tenant_slug,
      organization_id: decision.organization_id,
    },
  });
  return { ref: `${record.storageChannel}:${record.id}`, request_id: record.id, effect };
}

export function verifyDecisionApprovalRef(
  ref: string | undefined,
  decision: OrganizationDecisionRecord,
  status: 'approved' | 'rejected',
  chosenOption?: string
): string {
  const [channel, id, extra] = (ref || '').split(':');
  if (!channel || !id || extra) throw new Error('--approval-ref must be channel:id.');
  const approval = loadApprovalRequest(channel, id);
  const effect = decisionEffect(decision.decision_id, status);
  // A request opened by requestDecisionApproval binds the approve effect; a human
  // denying it is the rejection of the decision, so it settles `rejected` too.
  const bindings =
    status === 'rejected' ? [effect, decisionEffect(decision.decision_id, 'approved')] : [effect];
  const payloadHash = approval?.accountability?.payloadHash;
  const strongAuth = ['surface_session', 'host_permission_prompt', 'totp', 'passkey'] as const;
  const authOk = strongAuth.includes(
    (approval?.decidedAuthMethod || '') as (typeof strongAuth)[number]
  );
  if (
    !approval ||
    approval.status !== status ||
    approval.decidedByType !== 'human' ||
    approval.authenticated !== true ||
    !authOk ||
    approval.accountability?.finalDecision !== 'human_only' ||
    !bindings.includes(approval.accountability.effectBinding || '') ||
    approval.scope?.organization_id !== decision.organization_id ||
    approval.scope?.tier !== decision.tier ||
    approval.scope?.tenant_slug !== decision.tenant_slug ||
    !approval.justification?.requestedEffects?.includes(effect)
  ) {
    const authHint =
      approval &&
      approval.status === status &&
      approval.decidedByType === 'human' &&
      approval.authenticated === true &&
      !authOk
        ? ` This approval used auth method '${approval.decidedAuthMethod || '(none)'}' (e.g. CLI --approve → terminal_attested). Organization decisions require Chronos/concierge with a signed-in member session (surface_session), the agent host's permission dialog (host_permission_prompt), or totp/passkey. Re-request with decision transition --request-approval, approve in the browser, then retry with the new --approval-ref.`
        : ' Approve the request on Chronos or concierge while signed in as an owner/approver member, then pass that channel:id as --approval-ref.';
    throw new Error(
      `Approval reference does not contain an authenticated human decision bound to this organization decision.${authHint}`
    );
  }
  if (status === 'approved') {
    assertApprovalUsable(approval, { consumer: 'organization_decision' });
  }
  if (
    status === 'approved' &&
    payloadHash &&
    payloadHash !== decisionApprovalPayloadHash(decision, chosenOption || '')
  ) {
    throw new Error(
      'The approval was given for a different option; pass the --chosen-option named in the approval request.'
    );
  }
  return ref!;
}

/**
 * Applying an approved decision is a one-shot effect: record it on the
 * approval (`markApprovalConsumed`, consumer `organization_decision`) so the
 * same approval cannot settle the decision again and a later revoke reports
 * it as consumed.
 */
export function consumeDecisionApprovalRef(ref: string, consumedBy: string): void {
  const [channel, id] = ref.split(':');
  markApprovalConsumed('mission_controller', {
    channel: channel!,
    requestId: id!,
    consumer: 'organization_decision',
    consumedBy,
  });
}
