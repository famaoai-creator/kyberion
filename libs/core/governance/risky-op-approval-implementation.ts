import { randomUUID } from 'node:crypto';
import { enforceApprovalGate, type ApprovalGateResult } from './approval-gate.js';
import type { ApprovalActionDescriptor, ApprovalRequestSource } from './approval-store.js';
import type { TraceContext } from '../analysis/trace.js';
import { RISKY_OPS } from '../contracts/risky-op-ids.js';
import { currentScope } from '../scope-context.js';
import type { ApprovalGateCharterInput } from './approval-gate-charter.js';
import { charterInputForDelegatedDecision } from './charter-call-site.js';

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
