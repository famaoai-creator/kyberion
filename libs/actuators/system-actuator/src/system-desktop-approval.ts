import { canonicalJson, sha256Hex } from '@agent/core/foundation';
import { RISKY_OPS, charterAdmitsRiskyOp } from '@agent/core/risky-op-registry';

/**
 * Binds a destructive desktop approval to the exact action it was asked for.
 *
 * The correlation id is a digest of the session and the whole interaction
 * (minus the approval id the caller hands back), so an approval for closing
 * one tab, quitting one app or typing one text cannot be replayed for another.
 */
export interface DesktopApprovalBinding {
  correlationId: string;
  payload: Record<string, unknown>;
}

export function desktopApprovalBinding(
  interaction: { type: string; approval_request_id?: string },
  sessionId: string | undefined
): DesktopApprovalBinding {
  const { approval_request_id: _ignored, ...action } = interaction;
  const payload = { session_id: sessionId ?? null, interaction: action };
  return {
    correlationId: `desktop-target:${interaction.type}:${sha256Hex(canonicalJson(payload)).slice(0, 32)}`,
    payload,
  };
}

/** The approval request was created for this exact action. */
export function approvalMatchesBinding(
  request: { correlationId?: string } | null | undefined,
  binding: DesktopApprovalBinding
): boolean {
  return request?.correlationId === binding.correlationId;
}

/**
 * A signed charter that names `desktop_destructive_action` answers for this
 * action, so no human approval is needed. Null when no charter applies.
 */
export function desktopCharterAdmission(binding: DesktopApprovalBinding) {
  return charterAdmitsRiskyOp({
    opId: RISKY_OPS.DESKTOP_DESTRUCTIVE_ACTION,
    agentId: 'system-actuator',
    correlationId: binding.correlationId,
    payload: binding.payload,
  });
}
