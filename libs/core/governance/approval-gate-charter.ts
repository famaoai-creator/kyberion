/**
 * Accountability-charter branch of the approval gate.
 *
 * A trusted caller opts in by passing `charter` (scope + the action's facts —
 * amount, reversibility, who acts for whom). Never derived from the untrusted
 * `payload`. With no charter for the scope this is a no-op and the legacy gate
 * runs unchanged.
 *
 * The charter only ever AUTO-ALLOWS work that is inside the accountable
 * human's declared envelope. It never removes a gate that exists for a reason
 * outside the envelope's vocabulary: hardened policies (injection suspected,
 * strict posture, dual-key, hard-coded dangerous shell/egress/secret/deploy)
 * still go to a human. And it only ever TIGHTENS on the way out: an action
 * outside the envelope requires human approval even when the legacy policy
 * would have let it through.
 */

import { createHash } from 'node:crypto';
import { loadCharterObservationPolicy } from './charter-decision-vocabulary.js';
import { auditChain } from './audit-chain.js';
import { recordGovernanceAction } from './governance-action-recorder.js';
import { resolveApprovalPolicy, type ApprovalPolicyResolution } from './approval-policy.js';
import {
  EXTERNAL_EFFECT_CLASSES,
  delegatedDecisionPolicy,
  type CharterAction,
  type Charter,
  type CharterAvailability,
  type CharterScope,
} from './accountability-charter.js';
import {
  evaluateUnderCharter,
  recordCharterConsumption,
  recordCharterDenial,
  withCharterDecisionLock,
  type CharterPathOptions,
} from './accountability-charter-registry.js';

export interface ApprovalGateCharterInput {
  scope: CharterScope;
  action: CharterAction;
  /** Defaults to "the accountable human is available". */
  availability?: CharterAvailability;
  /**
   * The decision commits money but the caller gave no usable amount. The
   * envelope cannot price it, so the charter never allows it on its own.
   */
  amountUnknown?: boolean;
  pathOptions?: CharterPathOptions;
}

export type CharterGateOutcome =
  | { kind: 'none' }
  | { kind: 'stop'; message: string }
  | { kind: 'allow'; message: string; acceptedCharter?: Charter }
  | { kind: 'require_approval'; reason: string };

/**
 * Runtime floor rules: these matchedRuleIds are produced by live posture
 * detection (strict posture, suspected injection) rather than by governed
 * policy data, so they can never be charter-delegated — a signed envelope
 * cannot waive a floor that exists because the runtime itself is degraded.
 */
const RUNTIME_FLOOR_RULES = new Set(['injection-suspected-override', 'strict-posture-floor']);

/** Share of autonomous external actions echoed to the operator for sampling audit. */
export const CHARTER_AUDIT_SAMPLE_RATE = 0.05;

/**
 * Deterministic sample by correlation id: the same action is either sampled
 * or not every time it is replayed, so a retry never double-notifies. Sampling
 * is feedback, never a gate: a sampled action already ran.
 */
export function shouldSampleCharterAudit(
  correlationId: string,
  rate: number = loadCharterObservationPolicy().audit_sample_rate
): boolean {
  if (!(rate > 0)) return false;
  if (rate >= 1) return true;
  const digest = createHash('sha256').update(correlationId, 'utf8').digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000 < rate;
}

/**
 * Policies whose reason for a human lies outside what an envelope can express.
 *
 * Eligibility is governed data, not a fixed list: `resolveApprovalPolicy`
 * derives `charterEligible` from the matched rule's `charter_eligible`
 * (defaulting to ineligible for `dual_key_confirmation`). This function only
 * enforces the two non-overridable floors — `mandatoryApproval` and runtime
 * posture rules — plus a conservative fallback for resolutions that carry no
 * policy decision.
 */
export function isCharterEligiblePolicy(policy: ApprovalPolicyResolution): boolean {
  if (policy.mandatoryApproval) return false;
  const rule = policy.matchedRuleId;
  if (rule && RUNTIME_FLOOR_RULES.has(rule)) return false;
  if (policy.charterEligible !== undefined) return policy.charterEligible;
  return !policy.missingRequirements.includes('dual_key_confirmation');
}

export interface CharterGateRequest {
  charter: ApprovalGateCharterInput;
  agentId: string;
  operationId: string;
  intentId?: string;
  correlationId: string;
  payload?: Record<string, unknown>;
  /** The decision-rights matrix routes this decision to a human. */
  decisionRightsEscalates?: boolean;
  /**
   * The matrix escalates only because a human accepts this type, and the
   * organization marked the type `charter_delegable`.
   */
  decisionRightsCharterDelegable?: boolean;
  now?: Date;
  /** Bind a durable payment intent to the charter that reserved it. */
  expectedCharterId?: string;
}

/**
 * Operator notices are fire-and-forget; load the surface notifier on first use
 * so the charter gate does not pull the surface/task graph into every caller's
 * import graph (it closed a runtime cycle through task-session).
 */
