import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EnergyVad,
  MeetingParticipationCoordinator,
  checkMeetingParticipationConsent,
  TraceContext,
  finalizeAndPersist,
  StubAudioBus,
  StubMeetingJoinDriver,
  StubStreamingSpeechToTextBridge,
  StubStreamingTextToSpeechBridge,
  type AudioFormat,
  type ConversationAgent,
  type MeetingJoinDriver,
  type MeetingTarget,
  type TranscriptChunk,
  MediaEventBuffer,
  pathResolver,
  safeMkdir,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
  withExecutionContext,
} from '../index.js';

const ROOT = pathResolver.rootDir();
const CONSENT_MISSION = 'MSN-MTG-CONSENT-TEST';
const CONSENT_MISSION_DIR = path.join(ROOT, 'active/missions/confidential', CONSENT_MISSION);
const FORMAT: AudioFormat = {
  encoding: 'pcm_s16le',
  sample_rate_hz: 16000,
  channels: 1,
};

function makeChunk(byteLength = 320): { format: AudioFormat; payload: Uint8Array; ts_ms: number } {
  return {
    format: FORMAT,
    payload: new Uint8Array(byteLength),
    ts_ms: 0,
  };
}

function writeVoiceConsent(record: Record<string, unknown>): void {
  const evidenceDir = path.join(CONSENT_MISSION_DIR, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(
    path.join(CONSENT_MISSION_DIR, 'mission-state.json'),
    JSON.stringify({
      mission_id: CONSENT_MISSION,
      tier: 'confidential',
      org_role: 'ecosystem_architect',
    })
  );
  fs.writeFileSync(path.join(evidenceDir, 'voice-consent.json'), JSON.stringify(record));
}

describe('MeetingParticipationCoordinator (stub end-to-end)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(CONSENT_MISSION_DIR, { recursive: true, force: true });
  });

  it('joins, hears 3 stub utterances, replies once each, leaves cleanly', async () => {
    // Do not rely on an earlier suite having created the scratch root.
    fs.mkdirSync(path.join(ROOT, 'active/shared/tmp'), { recursive: true });
    const traceDir = fs.mkdtempSync(path.join(ROOT, 'active/shared/tmp/kyberion-meeting-trace-'));
    const bus = new StubAudioBus();
    const driver = new StubMeetingJoinDriver();
    const stt = new StubStreamingSpeechToTextBridge(1); // one final per chunk
    const tts = new StubStreamingTextToSpeechBridge();
    const vad = new EnergyVad();
    const trace = new TraceContext('meeting_participation:test', { missionId: 'MSN-TEST-1' });

    const heard: TranscriptChunk[] = [];
    const mediaEvents: string[] = [];
    const agent: ConversationAgent = {
      async onUtterance(utt) {
        heard.push(utt);
        if (heard.length >= 3) return { speech: 'final reply', leave: true };
        return { speech: `replying to ${utt.text}` };
      },
    };

    const coordinator = new MeetingParticipationCoordinator({
      driver,
      bus,
      stt,
      tts,
      vad,
      agent,
      trace,
    });

    // Inject participant audio up front. Self-looped TTS is suppressed by the
    // coordinator, so the fixture must provide enough independent input turns.
    for (let i = 0; i < 11; i++) bus.injectInbound(makeChunk());

    const target: MeetingTarget = {
      url: 'https://meet.google.com/test-test-test',
      platform: 'meet',
      display_name: 'Kyberion',
    };

    const report = await coordinator.run(target, {
      max_minutes: 1,
      voice_profile_id: 'operator-default-v1',
      audio_format: FORMAT,
      post_playback_drain_ms: 0,
      media_event_buffer_factory: (sessionId) => {
        const buffer = new MediaEventBuffer(sessionId, 32);
        buffer.subscribe((event) => mediaEvents.push(event.type));
        return buffer;
      },
    });

    expect(heard.length).toBeGreaterThanOrEqual(3);
    expect(report.utterances_received).toBeGreaterThanOrEqual(3);
    expect(report.utterances_spoken).toBeGreaterThanOrEqual(1);
    expect(report.session_id).toMatch(/^stub-/);
    expect(report.left_at).toBeDefined();
    expect(mediaEvents[0]).toBe('session_started');
    expect(mediaEvents).toContain('transcript_final');
    expect(mediaEvents).toContain('assistant_text_delta');
    expect(mediaEvents.at(-1)).toBe('session_ended');

    const persisted = finalizeAndPersist(trace, { dir: traceDir });
    const persistedText = fs.readFileSync(persisted.path, 'utf8');
    expect(persistedText).toContain('meeting_participation.run');
    expect(persistedText).toContain('meeting_participation.spoke');
    fs.rmSync(traceDir, { recursive: true, force: true });
  });

  it('hands the live session to onSession right after join', async () => {
    const bus = new StubAudioBus();
    const driver = new StubMeetingJoinDriver();
    const stt = new StubStreamingSpeechToTextBridge(1);
    const tts = new StubStreamingTextToSpeechBridge();
    const vad = new EnergyVad();
    const trace = new TraceContext('meeting_participation:test', { missionId: 'MSN-TEST-1' });

    const seen: string[] = [];
    const coordinator = new MeetingParticipationCoordinator({
      driver,
      bus,
      stt,
      tts,
      vad,
      agent: {
        async onUtterance() {
          return { leave: true };
        },
      },
      trace,
    });

    for (let i = 0; i < 11; i++) bus.injectInbound(makeChunk());

    const report = await coordinator.run(
      {
        url: 'https://meet.google.com/test-test-test',
        platform: 'meet',
        display_name: 'Kyberion',
      },
      {
        max_minutes: 1,
        voice_profile_id: 'operator-default-v1',
        audio_format: FORMAT,
        post_playback_drain_ms: 0,
        onSession: (session) => {
          seen.push(session.state.session_id);
        },
      }
    );

    expect(seen).toEqual([report.session_id]);
  });

  it('captions mode consumes the driver transcript stream and replies over chat', async () => {
    const bus = new StubAudioBus();
    const stub = new StubMeetingJoinDriver();
    const stt = new StubStreamingSpeechToTextBridge(1);
    const tts = new StubStreamingTextToSpeechBridge();
    const vad = new EnergyVad();
    const chats: string[] = [];
    const captions: TranscriptChunk[] = [
      {
        utterance_id: 'cap-1',
        is_final: true,
        text: 'first caption',
        emitted_at: new Date().toISOString(),
      },
      { utterance_id: 'tick-1', is_final: false, text: '', emitted_at: new Date().toISOString() },
      {
        utterance_id: 'cap-2',
        is_final: true,
        text: 'second caption',
        emitted_at: new Date().toISOString(),
      },
    ];
    const driver: MeetingJoinDriver = {
      driver_id: 'stub-captions',
      supported_platforms: ['teams', 'auto'],
      probe: async () => ({ available: true }),
      join: async (target, joinBus) => {
        const session = await stub.join(target, joinBus);
        return {
          ...session,
          chat: async (text: string) => {
            chats.push(text);
          },
          async *transcriptInput(): AsyncIterable<TranscriptChunk> {
            for (const caption of captions) yield caption;
          },
        };
      },
    };

    const heard: TranscriptChunk[] = [];
    const agent: ConversationAgent = {
      async onUtterance(utt) {
        heard.push(utt);
        if (heard.length >= 2) return { speech: 'noted in chat', leave: true };
        return { speech: `chat reply to ${utt.text}` };
      },
    };
    const trace = new TraceContext('meeting_participation:test', { missionId: 'MSN-TEST-CAP' });

    const report = await new MeetingParticipationCoordinator({
      driver,
      bus,
      stt,
      tts,
      vad,
      agent,
      trace,
    }).run(
      { url: 'https://teams.microsoft.com/l/meetup-join/test', platform: 'teams' },
      {
        max_minutes: 1,
        voice_profile_id: '',
        audio_format: FORMAT,
        transcript_source: 'driver_captions',
      }
    );

    // Non-final heartbeat chunks are skipped; only the two captions count.
    // leave=true wins over speech (existing coordinator semantics), so the
    // final reply is not delivered.
    expect(heard.map((u) => u.text)).toEqual(['first caption', 'second caption']);
    expect(chats).toEqual(['chat reply to first caption']);
    expect(report.utterances_received).toBe(2);
    expect(report.utterances_spoken).toBe(1);
  });

  it('fails closed when captions mode is requested but the driver lacks transcriptInput', async () => {
    const bus = new StubAudioBus();
    const driver = new StubMeetingJoinDriver();
    const agent: ConversationAgent = {
      async onUtterance() {
        return {};
      },
    };
    await expect(
      new MeetingParticipationCoordinator({
        driver,
        bus,
        stt: new StubStreamingSpeechToTextBridge(1),
        tts: new StubStreamingTextToSpeechBridge(),
        vad: new EnergyVad(),
        agent,
      }).run(
        { url: 'https://teams.microsoft.com/l/meetup-join/test', platform: 'teams' },
        {
          max_minutes: 1,
          voice_profile_id: '',
          audio_format: FORMAT,
          transcript_source: 'driver_captions',
        }
      )
    ).rejects.toThrow(/transcriptInput/);
  });

  it('agent.leave=true on first utterance ends the session immediately', async () => {
    const bus = new StubAudioBus();
    const driver = new StubMeetingJoinDriver();
    const stt = new StubStreamingSpeechToTextBridge(1);
    const tts = new StubStreamingTextToSpeechBridge();
    const vad = new EnergyVad();

    const agent: ConversationAgent = {
      async onUtterance() {
        return { leave: true };
      },
    };
    const trace = new TraceContext('meeting_participation:test', { missionId: 'MSN-TEST-2' });

    // One external turn plus one later turn that tells the agent to leave;
    // the assistant's own looped TTS is intentionally suppressed.
    bus.injectInbound(makeChunk());
    bus.injectInbound(makeChunk());
    bus.injectInbound(makeChunk());
    const target: MeetingTarget = {
      url: 'https://meet.google.com/test-test-test',
      platform: 'meet',
    };
    const report = await new MeetingParticipationCoordinator({
      driver,
      bus,
      stt,
      tts,
      vad,
      agent,
      trace,
    }).run(target, {
      max_minutes: 1,
      voice_profile_id: 'operator-default-v1',
      audio_format: FORMAT,
    });
    expect(report.utterances_spoken).toBe(0);
    expect(report.utterances_received).toBeGreaterThanOrEqual(1);
    const summary = trace.summary();
    expect(summary.spans).toBeGreaterThanOrEqual(2);
  });

  it('pauses for the operator (not denied) before opening the audio bus when mission consent is missing', async () => {
    fs.mkdirSync(path.join(CONSENT_MISSION_DIR, 'evidence'), { recursive: true });
    fs.writeFileSync(
      path.join(CONSENT_MISSION_DIR, 'mission-state.json'),
      JSON.stringify({
        mission_id: CONSENT_MISSION,
        tier: 'confidential',
        org_role: 'ecosystem_architect',
      })
    );
    const bus = new StubAudioBus();
    const openSpy = vi.spyOn(bus, 'open');
    const agent: ConversationAgent = {
      async onUtterance() {
        return { speech: 'should not run' };
      },
    };
    const trace = new TraceContext('meeting_participation:consent-missing', {
      missionId: CONSENT_MISSION,
    });

    await expect(
      new MeetingParticipationCoordinator({
        driver: new StubMeetingJoinDriver(),
        bus,
        stt: new StubStreamingSpeechToTextBridge(1),
        tts: new StubStreamingTextToSpeechBridge(),
        vad: new EnergyVad(),
        agent,
        trace,
      }).run(
        {
          url: 'https://meet.google.com/test-test-test',
          platform: 'meet',
        },
        {
          mission_id: CONSENT_MISSION,
          max_minutes: 1,
          voice_profile_id: 'operator-default-v1',
          audio_format: FORMAT,
        }
      )
    ).rejects.toMatchObject({
      name: 'MeetingHumanActuationRequired',
      status: 'awaiting_human_actuation',
      message: expect.stringMatching(/voice-consent\.json missing/),
      pause: {
        kind: 'recording_consent',
        resume_command: `pnpm meeting:consent grant --mission ${CONSENT_MISSION} --operator <handle>`,
      },
    });

    expect(openSpy).not.toHaveBeenCalled();
    const traced = JSON.stringify(trace.finalize());
    expect(traced).toContain('meeting_participation.recording_awaiting_human_actuation');
    expect(traced).not.toContain('meeting_participation.recording_denied');
  });

  it('keeps a revoked recording consent a true denial, not a pause', async () => {
    writeVoiceConsent({
      consent: 'revoked',
      mission_id: CONSENT_MISSION,
      operator_handle: 'operator',
    });
    const bus = new StubAudioBus();
    const openSpy = vi.spyOn(bus, 'open');
    const run = new MeetingParticipationCoordinator({
      driver: new StubMeetingJoinDriver(),
      bus,
      stt: new StubStreamingSpeechToTextBridge(1),
      tts: new StubStreamingTextToSpeechBridge(),
      vad: new EnergyVad(),
      agent: { onUtterance: async () => ({}) },
    }).run(
      { url: 'https://meet.google.com/test-test-test', platform: 'meet' },
      {
        mission_id: CONSENT_MISSION,
        max_minutes: 1,
        voice_profile_id: 'operator-default-v1',
        audio_format: FORMAT,
      }
    );
    const error = await run.then(
      () => undefined,
      (err: unknown) => err
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe('MeetingHumanActuationRequired');
    expect((error as Error).message).toMatch(/consent != 'granted'/);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('pauses with a voice_consent resume command when voice consent is missing before speech', () => {
    fs.mkdirSync(path.join(CONSENT_MISSION_DIR, 'evidence'), { recursive: true });
    fs.writeFileSync(
      path.join(CONSENT_MISSION_DIR, 'mission-state.json'),
      JSON.stringify({
        mission_id: CONSENT_MISSION,
        tier: 'confidential',
        org_role: 'ecosystem_architect',
      })
    );
    const result = checkMeetingParticipationConsent({
      mission_id: CONSENT_MISSION,
      purpose: 'voice',
    });
    expect(result.allowed).toBe(false);
    expect(result.pause).toMatchObject({
      kind: 'voice_consent',
      resume_command: `pnpm meeting:consent grant --mission ${CONSENT_MISSION} --operator <handle>`,
    });
    // No mission at all is a configuration denial, never a pause.
    const noMission = checkMeetingParticipationConsent({ purpose: 'voice' });
    expect(noMission.allowed).toBe(false);
    expect(noMission.pause).toBeUndefined();
  });

  it('fails closed before reading consent through an invalid mission id or symlinked evidence dir', () => {
    const invalid = checkMeetingParticipationConsent({
      mission_id: '../outside',
      purpose: 'recording',
    });
    expect(invalid.allowed).toBe(false);
    expect(invalid.reason).toMatch(/mission evidence path rejected/);

    const outsideDir = path.join(ROOT, 'active/shared/tmp/meeting-consent-outside');
    const evidenceDir = path.join(CONSENT_MISSION_DIR, 'evidence');
    withExecutionContext('mission_controller', () => {
      safeMkdir(CONSENT_MISSION_DIR, { recursive: true });
      safeMkdir(outsideDir, { recursive: true });
      safeWriteFile(
        path.join(CONSENT_MISSION_DIR, 'mission-state.json'),
        JSON.stringify({
          mission_id: CONSENT_MISSION,
          tier: 'confidential',
          org_role: 'ecosystem_architect',
        })
      );
      safeSymlinkSync(outsideDir, evidenceDir, 'dir');
      const result = checkMeetingParticipationConsent({
        mission_id: CONSENT_MISSION,
        purpose: 'recording',
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/voice-consent path rejected/);
      safeRmSync(outsideDir);
    });
  });

  it('re-checks voice consent before TTS speech', async () => {
    writeVoiceConsent({
      consent: 'revoked',
      mission_id: CONSENT_MISSION,
      operator_handle: 'operator',
    });
    const bus = new StubAudioBus();
    const tts = new StubStreamingTextToSpeechBridge();
    const ttsSpy = vi.spyOn(tts, 'synthesizeStream');
    const agent: ConversationAgent = {
      async onUtterance() {
        return { speech: 'blocked speech' };
      },
    };
    const trace = new TraceContext('meeting_participation:voice-denied', {
      missionId: CONSENT_MISSION,
    });
    bus.injectInbound(makeChunk());

    await expect(
      new MeetingParticipationCoordinator({
        driver: new StubMeetingJoinDriver(),
        bus,
        stt: new StubStreamingSpeechToTextBridge(1),
        tts,
        vad: new EnergyVad(),
        agent,
        trace,
      }).run(
        {
          url: 'https://meet.google.com/test-test-test',
          platform: 'meet',
        },
        {
          mission_id: CONSENT_MISSION,
          require_recording_consent: false,
          require_voice_consent: true,
          max_minutes: 1,
          voice_profile_id: 'operator-default-v1',
          audio_format: FORMAT,
        }
      )
    ).rejects.toThrow(/consent != 'granted'/);

    expect(ttsSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(trace.finalize())).toContain('meeting_participation.speak_denied');
  });

  it('fails closed when consent contains fields outside the persisted schema', () => {
    writeVoiceConsent({
      consent: 'granted',
      mission_id: CONSENT_MISSION,
      operator_handle: 'operator',
      unexpected: true,
    });

    const result = checkMeetingParticipationConsent({
      mission_id: CONSENT_MISSION,
      purpose: 'recording',
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/malformed/);
  });

  it('allows capture and speech when mission consent is granted', async () => {
    writeVoiceConsent({
      consent: 'granted',
      mission_id: CONSENT_MISSION,
      operator_handle: 'operator',
      expires_at: '2999-01-01T00:00:00.000Z',
    });
    const bus = new StubAudioBus();
    let heard = 0;
    const agent: ConversationAgent = {
      async onUtterance() {
        heard += 1;
        return heard === 1 ? { speech: 'approved reply' } : { leave: true };
      },
    };
    bus.injectInbound(makeChunk());

    const report = await new MeetingParticipationCoordinator({
      driver: new StubMeetingJoinDriver(),
      bus,
      stt: new StubStreamingSpeechToTextBridge(1),
      tts: new StubStreamingTextToSpeechBridge(),
      vad: new EnergyVad(),
      agent,
      trace: new TraceContext('meeting_participation:consent-granted', {
        missionId: CONSENT_MISSION,
      }),
    }).run(
      {
        url: 'https://meet.google.com/test-test-test',
        platform: 'meet',
      },
      {
        mission_id: CONSENT_MISSION,
        max_minutes: 1,
        voice_profile_id: 'operator-default-v1',
        audio_format: FORMAT,
        post_playback_drain_ms: 0,
      }
    );

    expect(report.utterances_spoken).toBe(1);
  });
});

describe('EnergyVad', () => {
  it('declares an endpoint after enough silence following speech', () => {
    // Each chunk is 320 bytes = 160 PCM_S16LE samples @ 16 kHz = 10 ms.
    // endpoint_ms=30 → 3 silence chunks needed after speech to endpoint.
    const vad = new EnergyVad({ rms_threshold: 100, endpoint_ms: 30 });

    const speech = new Uint8Array(320);
    new DataView(speech.buffer).setInt16(0, 8000, true);
    const speechChunk = { format: FORMAT, payload: speech, ts_ms: 0 };
    const silenceChunk = { format: FORMAT, payload: new Uint8Array(320), ts_ms: 100 };

    const s1 = vad.ingest(speechChunk);
    expect(s1.speaking).toBe(true);
    vad.ingest(silenceChunk); // 10ms silence
    vad.ingest(silenceChunk); // 20ms silence
    const s4 = vad.ingest(silenceChunk); // 30ms silence — endpoint
    expect(s4.endpoint).toBe(true);
  });

  it('does not endpoint without prior speech', () => {
    const vad = new EnergyVad({ rms_threshold: 100, endpoint_ms: 30 });
    const silenceChunk = { format: FORMAT, payload: new Uint8Array(320), ts_ms: 0 };
    const s1 = vad.ingest(silenceChunk);
    const s2 = vad.ingest(silenceChunk);
    const s3 = vad.ingest(silenceChunk);
    expect(s1.endpoint).toBe(false);
    expect(s2.endpoint).toBe(false);
    expect(s3.endpoint).toBe(false);
  });
});
