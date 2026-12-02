/**
 * Shared human-actuation pause contract (XC-01).
 *
 * Human gates are first-class pauses, not failures. Domain surfaces
 * (browser, desktop, meeting, voice, terminal) specialize `kind` and
 * `resume_command` but share this shape so planners, doctors, and
 * NeedsYou can project one vocabulary.
 */

export const HUMAN_ACTUATION_STATUS = 'awaiting_human_actuation' as const;

export type HumanActuationKind =
  | 'captcha'
  | 'mfa'
  | 'host_permission'
  | 'approval'
  | 'external_app'
  | 'tcc_accessibility'
  | 'tcc_screen_recording'
  | 'tcc_automation'
  | 'secure_input'
  | 'recording_consent'
  | 'voice_consent'
  | 'lobby_admission'
  | 'platform_sign_in'
  | 'os_permission'
  | 'secret_prompt'
  | 'other';

export interface HumanActuationPause {
  kind: HumanActuationKind;
  reason: string;
  resume_check: string;
  /** Operator-facing command or CTA that clears the pause. */
  resume_command?: string;
  requested_at: string;
  expires_at?: string;
  resumed_at?: string;
  observation?: string;
}

export interface HumanActuationPauseInput {
  kind: HumanActuationKind;
  reason: string;
  resume_check: string;
  resume_command?: string;
  requested_at?: string | Date;
  expires_at?: string | Date;
  ttl_ms?: number;
}

function toIso(value: string | Date | undefined, fallback: Date): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return fallback.toISOString();
}

/** Build a pause record. Optional `ttl_ms` sets `expires_at` from `requested_at`. */
export function createHumanActuationPause(input: HumanActuationPauseInput): HumanActuationPause {
  const requestedAt = toIso(input.requested_at, new Date());
  const requestedMs = Date.parse(requestedAt);
  let expiresAt: string | undefined;
  if (input.expires_at !== undefined) {
    expiresAt = toIso(input.expires_at, new Date(requestedMs));
  } else if (
    typeof input.ttl_ms === 'number' &&
    Number.isFinite(input.ttl_ms) &&
    input.ttl_ms > 0
  ) {
    expiresAt = new Date(requestedMs + input.ttl_ms).toISOString();
  }
  return {
    kind: input.kind,
    reason: input.reason,
    resume_check: input.resume_check,
    ...(input.resume_command ? { resume_command: input.resume_command } : {}),
    requested_at: requestedAt,
    ...(expiresAt ? { expires_at: expiresAt } : {}),
  };
}

/** True when `expires_at` is set and is at or before `now`. */
export function isHumanActuationExpired(
  pause: Pick<HumanActuationPause, 'expires_at'>,
  now: Date = new Date()
): boolean {
  if (!pause.expires_at) return false;
  const expiresMs = Date.parse(pause.expires_at);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs <= now.getTime();
}

/**
 * Soft observation check used when a domain has not supplied a page/OS probe.
 * Observation must equal or contain the resume_check, or exactly match an
 * explicit alias. Short aliases (`done`, `solved`, …) are exact-only so
 * `"not done yet"` cannot clear an MFA/CAPTCHA pause. Multi-word aliases may
 * appear inside a longer operator note (`obs.includes(alias)`).
 * Never accepts a short observation that is merely a substring of the check
 * (P1 review: `"p"` must not clear `"passkey or MFA completed"`).
 */
export function observationSatisfiesResumeCheck(
  observation: string,
  resumeCheck: string,
  aliases: readonly string[] = []
): boolean {
  const obs = observation.trim().toLowerCase();
  const check = resumeCheck.trim().toLowerCase();
  if (!obs || !check) return false;
  if (obs === check || obs.includes(check)) return true;
  return aliases.some((alias) => {
    const a = alias.trim().toLowerCase();
    if (!a) return false;
    if (obs === a) return true;
    // Multi-word / long aliases may sit inside a longer note; short tokens must not.
    if (a.includes(' ') || a.length >= 10) return obs.includes(a);
    return false;
  });
}

/** Mark a pause resumed; returns a new object (does not mutate). */
export function resumeHumanActuationPause(
  pause: HumanActuationPause,
  observation: string,
  resumedAt: Date = new Date()
): HumanActuationPause {
  return {
    ...pause,
    resumed_at: resumedAt.toISOString(),
    observation,
  };
}
