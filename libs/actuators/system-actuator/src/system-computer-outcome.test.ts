import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import {
  listOpenOperatorGates,
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '@agent/core/surface/operator-gate-store';
import { MarkTargetError } from '@agent/shared-perception/mark-target-resolver';
import {
  applyInteractionOutcome,
  buildTccPause,
  classifyTccDenial,
  clearGrantedDesktopTccGates,
  recheckTccPause,
  stampInteractionError,
  tccPauseFromError,
} from './system-computer-outcome.js';

const GATE_ROOT = 'active/shared/tmp/vitest-system-tcc-gates';

beforeEach(() => {
  overrideOperatorGateRootForTests(GATE_ROOT);
  resetOperatorGateStoreForTests();
});

afterEach(() => {
  resetOperatorGateStoreForTests();
  overrideOperatorGateRootForTests(null);
  const root = pathResolver.rootResolve(GATE_ROOT);
  if (safeExistsSync(root)) safeRmSync(root, { recursive: true, force: true });
});

describe('system computer_interaction outcome vocabulary', () => {
  it('marks a dispatched mutating action delivered_unverified and unsafe to repeat', () => {
    const result = applyInteractionOutcome(
      { status: 'succeeded', results: [{ op: 'mouse_click', status: 'success' }] },
      'left_click'
    ) as Record<string, unknown>;
    expect(result.disposition).toEqual({
      delivery: 'delivered_unverified',
      retry: 'unsafe',
    });
  });

  it('promotes a postcondition-verified mutating action to delivered_verified', () => {
    const result = applyInteractionOutcome(
      {
        status: 'succeeded',
        context: {
          verification: {
            kind: 'active_tab',
            expected: 'Docs',
            observed: 'Docs - Chrome',
            matched: true,
          },
        },
      },
      'activate_tab_by_title'
    ) as Record<string, unknown>;
    expect(result.disposition).toEqual({ delivery: 'delivered_verified', retry: 'unsafe' });
  });

  it('demotes a contradicted postcondition readback to delivery_uncertain', () => {
    const result = applyInteractionOutcome(
      {
        status: 'succeeded',
        context: {
          verification: {
            kind: 'frontmost_application',
            expected: 'Notes',
            observed: 'Finder',
            matched: false,
          },
        },
      },
      'activate_application'
    ) as Record<string, unknown>;
    expect(result.disposition).toEqual({ delivery: 'delivery_uncertain', retry: 'unsafe' });
  });

  it('leaves pure observation results without a disposition', () => {
    const result = applyInteractionOutcome(
      { status: 'succeeded', context: { focused_input: {} } },
      'detect_focused_input'
    ) as Record<string, unknown>;
    expect(result.disposition).toBeUndefined();
    expect(result.code).toBeUndefined();
  });

  it('maps approval-blocked results to a safe retry path through the request id', () => {
    const result = applyInteractionOutcome(
      {
        status: 'blocked',
        context: { approval_required: true, approval_request_id: 'req-1' },
      },
      'empty_trash'
    ) as Record<string, unknown>;
    expect(result.code).toBe('APPROVAL_REQUIRED');
    expect(result.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    expect(result.recovery).toMatchObject({
      strategy: 'approve_then_retry_with_request_id',
      retryable: true,
    });
  });

  it('maps tab lookup failures to ELEMENT_NOT_FOUND with safe retry', () => {
    const result = applyInteractionOutcome(
      { status: 'failed', context: { tab_activation: { matched: false } } },
      'activate_tab_by_title'
    ) as Record<string, unknown>;
    expect(result.code).toBe('ELEMENT_NOT_FOUND');
    expect(result.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
  });

  it('keeps unclassified mutating failures unknown and unsafe to retry', () => {
    const result = applyInteractionOutcome(
      { status: 'failed', results: [{ op: 'keyboard', status: 'failed' }] },
      'type'
    ) as Record<string, unknown>;
    expect(result.code).toBe('ACTION_FAILED');
    expect(result.disposition).toEqual({ delivery: 'unknown', retry: 'unknown' });
  });

  it('passes the native MARK_STALE code through with a fresh-observation recovery', () => {
    const error = stampInteractionError(
      new MarkTargetError('MARK_STALE', 'marks expired'),
      'left_click'
    ) as Record<string, unknown>;
    expect(error.code).toBe('MARK_STALE');
    expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    expect(error.recovery).toMatchObject({ requires_fresh_observation: true });
  });

  it('classifies preflight denials as POLICY_DENIED with safe retry', () => {
    const error = stampInteractionError(
      new Error('[OP_PREFLIGHT_BLOCK] test denial'),
      'left_click'
    ) as Record<string, unknown>;
    expect(error.code).toBe('POLICY_DENIED');
    expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
  });

  it('classifies a non-editable focused element as ACTION_NOT_SUPPORTED', () => {
    const error = stampInteractionError(
      new Error('Focused element is not editable (AXTextArea)'),
      'type_into_focused_input'
    ) as Record<string, unknown>;
    expect(error.code).toBe('ACTION_NOT_SUPPORTED');
  });

  it('passes a native permission denial through with a grant-permission recovery', () => {
    const error = stampInteractionError(
      new Error('macos_accessibility_denied'),
      'left_click'
    ) as Record<string, unknown>;
    expect(error.code).toBe('macos_accessibility_denied');
    expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    expect(error.recovery).toMatchObject({
      strategy: 'grant_permission_then_retry',
      retryable: true,
    });
  });

  it('passes a native unavailability through with a re-observe recovery', () => {
    const error = stampInteractionError(
      new Error('macos_focused_input_unavailable'),
      'detect_focused_input'
    ) as Record<string, unknown>;
    expect(error.code).toBe('macos_focused_input_unavailable');
    expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    expect(error.recovery).toMatchObject({ requires_fresh_observation: true });
  });

  it('maps native invalid-argument codes to INVALID_ARGS', () => {
    const error = stampInteractionError(
      new Error('invalid_mouse_coordinate'),
      'left_click'
    ) as Record<string, unknown>;
    expect(error.code).toBe('INVALID_ARGS');
  });

  it('keeps a native dispatch failure on a mutating op unproven', () => {
    const error = stampInteractionError(new Error('native_mouse_failed'), 'left_click') as Record<
      string,
      unknown
    >;
    expect(error.code).toBe('native_mouse_failed');
    expect(error.disposition).toEqual({ delivery: 'unknown', retry: 'unknown' });
  });

  it('does not overwrite an outcome a deeper layer already stamped', () => {
    const error = new MarkTargetError('MARK_STALE', 'marks expired');
    stampOutcomePreset(error);
    const stamped = stampInteractionError(error, 'left_click') as Record<string, unknown> & {
      disposition: { delivery: string };
    };
    expect(stamped.code).toBe('PRESET');
    expect(stamped.disposition.delivery).toBe('delivery_uncertain');
  });
});

function stampOutcomePreset(error: Error): void {
  (error as unknown as Record<string, unknown>).code = 'PRESET';
  (error as unknown as Record<string, unknown>).disposition = {
    delivery: 'delivery_uncertain',
    retry: 'unsafe',
  };
}

describe('DESK-01 TCC denials are human-actuation pauses', () => {
  const probe = (state: Record<string, string>) => () =>
    ({
      available: true,
      automation: 'granted',
      browser_automation: 'granted',
      accessibility: 'granted',
      screen_recording: 'granted',
      ...state,
    }) as never;

  it('converts a thrown accessibility denial into awaiting_human_actuation, not an error', () => {
    const paused = tccPauseFromError(
      new Error('macos_accessibility_denied'),
      'left_click'
    ) as Record<string, unknown>;
    expect(paused.status).toBe('awaiting_human_actuation');
    expect(paused.pause_kind).toBe('tcc_accessibility');
    expect(paused.code).toBe('TCC_ACCESSIBILITY_DENIED');
    expect(paused.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    expect(paused.recovery).toMatchObject({
      strategy: 'grant_permission_then_resume',
      retryable: true,
    });
    expect(paused.human_actuation).toMatchObject({
      kind: 'tcc_accessibility',
      resume_check: 'macos_permission:accessibility=granted',
    });
    expect(paused.human_actuation.resume_command).toContain('permissions doctor');
    expect(paused.human_actuation.resume_command).toMatch(/re-run the paused action/);
    expect(paused.results).toEqual([{ op: 'left_click', status: 'awaiting_human_actuation' }]);
  });

  it('maps native screen-recording unavailability to tcc_screen_recording', () => {
    const paused = tccPauseFromError(
      new Error('screen_recording_unavailable'),
      'detect_focused_input'
    );
    expect(paused).toMatchObject({
      status: 'awaiting_human_actuation',
      pause_kind: 'tcc_screen_recording',
      code: 'TCC_SCREEN_RECORDING_DENIED',
    });
  });

  it('keeps accessibility probe-unavailable and unrelated errors as errors', () => {
    expect(
      tccPauseFromError(new Error('macos_accessibility_unavailable'), 'left_click')
    ).toBeUndefined();
    expect(tccPauseFromError(new Error('native_mouse_failed'), 'left_click')).toBeUndefined();
    expect(classifyTccDenial({ code: 'STALE_REF' })).toBeUndefined();
  });

  it('turns an ax PERM_DENIED failed result into a pause and keeps the failure evidence', () => {
    const result = applyInteractionOutcome(
      {
        status: 'failed',
        code: 'PERM_DENIED',
        disposition: { delivery: 'not_delivered', retry: 'safe' },
        recovery: { strategy: 'grant_permissions', retryable: false },
        results: [{ op: 'ax_click', status: 'failed' }],
        context: { detail: 'accessibility denied' },
        total_steps: 1,
      },
      'ax_click'
    ) as Record<string, unknown>;
    expect(result.status).toBe('awaiting_human_actuation');
    expect(result.pause_kind).toBe('tcc_accessibility');
    expect(result.recovery).toMatchObject({
      strategy: 'grant_permission_then_resume',
      retryable: true,
    });
    expect(result.results[0].status).toBe('awaiting_human_actuation');
    expect(result.context.detail).toBe('accessibility denied');
  });

  it('discriminates PERM_DENIED by the denied surface in its message', () => {
    expect(classifyTccDenial({ code: 'PERM_DENIED', message: 'screen recording denied' })).toBe(
      'tcc_screen_recording'
    );
    expect(
      classifyTccDenial({ code: 'PERM_DENIED', message: 'AppleEvents automation denied' })
    ).toBe('tcc_automation');
  });

  it('does not pause on a non-TCC failure', () => {
    const result = applyInteractionOutcome(
      { status: 'failed', results: [{ op: 'keyboard', status: 'failed' }] },
      'type'
    ) as Record<string, unknown>;
    expect(result.status).toBe('failed');
    expect(result.human_actuation).toBeUndefined();
  });

  it('re-probes the permission: stays paused while denied, resumes once granted', () => {
    const pause = buildTccPause('tcc_screen_recording', new Date('2026-12-01T00:00:00Z'));
    expect(listOpenOperatorGates().some((g) => g.id === 'desktop-tcc-tcc_screen_recording')).toBe(
      true
    );
    const still = recheckTccPause(pause, probe({ screen_recording: 'denied' }));
    expect(still).toMatchObject({ satisfied: false, state: 'denied' });
    expect(still.pause.resumed_at).toBeUndefined();
    expect(listOpenOperatorGates().some((g) => g.id === 'desktop-tcc-tcc_screen_recording')).toBe(
      true
    );

    const ok = recheckTccPause(
      pause,
      probe({ screen_recording: 'granted' }),
      new Date('2026-12-01T00:05:00Z')
    );
    expect(ok.satisfied).toBe(true);
    expect(ok.pause.resumed_at).toBe('2026-12-01T00:05:00.000Z');
    expect(ok.pause.observation).toBe('screen_recording=granted');
    // does not mutate the original pause
    expect(pause.resumed_at).toBeUndefined();
    expect(listOpenOperatorGates().some((g) => g.id === 'desktop-tcc-tcc_screen_recording')).toBe(
      false
    );
  });

  it('never resumes on a resume_check it does not understand', () => {
    const pause = { ...buildTccPause('tcc_accessibility'), resume_check: 'something else' };
    expect(recheckTccPause(pause, probe({})).satisfied).toBe(false);
  });

  it('clearGrantedDesktopTccGates drops only grants the probe reports', () => {
    buildTccPause('tcc_accessibility', new Date('2026-12-01T00:00:00Z'));
    buildTccPause('tcc_automation', new Date('2026-12-01T00:00:01Z'));
    const cleared = clearGrantedDesktopTccGates(
      probe({
        accessibility: 'granted',
        screen_recording: 'denied',
        automation: 'denied',
      }),
      new Date('2026-12-01T00:05:00Z')
    );
    expect(cleared).toEqual(['tcc_accessibility']);
    expect(listOpenOperatorGates().map((g) => g.id)).toEqual(['desktop-tcc-tcc_automation']);
  });

  it('classifies a failed sealed-handle open as POLICY_DENIED with nothing delivered', () => {
    const error = stampInteractionError(
      new Error(
        '[SEALED_MATERIAL_SCOPE] handle SMAT-x is for target desktop:Mail, not desktop:Notes'
      ),
      'type_into_focused_input'
    ) as Record<string, unknown>;
    expect(error.code).toBe('POLICY_DENIED');
    expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
  });

  it('classifies a missing/expired login lease as POLICY_DENIED with nothing delivered (DESK-04)', () => {
    for (const message of [
      '[DESKTOP_LOGIN_LEASE_REQUIRED] handle SMAT-x is a login-role handle',
      '[DESKTOP_LOGIN_LEASE_EXPIRED] DLL-x expired at 2026-12-01T00:00:00.000Z',
      '[DESKTOP_LOGIN_LEASE_SCOPE] lease DLL-x is for Mail, not Notes',
    ]) {
      const error = stampInteractionError(new Error(message), 'type_into_focused_input') as Record<
        string,
        unknown
      >;
      expect(error.code).toBe('POLICY_DENIED');
      expect(error.disposition).toEqual({ delivery: 'not_delivered', retry: 'safe' });
    }
  });
});
