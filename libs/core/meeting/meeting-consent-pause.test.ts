import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeRmSync } from '../secure-io.js';
import { HUMAN_ACTUATION_STATUS } from '../contracts/human-actuation.js';
import {
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '../surface/operator-gate-store.js';
import {
  MeetingHumanActuationRequired,
  buildMeetingConsentPause,
  buildMeetingConsentResumeCommand,
  isMeetingHumanActuationRequired,
} from './meeting-consent-pause.js';

const GATE_ROOT = 'active/shared/tmp/vitest-meeting-consent-gates';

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

describe('meeting consent pause (MEET-01 / VOICE-01)', () => {
  it('builds a recording_consent pause with the consent grant resume command', () => {
    const pause = buildMeetingConsentPause({
      purpose: 'recording',
      missionId: 'MSN-MTG-1',
      reason: 'voice-consent.json missing',
    });
    expect(pause).toMatchObject({
      kind: 'recording_consent',
      reason: 'voice-consent.json missing',
      resume_command: 'pnpm meeting:consent grant --mission MSN-MTG-1 --operator <handle>',
    });
    expect(pause.resume_check).toContain('pnpm meeting:consent status --mission MSN-MTG-1');
    expect(Date.parse(pause.requested_at)).not.toBeNaN();
  });

  it('builds a voice_consent pause and tolerates a missing mission id', () => {
    expect(
      buildMeetingConsentPause({ purpose: 'voice', missionId: 'MSN-MTG-1', reason: 'x' }).kind
    ).toBe('voice_consent');
    expect(buildMeetingConsentResumeCommand(undefined)).toBe(
      'pnpm meeting:consent grant --mission <MISSION_ID> --operator <handle>'
    );
  });

  it('carries the pause on a typed error that is not a plain denial', () => {
    const pause = buildMeetingConsentPause({ purpose: 'voice', missionId: 'M', reason: 'r' });
    const error = new MeetingHumanActuationRequired(pause);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(HUMAN_ACTUATION_STATUS);
    expect(error.pause).toBe(pause);
    expect(error.message).toContain('awaiting human actuation');
    expect(isMeetingHumanActuationRequired(error)).toBe(true);
    expect(isMeetingHumanActuationRequired(new Error('denied'))).toBe(false);
    expect(isMeetingHumanActuationRequired(null)).toBe(false);
    // Survives a duplicated module instance (structural fallback).
    expect(
      isMeetingHumanActuationRequired({
        name: 'MeetingHumanActuationRequired',
        status: HUMAN_ACTUATION_STATUS,
      })
    ).toBe(true);
  });
});
