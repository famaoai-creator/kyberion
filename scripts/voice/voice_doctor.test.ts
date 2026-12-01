import { describe, expect, it } from 'vitest';
import { readinessExitCode } from '@agent/core/contracts/readiness-report';
import {
  collectVoiceDoctorReport,
  formatVoiceDoctorReport,
  type VoiceDoctorDeps,
} from './voice_doctor.js';

const READY_ROW = { toolId: 'mlx_audio' as const, status: 'ready' as const, detail: 'ok' };
const MISSING_ROW = {
  toolId: 'kokoro_tts' as const,
  status: 'needs_install' as const,
  detail: 'not installed',
};

const PAUSE = {
  kind: 'voice_consent' as const,
  reason: 'voice-consent.json missing at x',
  resume_check: 'voice-consent.json consent=granted',
  resume_command: 'pnpm meeting:consent grant --mission MSN-VOICE-1 --operator <handle>',
  requested_at: '2026-12-01T00:00:00.000Z',
};

function deps(overrides: VoiceDoctorDeps = {}): VoiceDoctorDeps {
  return {
    platform: 'darwin',
    missionId: 'MSN-VOICE-1',
    runtimeRows: async () => [READY_ROW],
    voiceProfileCount: () => 1,
    microphone: () => ({ microphone: 'granted', host_app: 'Terminal' }),
    consent: () => ({ allowed: true }),
    ...overrides,
  };
}

function severityOf(report: Awaited<ReturnType<typeof collectVoiceDoctorReport>>, id: string) {
  return report.checks.find((check) => check.id === id)?.severity;
}

describe('voice doctor (VOICE-02)', () => {
  it('is ok when runtime, profile, microphone and consent are all ready', async () => {
    const report = await collectVoiceDoctorReport(deps());
    expect(report.status).toBe('ok');
    expect(report.next_steps).toEqual([]);
    expect(readinessExitCode(report.status)).toBe(0);
  });

  it('warns (exit 0) with the resume command when voice consent is a pause', async () => {
    const report = await collectVoiceDoctorReport(
      deps({ consent: () => ({ allowed: false, reason: PAUSE.reason, pause: PAUSE }) })
    );
    expect(severityOf(report, 'voice.consent')).toBe('warn');
    expect(report.status).toBe('warn');
    expect(report.next_steps).toContain(PAUSE.resume_command);
    expect(readinessExitCode(report.status)).toBe(0);
  });

  it('fails on a true consent denial (revoked / cross-tenant), without a resume command', async () => {
    const report = await collectVoiceDoctorReport(
      deps({
        consent: () => ({ allowed: false, reason: "consent != 'granted' (got 'revoked')" }),
      })
    );
    expect(severityOf(report, 'voice.consent')).toBe('fail');
    expect(report.status).toBe('fail');
    expect(readinessExitCode(report.status)).toBe(1);
  });

  it('warns that consent was not checked when no mission is named', async () => {
    const report = await collectVoiceDoctorReport(deps({ missionId: undefined }));
    expect(severityOf(report, 'voice.consent')).toBe('warn');
    expect(report.next_steps).toContain('pnpm kyberion voice doctor --mission <MISSION_ID>');
    expect(readinessExitCode(report.status)).toBe(0);
  });

  it('fails when no voice runtime is installed and warns when only some are missing', async () => {
    const none = await collectVoiceDoctorReport(deps({ runtimeRows: async () => [MISSING_ROW] }));
    expect(severityOf(none, 'voice.runtime')).toBe('fail');
    expect(none.next_steps).toContain('pnpm kyberion voice setup --apply');

    const some = await collectVoiceDoctorReport(
      deps({ runtimeRows: async () => [READY_ROW, MISSING_ROW] })
    );
    expect(severityOf(some, 'voice.runtime')).toBe('warn');
    expect(some.status).toBe('warn');
  });

  it('fails without a voice profile and when the runtime probe throws', async () => {
    const noProfile = await collectVoiceDoctorReport(deps({ voiceProfileCount: () => 0 }));
    expect(severityOf(noProfile, 'voice.profile')).toBe('fail');

    const broken = await collectVoiceDoctorReport(
      deps({
        runtimeRows: async () => {
          throw new Error('probe exploded');
        },
      })
    );
    expect(severityOf(broken, 'voice.runtime')).toBe('fail');
    expect(broken.checks.find((check) => check.id === 'voice.runtime')?.summary).toContain(
      'probe exploded'
    );
  });

  it('maps macOS microphone states to ok / warn and skips other platforms', async () => {
    const notDetermined = await collectVoiceDoctorReport(
      deps({ microphone: () => ({ microphone: 'not_determined' }) })
    );
    expect(severityOf(notDetermined, 'voice.microphone')).toBe('warn');
    expect(notDetermined.next_steps).toContain('pnpm kyberion permissions warmup');

    const denied = await collectVoiceDoctorReport(
      deps({ microphone: () => ({ microphone: 'denied', host_app: 'Terminal' }) })
    );
    expect(severityOf(denied, 'voice.microphone')).toBe('warn');

    const linux = await collectVoiceDoctorReport(
      deps({
        platform: 'linux',
        microphone: () => {
          throw new Error('must not probe off darwin');
        },
      })
    );
    expect(severityOf(linux, 'voice.microphone')).toBe('ok');
  });

  it('renders status, per-check severity and next steps for humans', async () => {
    const report = await collectVoiceDoctorReport(
      deps({ consent: () => ({ allowed: false, reason: PAUSE.reason, pause: PAUSE }) })
    );
    const text = formatVoiceDoctorReport(report);
    expect(text).toContain('Voice readiness: warn');
    expect(text).toContain('[warn] voice.consent');
    expect(text).toContain(`next: ${PAUSE.resume_command}`);
  });
});
