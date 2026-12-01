import {
  createMeetingBriefTranscript,
  postprocessMeetingBrief,
} from './meeting_brief_postprocess.js';
import { describe, expect, it } from 'vitest';
import { TraceContext } from '@agent/core';
import {
  assertMeetingParticipationRuntime,
  evaluateMeetingBootstrapGate,
  prepareMeetingTarget,
  meetingTargetFromBrief,
  resolveMeetingParticipationVoiceProfile,
  shouldResolveMeetingParticipationVoiceProfile,
  extractFirstJson,
  formatMeetingHumanActuationPause,
} from './meeting_participate.js';
import { resolveMeetingParticipationRuntimePlan } from '@agent/core';

describe('meeting_participate consent pause (MEET-01)', () => {
  it('prints the pause kind and the consent resume command', () => {
    const lines = formatMeetingHumanActuationPause({
      kind: 'recording_consent',
      reason: 'voice-consent.json missing',
      resume_check: 'voice-consent.json consent=granted',
      resume_command: 'pnpm meeting:consent grant --mission MSN-1 --operator <handle>',
      requested_at: '2026-12-01T00:00:00.000Z',
    });
    expect(lines[0]).toContain('awaiting_human_actuation: recording_consent');
    expect(lines).toContain(
      '   resume: pnpm meeting:consent grant --mission MSN-1 --operator <handle>'
    );
  });
});

