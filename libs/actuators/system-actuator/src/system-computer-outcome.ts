import {
  dispositionFor,
  stampOutcome,
  type ComputerInteractionOutcome,
} from '@agent/core/contracts/computer-interaction-outcome';
import {
  createHumanActuationPause,
  HUMAN_ACTUATION_STATUS,
  resumeHumanActuationPause,
  type HumanActuationKind,
  type HumanActuationPause,
} from '@agent/core/contracts/human-actuation';
import {
  DESKTOP_CONTROL_SETTINGS_PANE,
  macosPermissionResumeCheck,
} from '@agent/core/macos-permission-warmup';
import {
  probeMacOSNativeAutomation,
  type MacOSNativeAutomationAvailability,
} from '@agent/core/macos-native-automation';
import {
  clearHumanActuationGate,
  recordHumanActuationGate,
} from '@agent/core/surface/operator-gate-record';

/**
 * DESK-01: macOS TCC denials (Accessibility / Screen Recording / Automation)
 * are human gates, not failures. They surface as `awaiting_human_actuation`
 * with a shared `HumanActuationPause` (`pause_kind` = `tcc_*`) whose
 * `resume_check` is re-probed by `recheckTccPause`.
 */
export type TccPauseKind = Extract<
  HumanActuationKind,
  'tcc_accessibility' | 'tcc_screen_recording' | 'tcc_automation'
>;

type TccProbeKey = 'accessibility' | 'screen_recording' | 'automation';

const TCC_PROBE_KEY: Record<TccPauseKind, TccProbeKey> = {
  tcc_accessibility: 'accessibility',
  tcc_screen_recording: 'screen_recording',
  tcc_automation: 'automation',
};

const TCC_CODE: Record<TccPauseKind, string> = {
  tcc_accessibility: 'TCC_ACCESSIBILITY_DENIED',
  tcc_screen_recording: 'TCC_SCREEN_RECORDING_DENIED',
  tcc_automation: 'TCC_AUTOMATION_DENIED',
};

const TCC_SETTINGS_PANE: Record<TccPauseKind, string> = {
  tcc_accessibility: DESKTOP_CONTROL_SETTINGS_PANE.accessibility,
  tcc_screen_recording: DESKTOP_CONTROL_SETTINGS_PANE.screen_recording,
  tcc_automation: DESKTOP_CONTROL_SETTINGS_PANE.automation,
};

const TCC_LABEL: Record<TccPauseKind, string> = {
  tcc_accessibility: 'Accessibility',
  tcc_screen_recording: 'Screen Recording',
  tcc_automation: 'Automation',
};

export const TCC_RESUME_COMMAND = 'pnpm kyberion permissions doctor';
export const TCC_PAUSE_RECOVERY_STRATEGY = 'grant_permission_then_resume';

const RESUME_CHECK_PATTERN =
  /^macos_permission:(accessibility|screen_recording|automation)=granted$/;

/**
 * Classify a native/ax denial as a TCC human gate. Only genuine denials
 * qualify: `*_accessibility_unavailable` means the probe could not read the
 * state (nothing for a human to grant), so it stays a re-observe failure.
 */
export function classifyTccDenial(input: {
  code?: unknown;
  message?: unknown;
}): TccPauseKind | undefined {
  const code = typeof input.code === 'string' ? input.code : '';
  const message = typeof input.message === 'string' ? input.message : '';
  const haystack = `${code} ${message}`;
  if (/screen_recording_(denied|unavailable)/i.test(haystack)) return 'tcc_screen_recording';
  if (/automation_denied|not authori[sz]ed to send apple events|\(-1743\)/i.test(haystack)) {
    return 'tcc_automation';
  }
  if (/accessibility_denied/i.test(haystack)) return 'tcc_accessibility';
  if (code === 'PERM_DENIED') {
    if (/screen/i.test(message)) return 'tcc_screen_recording';
    if (/automation|apple ?events?/i.test(message)) return 'tcc_automation';
    return 'tcc_accessibility';
  }
  return undefined;
}

export function buildTccPause(kind: TccPauseKind, now?: Date): HumanActuationPause {
  const label = TCC_LABEL[kind];
  const pause = createHumanActuationPause({
    kind,
    reason: `macOS ${label} permission is denied for the host app; grant it in System Settings, then resume.`,
    resume_check: macosPermissionResumeCheck(TCC_PROBE_KEY[kind]),
    // Doctor confirms grant; the pause itself clears when the action is re-run
    // (or via recheckTccPause). Keep both steps in one CTA.
    resume_command:
      `grant ${label} in ${TCC_SETTINGS_PANE[kind]}, then: ` +
      `pnpm kyberion permissions doctor --json && re-run the paused action`,
    ...(now ? { requested_at: now } : {}),
  });
  try {
    recordHumanActuationGate({
      id: `desktop-tcc-${kind}`,
      pause,
      source: 'system-actuator',
    });
  } catch {
    // Advisory only.
  }
  return pause;
}

