import { describe, expect, it } from 'vitest';
import {
  createHumanActuationPause,
  HUMAN_ACTUATION_STATUS,
  isHumanActuationExpired,
  observationSatisfiesResumeCheck,
  resumeHumanActuationPause,
} from './human-actuation.js';

describe('human-actuation contract (XC-01)', () => {
  it('exposes the shared pause status token', () => {
    expect(HUMAN_ACTUATION_STATUS).toBe('awaiting_human_actuation');
  });

  it('creates a pause with kind, resume_check, and optional TTL expiry', () => {
    const pause = createHumanActuationPause({
      kind: 'mfa',
      reason: 'WebAuthn dialog open',
      resume_check: 'passkey or MFA completed',
      resume_command: 'pnpm kyberion browser delegate handoff resume BOD-1 --observation done',
      requested_at: new Date('2026-12-01T00:00:00.000Z'),
      ttl_ms: 60_000,
    });
    expect(pause.kind).toBe('mfa');
    expect(pause.requested_at).toBe('2026-12-01T00:00:00.000Z');
    expect(pause.expires_at).toBe('2026-12-01T00:01:00.000Z');
    expect(pause.resume_command).toContain('handoff resume');
  });

  it('detects expiry and ignores missing expires_at', () => {
    const open = createHumanActuationPause({
      kind: 'captcha',
      reason: 'CAPTCHA',
      resume_check: 'captcha cleared',
      requested_at: '2026-12-01T00:00:00.000Z',
    });
    expect(isHumanActuationExpired(open, new Date('2026-12-01T01:00:00.000Z'))).toBe(false);

    const timed = createHumanActuationPause({
      kind: 'host_permission',
      reason: 'need host permission',
      resume_check: 'origin granted',
      requested_at: '2026-12-01T00:00:00.000Z',
      ttl_ms: 1_000,
    });
    expect(isHumanActuationExpired(timed, new Date('2026-12-01T00:00:00.500Z'))).toBe(false);
    expect(isHumanActuationExpired(timed, new Date('2026-12-01T00:00:01.000Z'))).toBe(true);
  });

  it('matches resume observations with aliases', () => {
    expect(
      observationSatisfiesResumeCheck('passkey or MFA completed', 'passkey or MFA completed')
    ).toBe(true);
    expect(
      observationSatisfiesResumeCheck('done', 'passkey or MFA completed', ['done', 'パスキー完了'])
    ).toBe(true);
    expect(observationSatisfiesResumeCheck('still blocked', 'captcha cleared', ['done'])).toBe(
      false
    );
    // Short observations that are only a substring of the check must not clear it.
    expect(observationSatisfiesResumeCheck('p', 'passkey or MFA completed')).toBe(false);
    expect(observationSatisfiesResumeCheck('MFA', 'passkey or MFA completed')).toBe(false);
    // Short aliases must be exact — "not done yet" must not clear via alias "done".
    expect(
      observationSatisfiesResumeCheck('not done yet', 'captcha solved', ['done', 'solved'])
    ).toBe(false);
    // Multi-word aliases may appear inside a longer operator note.
    expect(
      observationSatisfiesResumeCheck('captcha completed already', 'captcha solved', [
        'captcha completed',
      ])
    ).toBe(true);
  });

  it('resumes without mutating the original pause', () => {
    const pause = createHumanActuationPause({
      kind: 'voice_consent',
      reason: 'mission voice consent missing',
      resume_check: 'voice consent granted',
      requested_at: '2026-12-01T00:00:00.000Z',
    });
    const resumed = resumeHumanActuationPause(
      pause,
      'voice consent granted',
      new Date('2026-12-01T00:05:00.000Z')
    );
    expect(pause.resumed_at).toBeUndefined();
    expect(resumed.resumed_at).toBe('2026-12-01T00:05:00.000Z');
    expect(resumed.observation).toBe('voice consent granted');
  });
});