describe('meeting_participate bootstrap gate', () => {
  it('bounds the private caption buffer and avoids processing empty meetings', async () => {
    const captured = createMeetingBriefTranscript();
    captured.append('  ');
    captured.append(' first caption ');
    captured.append('next caption');
    expect(captured.read()).toBe('first caption\nnext caption');
    await expect(postprocessMeetingBrief(' ')).resolves.toEqual({ status: 'no_captions' });
    captured.append('x'.repeat(256 * 1024));
    expect(() => captured.read()).toThrow('MEETING_TRANSCRIPT_LIMIT');
  });

  it('loads only an online listen-only target from a task brief', () => {
    const brief = {
      kind: 'meeting-participation-review',
      status: 'pending_operator_review',
      requested_role: 'listen_only',
      requested_transport: 'captions_first',
      requested_speaking_authority: 'none',
      meeting_url: 'https://meet.google.com/abc-defg-hij',
    };
    expect(meetingTargetFromBrief(JSON.stringify(brief))).toBe(brief.meeting_url);
    expect(() =>
      meetingTargetFromBrief(
        JSON.stringify({
          ...brief,
          meeting_url: 'http://meet.google.com/abc-defg-hij',
        })
      )
    ).toThrow('MEETING_BRIEF_URL_INVALID');
    expect(() =>
      meetingTargetFromBrief(JSON.stringify({ ...brief, requested_transport: 'realtime_voice' }))
    ).toThrow('MEETING_BRIEF_UNSUPPORTED');
    expect(() =>
      meetingTargetFromBrief(JSON.stringify({ ...brief, requested_speaking_authority: 'always' }))
    ).toThrow('MEETING_BRIEF_UNSUPPORTED');
    expect(() =>
      meetingTargetFromBrief(
        JSON.stringify({ ...brief, meeting_url: 'https://unrelated.example.test/' })
      )
    ).toThrow();
  });

  it('parses only safe JSON object responses from the reasoning backend', () => {
    expect(extractFirstJson('```json\n{"speech":"Ready","leave":false}\n```')).toEqual({
      speech: 'Ready',
      leave: false,
    });
    expect(extractFirstJson('{"speech":"Ready","leave":"true"}')).toEqual({
      speech: 'Ready',
      leave: 'true',
    });
    expect(extractFirstJson('{"speech":"Ready","__proto__":{"polluted":true}}')).toBeNull();
    expect(extractFirstJson('[]')).toBeNull();
  });

  it('records a failed gate in trace and returns not ready', async () => {
    const trace = new TraceContext('meeting_participate:MSN-TEST-001', {
      missionId: 'MSN-TEST-001',
      actuator: 'meeting-participate',
    });

    const result = await evaluateMeetingBootstrapGate('MSN-TEST-001', trace, {
      skipBootstrapCheck: false,
      loadManifest: () =>
        ({
          manifest_id: 'meeting-participation-runtime',
          version: 'test',
          capabilities: [],
        }) as any,
      readinessCheck: () => ({
        ready: false,
        manifest_id: 'meeting-participation-runtime',
        generated_at: '2026-05-08T00:00:00.000Z',
        receipt_expires_at: null,
        missing: [
          {
            capability_id: 'playwright-chromium',
            satisfied: false,
            reason: 'missing browser runtime',
          },
        ],
        receipt_age_minutes: null,
      }),
    });

    expect(result).toEqual({ ready: false, skipped: false });

    const traceDoc = trace.finalize();
    expect(traceDoc.rootSpan.children).toHaveLength(1);
    const gateSpan = traceDoc.rootSpan.children[0];
    expect(gateSpan.name).toBe('meeting_participate.bootstrap_gate');
    expect(gateSpan.status).toBe('error');
    expect(gateSpan.events.map((event) => event.name)).toContain(
      'meeting_participate.bootstrap_gate_failed'
    );
    expect(gateSpan.events.map((event) => event.name)).toContain(
      'meeting_participate.bootstrap_gate_missing'
    );
    expect(traceDoc.rootSpan.status).toBe('error');
  });

  it('records a manifest load error instead of proceeding silently', async () => {
    const trace = new TraceContext('meeting_participate:MSN-TEST-002', {
      missionId: 'MSN-TEST-002',
      actuator: 'meeting-participate',
    });

    const result = await evaluateMeetingBootstrapGate('MSN-TEST-002', trace, {
      skipBootstrapCheck: false,
      loadManifest: () => {
        throw new Error('manifest missing');
      },
    });

    expect(result).toEqual({ ready: false, skipped: false });

    const traceDoc = trace.finalize();
    const gateSpan = traceDoc.rootSpan.children[0];
    expect(gateSpan.status).toBe('error');
    expect(gateSpan.events.map((event) => event.name)).toContain(
      'meeting_participate.bootstrap_gate_error'
    );
    expect(traceDoc.rootSpan.status).toBe('error');
  });

  it('rejects unsupported meeting hosts before coordinator execution', () => {
    expect(() =>
      prepareMeetingTarget({
        url: 'https://example.com/meeting',
        platform: 'auto',
      } as any)
    ).toThrow(/unsupported meeting URL/i);
  });

  it('fails closed when realtime voice is requested without real bridges', () => {
    const plan = resolveMeetingParticipationRuntimePlan({ transport_mode: 'realtime_voice' });

    expect(() =>
      assertMeetingParticipationRuntime({
        runtimePlan: plan,
        bus: { bus_id: 'stub' },
        busProbe: { available: true },
        stt: { bridge_id: 'stub' },
        tts: { bridge_id: 'stub' },
      })
    ).toThrow(/requires a real audio bus/);
  });

  it('allows dry-run plans to proceed with stubbed runtime pieces', () => {
    const plan = resolveMeetingParticipationRuntimePlan({
      transport_mode: 'realtime_voice',
      dry_run: true,
    });

    expect(() =>
      assertMeetingParticipationRuntime({
        runtimePlan: plan,
        bus: { bus_id: 'stub' },
        busProbe: { available: false, reason: 'not installed' },
        stt: { bridge_id: 'stub' },
        tts: { bridge_id: 'stub' },
      })
    ).not.toThrow();
  });

  it('resolves the registry default voice profile when none is provided', () => {
    const profile = resolveMeetingParticipationVoiceProfile({
      registry: {
        version: 'test',
        default_profile_id: 'operator-ja-default',
        profiles: [
          {
            profile_id: 'operator-ja-default',
            display_name: 'Operator Japanese Default',
            tier: 'public',
            languages: ['ja'],
            default_engine_id: 'local_say',
            status: 'active',
          },
        ],
      },
    });

    expect(profile.profile_id).toBe('operator-ja-default');
  });

  it('does not require voice profile registry resolution for transcribe-only runs', () => {
    const transcribeFirst = resolveMeetingParticipationRuntimePlan({
      transport_mode: 'transcribe_first',
    });
    const realtimeVoice = resolveMeetingParticipationRuntimePlan({
      transport_mode: 'realtime_voice',
    });

    expect(shouldResolveMeetingParticipationVoiceProfile({ runtimePlan: transcribeFirst })).toBe(
      false
    );
    expect(
      shouldResolveMeetingParticipationVoiceProfile({
        runtimePlan: transcribeFirst,
        voiceProfileId: 'operator-ja-default',
      })
    ).toBe(true);
    expect(shouldResolveMeetingParticipationVoiceProfile({ runtimePlan: realtimeVoice })).toBe(
      true
    );
  });

  it('rejects an explicit voice profile that is missing from the registry', () => {
    expect(() =>
      resolveMeetingParticipationVoiceProfile({
        voiceProfileId: 'operator-default-v1',
        registry: {
          version: 'test',
          default_profile_id: 'operator-ja-default',
          profiles: [
            {
              profile_id: 'operator-ja-default',
              display_name: 'Operator Japanese Default',
              tier: 'public',
              languages: ['ja'],
              default_engine_id: 'local_say',
              status: 'active',
            },
          ],
        },
      })
    ).toThrow(/not present in the active registry\.$/);
  });
});
