import type { CharterScope } from '../foundation/charter-scope.js';
import type { CharterPathOptions } from './accountability-charter-registry.js';
import { runCharterGate } from './approval-gate-charter.js';
import { charterInputForDelegatedDecision } from './charter-call-site.js';

/**
 * One named decision taken under the scope's active accountability charter
 * (harness accountability kernel, approval inventory step 2).
 *
 * The call site decides which of its decisions may be delegated at all; this
 * only asks "does the active charter of `scope` name `decisionType`, and does
 * the charter gate allow it now?". Fails closed: no charter, a charter that
 * does not name the type, a gate that does not allow, or any error means
 * `null` — the caller keeps its human path.
 */
export interface DelegatedDecisionResult {
  charterId: string;
  decisionType: string;
  /** The person who signed the charter and answers for the decision. */
  responsible: string;
  message: string;
}

export function decideUnderCharter(args: {
  decisionType: string;
  scope: CharterScope;
  /** Stable id of the decision instance (operation and correlation id). */
  operationId: string;
  /** The approval-gate intent the decision is checked as. */
  intentId: string;
  payload?: Record<string, unknown>;
  agentId?: string;
  now?: Date;
  pathOptions?: CharterPathOptions;
}): DelegatedDecisionResult | null {
  try {
    const charter = charterInputForDelegatedDecision(
      args.decisionType,
      { scope: args.scope, agentId: args.agentId },
      args.pathOptions ?? {},
      args.now ?? new Date()
    );
    if (!charter) return null;
    const outcome = runCharterGate({
      charter,
      agentId: args.agentId ?? 'kyberion-agent',
      operationId: args.operationId,
      intentId: args.intentId,
      correlationId: args.operationId,
      payload: { decision_type: args.decisionType, ...(args.payload ?? {}) },
      ...(args.now ? { now: args.now } : {}),
    });
    if (outcome.kind !== 'allow' || !outcome.acceptedCharter) return null;
    return {
      charterId: outcome.acceptedCharter.charter_id,
      decisionType: args.decisionType,
      responsible: outcome.acceptedCharter.accountable.actor,
      message: outcome.message,
    };
  } catch {
    return null;
  }
}
