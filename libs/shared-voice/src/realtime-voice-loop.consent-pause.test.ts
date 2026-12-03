import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ check: vi.fn() }));

vi.mock('@agent/core/meeting/meeting-participation-coordinator', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@agent/core/meeting/meeting-participation-coordinator')
  >()),
  checkMeetingParticipationConsent: mocks.check,
}));

import { startRealtimeVoiceLoop } from './realtime-voice-loop.js';

const PAUSE = {
  kind: 'recording_consent' as const,
  reason: 'voice-consent.json missing',
  resume_check: 'voice-consent.json consent=granted',
  resume_command: 'pnpm meeting:consent grant --mission MSN-VOICE-1 --operator <handle>',
  requested_at: '2026-12-01T00:00:00.000Z',
};

function loopOptions() {
  return {
    recordingDir: 'active/shared/tmp/realtime-voice-loop-consent-pause',
    consent: { missionId: 'MSN-VOICE-1' },
    mic: { command: [process.execPath, '-e', ''], sampleRateHz: 16000, chunkMs: 100 },
    transcribe: async () => '',
    reply: async () => '',
    synthesizeSegment: async () => '/tmp/never.wav',
  };
}

describe('realtime voice loop consent (VOICE-01)', () => {
  beforeEach(() => mocks.check.mockReset());

  it('pauses with the resume command when recording consent is simply not granted yet', async () => {
    mocks.check.mockReturnValue({ allowed: false, reason: PAUSE.reason, pause: PAUSE });
    await expect(startRealtimeVoiceLoop(loopOptions())).rejects.toMatchObject({
      name: 'MeetingHumanActuationRequired',
      status: 'awaiting_human_actuation',
      message: expect.stringContaining('recording consent missing'),
      pause: { kind: 'recording_consent', resume_command: PAUSE.resume_command },
    });
  });

  it('keeps a true consent denial a plain error', async () => {
    mocks.check.mockReturnValue({ allowed: false, reason: "consent != 'granted'" });
    const error = await startRealtimeVoiceLoop(loopOptions()).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('Error');
    expect((error as Error).message).toMatch(/recording consent missing/);
  });
});
