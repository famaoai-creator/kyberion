import type { CharterScope } from '../foundation/charter-scope.js';
import type { CharterPathOptions } from './accountability-charter-registry.js';
import { runCharterGate } from './approval-gate-charter.js';
import {
  SERVICE_LIFECYCLE_DECISION_TYPE,
  charterInputForNamedServiceLifecycle,
  charterInputForServiceLifecycle,
} from './charter-call-site.js';

/**
 * Service start / stop / restart under an accountability charter (harness
 * accountability kernel, approval inventory step 2).
 *
 * Without a charter the task session asks the operator to confirm each
 * lifecycle change. When the scope's active charter delegates
 * `service_lifecycle` by name, the charter gate decides instead: inside the
 * charter the change runs without asking and is recorded in the charter
 * ledger; a tripwire stops it; anything else falls back to the confirmation.
 * A charter can also name one service and operation instead of every service
 * (`external_operations` grant `service:lifecycle`); that grant is tried first.
 * Fails closed: unreadable charter state means "no delegation here".
 */
export type ServiceLifecycleDelegation =
  { delegated: true; charterId: string; message: string } | { delegated: false; reason: string };

export function delegateServiceLifecycle(args: {
  scope: CharterScope;
  serviceName: string;
  operation: 'start' | 'stop' | 'restart';
  /** The task intent (start-service / stop-service / restart-service) the policy rule names. */
  intentId?: string;
  agentId?: string;
  now?: Date;
  pathOptions?: CharterPathOptions;
}): ServiceLifecycleDelegation {
  const now = args.now ?? new Date();
  let outcome: ReturnType<typeof runCharterGate>;
  try {
    const charter =
      charterInputForNamedServiceLifecycle(
        {
          scope: args.scope,
          agentId: args.agentId,
          service: args.serviceName,
          operation: args.operation,
        },
        args.pathOptions ?? {},
        now
      ) ??
      charterInputForServiceLifecycle(
        { scope: args.scope, agentId: args.agentId },
        args.pathOptions ?? {},
        now
      );
    if (!charter) {
      return {
        delegated: false,
        reason: `no active charter for this scope, or '${SERVICE_LIFECYCLE_DECISION_TYPE}' is not in the charter decision vocabulary`,
      };
    }
    outcome = runCharterGate({
      charter,
      agentId: args.agentId ?? 'task-session',
      operationId: `service:${args.operation}:${args.serviceName}`,
      intentId: args.intentId ?? `${args.operation}-service`,
      correlationId: `service-lifecycle:${args.serviceName}:${args.operation}:${now.toISOString()}`,
      payload: { service_name: args.serviceName, operation: args.operation },
      now,
    });
  } catch (error) {
    return {
      delegated: false,
      reason: `charter evaluation unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (outcome.kind === 'allow') {
    return {
      delegated: true,
      charterId: outcome.acceptedCharter!.charter_id,
      message: outcome.message,
    };
  }
  if (outcome.kind === 'stop') return { delegated: false, reason: outcome.message };
  return {
    delegated: false,
    reason:
      outcome.kind === 'require_approval'
        ? outcome.reason
        : 'no accountability charter covers this decision',
  };
}