/** Fields stamped onto a result/error that paused on a TCC gate. */
function tccPauseFields(kind: TccPauseKind, existing?: Record<string, unknown>) {
  return {
    status: HUMAN_ACTUATION_STATUS,
    code: TCC_CODE[kind],
    // The denial is raised before dispatch, so delivery is provably absent.
    disposition: existing?.disposition ?? dispositionFor('not_delivered'),
    recovery: { strategy: TCC_PAUSE_RECOVERY_STRATEGY, retryable: true },
    pause_kind: kind,
    human_actuation: buildTccPause(kind),
  };
}

/**
 * Convert a thrown TCC denial into a paused result. Returns undefined when
 * the error is not a TCC denial so the caller keeps the throw.
 */
export function tccPauseFromError(
  error: unknown,
  actionType: string
): Record<string, unknown> | undefined {
  const record = error as { code?: unknown; message?: unknown } | undefined;
  const kind = classifyTccDenial({ code: record?.code, message: record?.message });
  if (!kind) return undefined;
  return {
    ...tccPauseFields(kind),
    results: [{ op: actionType, status: HUMAN_ACTUATION_STATUS }],
    context: { detail: typeof record?.message === 'string' ? record.message : String(error) },
    total_steps: 1,
  };
}

export interface TccRecheck {
  satisfied: boolean;
  /** Observed permission state for the paused kind (never prompts). */
  state: string;
  pause: HumanActuationPause;
}

/**
 * Re-probe the permission a TCC pause is waiting on. When granted, the
 * returned pause carries `resumed_at` / `observation`; otherwise it is the
 * unchanged pause. Never prompts the OS.
 */
export function recheckTccPause(
  pause: HumanActuationPause,
  probe: () => MacOSNativeAutomationAvailability = probeMacOSNativeAutomation,
  now: Date = new Date()
): TccRecheck {
  const match = RESUME_CHECK_PATTERN.exec(pause.resume_check);
  if (!match) return { satisfied: false, state: 'unknown', pause };
  const key = match[1] as TccProbeKey;
  const state = probe()[key] ?? 'unknown';
  if (state !== 'granted') return { satisfied: false, state, pause };
  const resumed = resumeHumanActuationPause(pause, `${key}=granted`, now);
  try {
    clearHumanActuationGate(`desktop-tcc-${pause.kind}`, now);
  } catch {
    // Advisory ledger only.
  }
  return {
    satisfied: true,
    state,
    pause: resumed,
  };
}

/**
 * Clear Concierge desktop-tcc gates for permissions the probe now reports as
 * granted. Used by `permissions doctor` (the TCC pause CTA) and by
 * `recheckTccPause` once a grant is observed, so the banner does not linger.
 */
export function clearGrantedDesktopTccGates(
  probe: () => MacOSNativeAutomationAvailability = probeMacOSNativeAutomation,
  now: Date = new Date()
): TccPauseKind[] {
  const availability = probe();
  const cleared: TccPauseKind[] = [];
  for (const kind of Object.keys(TCC_PROBE_KEY) as TccPauseKind[]) {
    if (availability[TCC_PROBE_KEY[kind]] !== 'granted') continue;
    try {
      clearHumanActuationGate(`desktop-tcc-${kind}`, now);
      cleared.push(kind);
    } catch {
      // Advisory ledger only.
    }
  }
  return cleared;
}

/**
 * Maps system-executor interaction types and failure classes onto the
 * `computer_interaction` outcome vocabulary (see
 * knowledge/product/architecture/computer-use-runtime-model.md).
 *
 * A mutating action that dispatched without a postcondition read is
 * `delivered_unverified`; an unclassified failure on one is `unknown` /
 * `unsafe` rather than safe to retry.
 */
const MUTATING_INTERACTION_TYPES = new Set([
  'left_click',
  'double_click',
  'right_click',
  'mouse_move',
  'activate_application',
  'type_into_focused_input',
  'submit_focused_input',
  'type',
  'key',
  'voice_input_toggle',
  'activate_tab_by_title',
  'activate_tab_by_url',
  'close_tab_by_title',
  'close_tab_by_url',
  'reveal_path',
  'open_path',
  'empty_trash',
  'llm_assist',
]);

