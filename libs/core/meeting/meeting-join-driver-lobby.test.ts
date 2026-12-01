import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeRmSync } from '../secure-io.js';
import {
  listOpenOperatorGates,
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '../surface/operator-gate-store.js';
import {
  buildMeetingLobbyPause,
  clearMeetingLobbyGate,
  detectMeetingLobbyWait,
  meetingLobbyGateId,
} from './meeting-join-driver.js';

const GATE_ROOT = 'active/shared/tmp/vitest-meeting-lobby-gates';

describe('meeting lobby detection (MEET-03)', () => {
  beforeEach(() => {
    overrideOperatorGateRootForTests(GATE_ROOT);
    resetOperatorGateStoreForTests();
  });

  afterEach(() => {
    resetOperatorGateStoreForTests();
    overrideOperatorGateRootForTests(null);
    const abs = pathResolver.rootResolve(GATE_ROOT);
    if (safeExistsSync(abs)) safeRmSync(abs, { recursive: true, force: true });
  });

  it.each([
    ['Asking to be let in…', 'asking_to_join'],
    ['Asking to join', 'asking_to_join'],
    ['Waiting for the host to let you in', 'waiting_for_host'],
    ['Please wait, the meeting host will let you in soon.', 'someone_will_let_you_in'],
    ['Someone will let you in soon', 'someone_will_let_you_in'],
    ['Someone in the meeting should let you in soon', 'someone_will_let_you_in'],
    ["You're in the waiting room", 'waiting_room'],
    ['ホストが入室を許可するまでお待ちください', 'ja_waiting_room'],
    ['待機室でお待ちください', 'ja_waiting_room'],
  ])('flags %j', (text, signal) => {
    expect(detectMeetingLobbyWait(text)).toEqual({ waiting: true, signal });
  });

  it.each([
    'Ask to join', // the pre-click button label
    'Join now',
    'joined and left meet',
    'You are the host of this meeting',
    '',
    undefined,
  ])('does not flag %j', (text) => {
    expect(detectMeetingLobbyWait(text).waiting).toBe(false);
  });

  it('never echoes page text', () => {
    const detection = detectMeetingLobbyWait('Someone will let you in soon — secret@example.com');
    expect(JSON.stringify(detection)).not.toContain('secret@example.com');
  });

  it('builds a lobby_admission pause with ttl and an operator CTA', () => {
    const pause = buildMeetingLobbyPause({
      platform: 'meet',
      displayName: 'Kyberion Notes',
      requestedAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(pause.kind).toBe('lobby_admission');
    expect(pause.reason).toContain('Kyberion Notes');
    expect(pause.expires_at).toBe('2026-12-02T00:15:00.000Z');
    expect(pause.resume_command).toMatch(/admit/);
    expect(meetingLobbyGateId({ platform: 'meet', displayName: 'Kyberion Notes' })).toBe(
      'meeting-lobby'
    );
    expect(listOpenOperatorGates().some((g) => g.id === 'meeting-lobby')).toBe(true);
    clearMeetingLobbyGate({ platform: 'auto' });
    expect(listOpenOperatorGates().some((g) => g.id === 'meeting-lobby')).toBe(false);
  });
});
