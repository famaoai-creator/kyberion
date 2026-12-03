/**
 * Meeting consent as a human-actuation pause (MEET-01 / VOICE-01).
 *
 * A mission that has simply not been granted recording or voice consent yet is
 * waiting on a person, not refused by policy. This module builds the shared
 * `HumanActuationPause` for that case and a typed error the coordinator throws
 * so callers can tell "ask the operator" apart from a true policy denial
 * (revoked / expired / foreign-tenant consent, rejected paths, no mission).
 */
import {
  HUMAN_ACTUATION_STATUS,
  createHumanActuationPause,
  type HumanActuationPause,
} from '../contracts/human-actuation.js';
import { recordHumanActuationGate } from '../surface/operator-gate-record.js';

export type MeetingConsentPurpose = 'recording' | 'voice';

/** Placeholder the operator replaces with their handle. */
const OPERATOR_PLACEHOLDER = '<handle>';

export function buildMeetingConsentResumeCommand(missionId: string | undefined): string {
  const mission = missionId?.trim() || '<MISSION_ID>';
  return `pnpm meeting:consent grant --mission ${mission} --operator ${OPERATOR_PLACEHOLDER}`;
}

export function buildMeetingConsentPause(input: {
  purpose: MeetingConsentPurpose;
  missionId?: string;
  reason: string;
  requestedAt?: Date;
}): HumanActuationPause {
  const mission = input.missionId?.trim() || '<MISSION_ID>';
  const pause = createHumanActuationPause({
    kind: input.purpose === 'voice' ? 'voice_consent' : 'recording_consent',
    reason: input.reason,
    resume_check: `voice-consent.json consent=granted for mission ${mission} (verify: pnpm meeting:consent status --mission ${mission})`,
    resume_command: buildMeetingConsentResumeCommand(input.missionId),
    ...(input.requestedAt ? { requested_at: input.requestedAt } : {}),
  });
  try {
    recordHumanActuationGate({
      id: `meeting-consent-${input.purpose}-${mission}`,
      pause,
      source: 'meeting-consent',
    });
  } catch {
    // Gate ledger is advisory; never block the pause itself.
  }
  return pause;
}

/** Thrown instead of a denial error when the only gap is a missing human grant. */
export class MeetingHumanActuationRequired extends Error {
  readonly status = HUMAN_ACTUATION_STATUS;
  readonly pause: HumanActuationPause;

  constructor(pause: HumanActuationPause, message?: string) {
    super(message ?? `[meeting-participation] awaiting human actuation: ${pause.reason}`);
    this.name = 'MeetingHumanActuationRequired';
    this.pause = pause;
  }
}

export function isMeetingHumanActuationRequired(
  value: unknown
): value is MeetingHumanActuationRequired {
  return (
    value instanceof MeetingHumanActuationRequired ||
    (typeof value === 'object' &&
      value !== null &&
      (value as { name?: unknown }).name === 'MeetingHumanActuationRequired' &&
      (value as { status?: unknown }).status === HUMAN_ACTUATION_STATUS)
  );
}