function notifyOperatorLazily(
  ...args: Parameters<typeof import('../surface/operator-notifications.js').notifyOperator>
): Promise<unknown> {
  return import('../surface/operator-notifications.js')
    .then((m) => m.notifyOperator(...args))
    .catch(() => undefined);
}

export function runCharterGate(input: CharterGateRequest): CharterGateOutcome {
  // Usage is read, checked and appended as one critical section: two concurrent
  // decisions must not both spend the same remaining budget.
  return withCharterDecisionLock(input.charter.scope, () => runCharterGateUnlocked(input));
}

function runCharterGateUnlocked(input: CharterGateRequest): CharterGateOutcome {
  const { charter, agentId, operationId, correlationId } = input;
  const now = input.now ?? new Date();
  const evaluated = evaluateUnderCharter(
    charter.scope,
    charter.action,
    charter.availability ?? { accountable_available: true, available_deputies: [] },
    charter.pathOptions,
    now
  );
  if (!evaluated) return { kind: 'none' };
  const { charter: active, decision } = evaluated;
  if (input.expectedCharterId && active.charter_id !== input.expectedCharterId) {
    return { kind: 'require_approval', reason: 'payment charter changed during authorization' };
  }
  const metadata = {
    correlationId,
    intentId: input.intentId,
    charter_id: active.charter_id,
    responsible: decision.responsible,
    on_behalf_of: charter.action.actor.on_behalf_of,
    decision: decision.decision,
  };

  if (decision.decision === 'stop') {
    const reason = `[CHARTER_STOP] ${decision.reasons.join(', ')} — only the accountable human can clear this`;
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'denied',
      reason,
      metadata,
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:denied`, true);
    return { kind: 'stop', message: reason };
  }

  if (decision.decision === 'allow' || decision.decision === 'allow_notify') {
    const policy = resolveApprovalPolicy({ intentId: input.intentId, payload: input.payload });
    if (!isCharterEligiblePolicy(policy)) {
      return {
        kind: 'require_approval',
        reason: `hardened policy '${policy.matchedRuleId ?? 'dual_key_confirmation'}' is outside what a charter can delegate`,
      };
    }
    if (charter.amountUnknown) {
      return {
        kind: 'require_approval',
        reason: `decision commits money without a usable amount; charter ${active.charter_id} cannot price it`,
      };
    }
    // The matrix is organizational governance: a charter stands in for it only
    // when the accountable human explicitly, and with authority, said so — for
    // every decision (supersedes) or for a type the organization made
    // delegable and the charter named (the evaluation already checked the name).
    // The named type must be the one the matrix evaluated.
    const delegatedType = charter.action.decision_type;
    const namedDelegableType =
      input.decisionRightsCharterDelegable === true &&
      Boolean(delegatedType) &&
      input.payload?.decision_type === delegatedType &&
      delegatedDecisionPolicy(active.envelope, delegatedType!) !== 'forbid';
    if (
      input.decisionRightsEscalates &&
      active.envelope.supersedes_decision_rights !== true &&
      !namedDelegableType
    ) {
      return {
        kind: 'require_approval',
        reason: `decision-rights matrix escalates this decision and charter ${active.charter_id} does not supersede it`,
      };
    }
    recordCharterConsumption(
      active,
      charter.action,
      decision,
      charter.pathOptions,
      now,
      correlationId
    );
    const message = `Within accountability charter ${active.charter_id} (responsible: ${decision.responsible})`;
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'allowed',
      reason: message,
      metadata: { ...metadata, consumption: decision.consumption },
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
    if (decision.decision === 'allow_notify') {
      void notifyOperatorLazily('decision_digest', {
        title: `Charter budget near its limit (${active.charter_id})`,
        body: `${operationId} ran inside the charter; a budget is above 80%.`,
        correlation_id: `charter-near-limit:${active.charter_id}:${now.toISOString().slice(0, 10)}`,
      });
    }
    // Low-impact routine work runs; a small deterministic sample is echoed to
    // the operator so autonomy stays observable without asking every time.
    if (
      (EXTERNAL_EFFECT_CLASSES as readonly string[]).includes(charter.action.action_class) &&
      shouldSampleCharterAudit(correlationId)
    ) {
      void notifyOperatorLazily('decision_digest', {
        title: `Charter audit sample (${active.charter_id})`,
        body: `${operationId} (${charter.action.action_class}) ran unattended inside the charter; review the outcome if needed.`,
        correlation_id: `charter-sample:${active.charter_id}:${correlationId}`,
      });
    }
    return { kind: 'allow', message, acceptedCharter: active };
  }

  // deny: outside the envelope / appetite. A human decides this one action.
  recordCharterDenial(active, charter.action, decision, charter.pathOptions, now, correlationId);
  auditChain.record({
    agentId,
    action: 'approval_gate',
    operation: operationId,
    result: 'denied',
    reason: `Outside accountability charter ${active.charter_id}: ${decision.reasons.join(', ')}`,
    metadata: { ...metadata, amendment: decision.amendment },
  });
  return { kind: 'require_approval', reason: decision.reasons.join(', ') };
}
