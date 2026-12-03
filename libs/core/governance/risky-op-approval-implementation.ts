import { randomUUID } from 'node:crypto';
import { enforceApprovalGate, type ApprovalGateResult } from './approval-gate.js';
import type { ApprovalActionDescriptor, ApprovalRequestSource } from './approval-store.js';
import type { TraceContext } from '../analysis/trace.js';
import { RISKY_OPS } from '../contracts/risky-op-ids.js';
import { currentScope } from '../scope-context.js';
import type { ApprovalGateCharterInput } from './approval-gate-charter.js';
import { charterInputForDelegatedDecision } from './charter-call-site.js';
import { isCharterEligiblePolicy, runCharterGate } from './approval-gate-charter.js';
import { resolveApprovalPolicy } from './approval-policy.js';

/**
 * Approval inventory step 2: risky operations an accountability charter may
 * stand in for, by the delegable decision type the charter must name.
 * Secrets, authority grants, policy and vault writes are absent on purpose —
 * they always go to a human (and the gate refuses a charter for them anyway).
 */
export const CHARTER_DELEGABLE_RISKY_OPS: Readonly<Record<string, string>> = {
  [RISKY_OPS.CLAUDE_BROWSER_INTERACTIVE]: 'browser_interactive',
  [RISKY_OPS.DESKTOP_DESTRUCTIVE_ACTION]: 'desktop_destructive_action',
  [RISKY_OPS.INGRESS_EXPOSE]: 'ingress_expose',
};

/** The scope's charter for this op, when one names its decision type; fails closed. */
function charterForRiskyOp(opId: string, agentId: string): ApprovalGateCharterInput | undefined {
  const decisionType = CHARTER_DELEGABLE_RISKY_OPS[opId];
  if (!decisionType) return undefined;
  try {
    const scope = currentScope();
    return charterInputForDelegatedDecision(decisionType, {
      scope: scope.tenant_slug
        ? { kind: 'organization', tenant_slug: scope.tenant_slug }
        : { kind: 'person' },
      agentId,
    });
  } catch {
    return undefined;
  }
}

export interface RequireApprovalParams {
  opId: string;
  agentId: string;
  correlationId?: string;
  channel?: string;
  payload?: Record<string, unknown>;
  draft?: {
    title: string;
    summary: string;
    severity?: 'low' | 'medium' | 'high';
  };
  trace?: TraceContext;
  actionDescriptor?: ApprovalActionDescriptor;
  source?: ApprovalRequestSource;
  hasHuman?: boolean;
  hasUI?: boolean;
  nonInteractive?: boolean;
  /** Expiry of a newly created request; see ApprovalGateParams.expiresAt. */
  expiresAt?: string;
}

export function requireApprovalForOp(params: RequireApprovalParams): ApprovalGateResult {
  const correlationId = params.correlationId ?? randomUUID();
  const charter = charterForRiskyOp(params.opId, params.agentId);
  return enforceApprovalGate({
    ...(charter ? { charter } : {}),
    operationId: params.opId,
    agentId: params.agentId,
    correlationId,
    channel: params.channel ?? 'system',
    intentId: params.opId,
    payload: params.payload,
    draft: params.draft,
    trace: params.trace,
    actionDescriptor: params.actionDescriptor,
    source: params.source,
    ...(params.hasHuman !== undefined ? { hasHuman: params.hasHuman } : {}),
    ...(params.hasUI !== undefined ? { hasUI: params.hasUI } : {}),
    ...(params.nonInteractive !== undefined ? { nonInteractive: params.nonInteractive } : {}),
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
  });
}

export interface CharterAdmission {
  charterId?: string;
  message: string;
}

/**
 * The charter half of the approval gate, for call sites that keep their own
 * human-approval workflow (the system actuator's sovereign desktop approvals).
 * Returns the admission when the scope's charter names the op's decision type
 * and allows this exact action; null means a human decides as before. A
 * runtime floor (strict posture, suspected injection) is never charter-waived.
 */
export function charterAdmitsRiskyOp(params: {
  opId: string;
  agentId: string;
  correlationId: string;
  payload?: Record<string, unknown>;
}): CharterAdmission | null {
  const charter = charterForRiskyOp(params.opId, params.agentId);
  if (!charter) return null;
  try {
    if (
      !isCharterEligiblePolicy(
        resolveApprovalPolicy({ intentId: params.opId, payload: params.payload })
      )
    )
      return null;
    const outcome = runCharterGate({
      charter,
      agentId: params.agentId,
      operationId: params.opId,
      intentId: params.opId,
      correlationId: params.correlationId,
      payload: params.payload,
    });
    return outcome.kind === 'allow'
      ? { message: outcome.message, charterId: outcome.acceptedCharter?.charter_id }
      : null;
  } catch {
    return null;
  }
}