export function applyInteractionOutcome(result: unknown, actionType: string): unknown {
  if (!result || typeof result !== 'object') return result;
  const record = result as Record<string, any>;
  const status = record.status;

  if (status === 'blocked' || record.context?.approval_required === true) {
    return stampOutcome(record, {
      code: 'APPROVAL_REQUIRED',
      disposition: dispositionFor('not_delivered'),
      recovery: { strategy: 'approve_then_retry_with_request_id', retryable: true },
    });
  }
  if (status === 'denied') {
    return stampOutcome(record, {
      code: 'POLICY_DENIED',
      disposition: dispositionFor('not_delivered'),
    });
  }
  if (status === 'failed') {
    const failedEntry = Array.isArray(record.results)
      ? record.results.find((entry: Record<string, unknown>) => entry?.status === 'failed')
      : undefined;
    const tccKind = classifyTccDenial({
      code: record.code,
      message: record.context?.detail ?? record.message ?? failedEntry?.error,
    });
    if (tccKind) {
      // Human gate, not a failure: replace the failed status with the pause.
      Object.assign(record, tccPauseFields(tccKind, record));
      if (Array.isArray(record.results)) {
        record.results = record.results.map((entry: Record<string, unknown>) =>
          entry?.status === 'failed' ? { ...entry, status: HUMAN_ACTUATION_STATUS } : entry
        );
      }
      return record;
    }
    const matchMiss =
      record.context?.tab_activation?.matched === false ||
      record.context?.tab_close?.matched === false;
    return stampOutcome(
      record,
      matchMiss
        ? { code: 'ELEMENT_NOT_FOUND', disposition: dispositionFor('not_delivered') }
        : {
            code: 'ACTION_FAILED',
            disposition: dispositionFor(
              MUTATING_INTERACTION_TYPES.has(actionType) ? 'unknown' : 'not_delivered'
            ),
          }
    );
  }
  if (status === 'succeeded' && MUTATING_INTERACTION_TYPES.has(actionType)) {
    // A postcondition readback can promote or demote the delivery claim:
    // matched → verified, contradicted → uncertain, unread → unverified.
    const verification = record.context?.verification;
    const delivery =
      verification?.matched === true
        ? 'delivered_verified'
        : verification?.matched === false
          ? 'delivery_uncertain'
          : 'delivered_unverified';
    return stampOutcome(record, { disposition: dispositionFor(delivery) });
  }
  return result;
}

const STALE_TARGET_OUTCOME: ComputerInteractionOutcome = {
  code: 'STALE_TARGET',
  disposition: dispositionFor('not_delivered'),
  recovery: {
    strategy: 're_observe_then_retry',
    retryable: true,
    requires_fresh_observation: true,
  },
};

function classifyInteractionError(error: unknown, actionType: string): ComputerInteractionOutcome {
  const record = error as { code?: string; message?: string };
  const message = typeof record?.message === 'string' ? record.message : String(error);
  const code = typeof record?.code === 'string' ? record.code : undefined;

  if (code === 'MARK_STALE') {
    return {
      code: 'MARK_STALE',
      disposition: dispositionFor('not_delivered'),
      recovery: {
        strategy: 're_observe_then_retry',
        retryable: true,
        requires_fresh_observation: true,
      },
    };
  }
  if (code === 'MARK_INVALID') {
    return { code: 'MARK_INVALID', disposition: dispositionFor('not_delivered') };
  }
  if (message.startsWith('[OP_PREFLIGHT_') || message.includes('[SAFETY_LIMIT]')) {
    return { code: 'POLICY_DENIED', disposition: dispositionFor('not_delivered') };
  }
  // DESK-03: the handle failed to open (missing/expired/out-of-scope) before
  // any keystroke was sent, so nothing was delivered.
  // DESK-04: a missing/expired/out-of-scope login lease is refused before typing.
  if (message.startsWith('[SEALED_MATERIAL_') || message.startsWith('[DESKTOP_LOGIN_LEASE_')) {
    return { code: 'POLICY_DENIED', disposition: dispositionFor('not_delivered') };
  }
  if (/not editable/i.test(message)) {
    return { code: 'ACTION_NOT_SUPPORTED', disposition: dispositionFor('not_delivered') };
  }
  if (/guard failed/i.test(message)) return STALE_TARGET_OUTCOME;
  // Native bridge errors are already stable snake_case codes (same convention
  // as MARK_*): pass them through rather than flattening to ACTION_FAILED.
  if (/^[a-z]+_(accessibility|screen_recording)_(denied|unavailable)$/.test(message)) {
    return {
      code: message,
      disposition: dispositionFor('not_delivered'),
      recovery: { strategy: 'grant_permission_then_retry', retryable: true },
    };
  }
  if (/^[a-z]+_[a-z0-9_]*_unavailable$/.test(message)) {
    return {
      code: message,
      disposition: dispositionFor('not_delivered'),
      recovery: {
        strategy: 're_observe_then_retry',
        retryable: true,
        requires_fresh_observation: true,
      },
    };
  }
  if (/^invalid_[a-z0-9_]+$/.test(message) || message.startsWith('[WINDOWS_POINTER]')) {
    return { code: 'INVALID_ARGS', disposition: dispositionFor('not_delivered') };
  }
  if (/^(native|macos|windows)_[a-z0-9_]+$/.test(message)) {
    // A native dispatch failure on a mutating op cannot prove non-delivery.
    return {
      code: message,
      disposition: dispositionFor(
        MUTATING_INTERACTION_TYPES.has(actionType) ? 'unknown' : 'not_delivered'
      ),
    };
  }
  if (/requires|required|Unsupported computer interaction/i.test(message)) {
    return { code: 'INVALID_ARGS', disposition: dispositionFor('not_delivered') };
  }
  return {
    code: 'ACTION_FAILED',
    disposition: dispositionFor(
      MUTATING_INTERACTION_TYPES.has(actionType) ? 'unknown' : 'not_delivered'
    ),
  };
}

/** Stamp the classified outcome onto a thrown Error; callers keep the throw. */
export function stampInteractionError(error: unknown, actionType: string): unknown {
  if (error instanceof Error) {
    stampOutcome(error, classifyInteractionError(error, actionType));
  }
  return error;
}
