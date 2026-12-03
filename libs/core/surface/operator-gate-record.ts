/**
 * Record a HumanActuationPause as a Concierge-visible GateNotice (P1-5).
 */
import { createGateNotice, type GateNotice, type GateNoticeKind } from './gate-notice.js';
import type { HumanActuationKind, HumanActuationPause } from '../contracts/human-actuation.js';
import { clearOperatorGate, recordOperatorGate } from './operator-gate-store.js';

function gateKindFor(kind: HumanActuationKind): GateNoticeKind {
  if (kind === 'mfa') return 'mfa';
  if (kind === 'host_permission') return 'host_permission';
  return 'human_actuation';
}

export function recordHumanActuationGate(input: {
  id: string;
  pause: HumanActuationPause;
  source: string;
}): GateNotice {
  const command = input.pause.resume_command?.trim() || `Resume check: ${input.pause.resume_check}`;
  const notice = createGateNotice({
    id: input.id,
    kind: gateKindFor(input.pause.kind),
    severity: 'warn',
    title: input.pause.reason.slice(0, 120),
    source: input.source,
    cta: { label: 'Resume', command },
    created_at: input.pause.requested_at,
    correlation_id: input.id,
  });
  return recordOperatorGate(notice);
}

/** Clear a previously recorded gate once the pause is resumed or abandoned. */
export function clearHumanActuationGate(id: string, clearedAt: Date = new Date()): void {
  clearOperatorGate(id, clearedAt);
}
