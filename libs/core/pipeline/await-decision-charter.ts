import type { CharterScope } from '../foundation/charter-scope.js';
import type { CharterPathOptions } from '../governance/accountability-charter-registry.js';
import { runCharterGate } from '../governance/approval-gate-charter.js';
import { charterInputForDelegatedDecision } from '../governance/charter-call-site.js';

/**
 * Pipeline `core:await_decision` under an accountability charter (harness
 * accountability kernel, approval inventory step 2 — owner decision: option 1).
 *
 * A human decision step stays a human decision by default: its author put it
 * there on purpose. Only when the author marks the step
 * `charter_delegable: { decision_type: "<type>" }` may the scope's active
 * charter stand in, and only if that charter names the type. A step that
 * authorizes another step's execution (`approval_for`) is execution authority
 * over an effect and never takes this path — the run-manifest charter covers
 * that. Fails closed: anything unexpected means "ask the human".
 */
export interface AwaitDecisionCharterResult {
  charterId: string;
  decisionType: string;
  responsible: string;
  message: string;
}

export function readCharterDelegableDecisionType(params: Record<string, unknown>): string | null {
  const raw = params.charter_delegable;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = (raw as Record<string, unknown>).decision_type;
  return typeof type === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(type) ? type : null;
}

export function decideAwaitDecisionUnderCharter(args: {
  params: Record<string, unknown>;
  /** True when the step authorizes another step's execution (`approval_for`). */
  authorizesExecution: boolean;
  scope: CharterScope;
  runId: string;
  stepId: string;
  agentId?: string;
  now?: Date;
  pathOptions?: CharterPathOptions;
}): AwaitDecisionCharterResult | null {
  if (args.authorizesExecution) return null;
  const decisionType = readCharterDelegableDecisionType(args.params);
  if (!decisionType) return null;
  try {
    const charter = charterInputForDelegatedDecision(
      decisionType,
      { scope: args.scope, agentId: args.agentId },
      args.pathOptions ?? {},
      args.now ?? new Date()
    );
    if (!charter) return null;
    const outcome = runCharterGate({
      charter,
      agentId: args.agentId ?? 'pipeline-orchestrator',
      operationId: `pipeline:${args.runId}:${args.stepId}`,
      intentId: 'pipeline:await_decision',
      correlationId: `pipeline:${args.runId}:${args.stepId}`,
      payload: { decision_type: decisionType },
      ...(args.now ? { now: args.now } : {}),
    });
    if (outcome.kind !== 'allow' || !outcome.acceptedCharter) return null;
    return {
      charterId: outcome.acceptedCharter.charter_id,
      decisionType,
      responsible: outcome.acceptedCharter.accountable.actor,
      message: outcome.message,
    };
  } catch {
    return null;
  }
}
