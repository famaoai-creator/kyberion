/**
 * End-to-end simulation of Muse-operator pause → gate → resume flows.
 * Catches cross-surface holes that unit tests for a single module miss.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import { observationSatisfiesResumeCheck } from '@agent/core/contracts/human-actuation';
import { buildMeetingConsentPause } from '@agent/core/meeting/meeting-consent-pause';
import {
  buildMeetingLobbyPause,
  clearMeetingLobbyGate,
  meetingLobbyGateId,
} from '@agent/core/meeting/meeting-join-driver';
import {
  overrideSecretSideChannelRootForTests,
  takeSecretSideChannel,
  writeSecretSideChannel,
} from '@agent/core/secret/secret-side-channel';
import {
  listOpenOperatorGates,
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '@agent/core/surface/operator-gate-store';
import {
  buildTerminalSecretPromptPause,
  TerminalSecretPromptTracker,
} from '../libs/actuators/terminal-actuator/src/terminal-secret-prompt.js';
import {
  buildTccPause,
  clearGrantedDesktopTccGates,
  recheckTccPause,
} from '../libs/actuators/system-actuator/src/system-computer-outcome.js';
import { projectSurfacesReadinessView } from '../presence/displays/concierge/src/lib/surfaces-readiness-view.js';
import { shellGateNotices } from '../presence/displays/concierge/src/lib/gate-notices.js';
import {
  buildBrowserOperatorHandoffNotify,
  buildBrowserOperatorHandoffResumeCommand,
  observationSatisfiesResumeCheck as driveObservationSatisfiesResumeCheck,
} from '../libs/shared-vision/src/browser-operator-drive.js';

const GATE_ROOT = 'active/shared/tmp/vitest-muse-sim-gates';
const SIDE_ROOT = 'active/shared/tmp/vitest-muse-sim-side';

describe('muse-operator flow simulation', () => {
  beforeEach(() => {
    overrideOperatorGateRootForTests(GATE_ROOT);
    overrideSecretSideChannelRootForTests(SIDE_ROOT);
    resetOperatorGateStoreForTests();
  });

  afterEach(() => {
    resetOperatorGateStoreForTests();
    overrideOperatorGateRootForTests(null);
    overrideSecretSideChannelRootForTests(null);
    for (const root of [GATE_ROOT, SIDE_ROOT]) {
      const abs = pathResolver.rootResolve(root);
      if (safeExistsSync(abs)) safeRmSync(abs, { recursive: true, force: true });
    }
  });

  it('side-channel: wrong purpose does not burn the value (P1-1)', () => {
    const { channel_id } = writeSecretSideChannel({
      purpose: 'fill_ref',
      value: 'secret-value',
      ttl_ms: 60_000,
    });
    expect(() => takeSecretSideChannel(channel_id, 'pty_write')).toThrow(/PURPOSE/);
    expect(takeSecretSideChannel(channel_id, 'fill_ref')).toBe('secret-value');
  });

  it('resume observation: short substrings of the check never clear a pause (P1-2)', () => {
    expect(observationSatisfiesResumeCheck('p', 'passkey or MFA completed')).toBe(false);
    expect(observationSatisfiesResumeCheck('MFA', 'passkey or MFA completed')).toBe(false);
    expect(observationSatisfiesResumeCheck('done', 'passkey or MFA completed', ['done'])).toBe(
      true
    );
    // Drive wrapper shares the same exact-alias rule (P1-1 follow-up).
    expect(driveObservationSatisfiesResumeCheck('not done yet', 'captcha solved')).toBe(false);
    expect(driveObservationSatisfiesResumeCheck('done', 'captcha solved')).toBe(true);
  });

  it('captcha/MFA resume commands always advertise --verify (P1-8)', () => {
    expect(
      buildBrowserOperatorHandoffResumeCommand('BOD-sim', 'passkey or MFA completed', {
        verify: true,
      })
    ).toContain('--verify');
    expect(
      buildBrowserOperatorHandoffResumeCommand('BOD-sim', 'captcha solved', { verify: true })
    ).toContain('--verify');
    const notify = buildBrowserOperatorHandoffNotify({
      job_id: 'BOD-sim',
      status: 'awaiting_human_actuation',
      human_actuation: {
        kind: 'mfa',
        reason: 'passkey dialog',
        resume_check: 'passkey or MFA completed',
        requested_at: '2026-12-01T00:00:00.000Z',
      },
    } as never);
    expect(notify?.resume_command).toContain('--verify');
  });

  it('cross-surface pauses land in the gate ledger and Concierge can merge them (P1-5)', () => {
    buildTerminalSecretPromptPause('pty-sim', 'Password:', new Date('2026-12-01T00:00:00.000Z'));
    buildMeetingConsentPause({
      purpose: 'recording',
      missionId: 'MSN-SIM-1',
      reason: 'voice-consent.json missing',
      requestedAt: new Date('2026-12-01T00:00:01.000Z'),
    });
    buildTccPause('tcc_accessibility', new Date('2026-12-01T00:00:02.000Z'));

    const open = listOpenOperatorGates();
    expect(open.map((g) => g.id).sort()).toEqual([
      'desktop-tcc-tcc_accessibility',
      'meeting-consent-recording-MSN-SIM-1',
      'terminal-secret-prompt-pty-sim',
    ]);
    expect(open.find((g) => g.id.startsWith('terminal-'))?.cta.command).toContain(
      'pnpm terminal resume pty-sim'
    );

    const notices = shellGateNotices({
      pathname: '/',
      locale: 'en',
      me: { onboarded: true },
      crossSurfaceNotices: open,
    });
    expect(notices.map((n) => n.id)).toEqual(
      expect.arrayContaining([
        'terminal-secret-prompt-pty-sim',
        'meeting-consent-recording-MSN-SIM-1',
        'desktop-tcc-tcc_accessibility',
      ])
    );
    expect(notices.every((n) => n.cta.command || n.cta.href)).toBe(true);
  });

  it('terminal resume clears the Concierge gate (simulation-found hole)', () => {
    const tracker = new TerminalSecretPromptTracker();
    expect(tracker.observe('pty-clear', 'Password: ')?.pause_kind).toBe('secret_prompt');
    expect(listOpenOperatorGates().some((g) => g.id.includes('pty-clear'))).toBe(true);

    const outcome = tracker.resume('pty-clear', {
      observation: 'build ok\n$ ',
      sessionRunning: true,
    });
    expect(outcome.resumed).toBe(true);
    expect(listOpenOperatorGates().some((g) => g.id.includes('pty-clear'))).toBe(false);
  });

  it('TCC recheck clears the Concierge gate when permission is granted', () => {
    const pause = buildTccPause('tcc_accessibility', new Date('2026-12-01T00:00:00.000Z'));
    expect(listOpenOperatorGates().some((g) => g.id === 'desktop-tcc-tcc_accessibility')).toBe(
      true
    );
    const ok = recheckTccPause(
      pause,
      () =>
        ({
          accessibility: 'granted',
          screen_recording: 'granted',
          automation: 'granted',
        }) as never,
      new Date('2026-12-01T00:05:00.000Z')
    );
    expect(ok.satisfied).toBe(true);
    expect(listOpenOperatorGates().some((g) => g.id === 'desktop-tcc-tcc_accessibility')).toBe(
      false
    );
  });

  it('permissions doctor / probe clear retires desktop-tcc banners (P1-2)', () => {
    buildTccPause('tcc_accessibility', new Date('2026-12-01T00:00:00.000Z'));
    buildTccPause('tcc_screen_recording', new Date('2026-12-01T00:00:01.000Z'));
    expect(
      listOpenOperatorGates()
        .map((g) => g.id)
        .sort()
    ).toEqual(['desktop-tcc-tcc_accessibility', 'desktop-tcc-tcc_screen_recording']);
    const cleared = clearGrantedDesktopTccGates(
      () =>
        ({
          accessibility: 'granted',
          screen_recording: 'denied',
          automation: 'unknown',
        }) as never,
      new Date('2026-12-01T00:05:00.000Z')
    );
    expect(cleared).toEqual(['tcc_accessibility']);
    expect(listOpenOperatorGates().map((g) => g.id)).toEqual(['desktop-tcc-tcc_screen_recording']);
  });

  it('lobby_admission records and clears on the operator-gate ledger (P1-3)', () => {
    const id = meetingLobbyGateId({ platform: 'meet', displayName: 'Kyberion Notes' });
    expect(id).toBe('meeting-lobby');
    buildMeetingLobbyPause({
      platform: 'meet',
      displayName: 'Kyberion Notes',
      requestedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(listOpenOperatorGates().some((g) => g.id === id)).toBe(true);
    // status CTA may use different platform params — singleton id still clears.
    clearMeetingLobbyGate({ platform: 'auto' }, new Date('2026-12-01T00:10:00.000Z'));
    expect(listOpenOperatorGates().some((g) => g.id === id)).toBe(false);
  });

  it('surfaces doctor JSON projects next_steps for Settings (MSG-04)', () => {
    const view = projectSurfacesReadinessView({
      status: 'warn',
      checks: [],
      next_steps: ['pnpm surfaces enable --surface slack-bridge'],
      surfaces: {
        slack: {
          status: 'warn',
          checks: [
            {
              id: 'connection',
              severity: 'warn',
              summary: 'surface runtime "slack-bridge" is disabled',
              next: 'pnpm surfaces enable --surface slack-bridge',
            },
          ],
          next_steps: ['pnpm surfaces enable --surface slack-bridge'],
        },
      },
    });
    expect(view.rows[0]?.next).toBe('pnpm surfaces enable --surface slack-bridge');
    expect(view.next_steps[0]).toMatch(/surfaces enable/);
  });
});
