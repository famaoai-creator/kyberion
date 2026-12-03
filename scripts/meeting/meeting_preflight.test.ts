import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  collectDoctorReport: vi.fn(),
  loadEnvironmentManifest: vi.fn(),
  probeManifest: vi.fn(),
  safeExecResult: vi.fn(),
  safeExistsSync: vi.fn(),
  safeReaddir: vi.fn(),
  listToolRuntimeInventory: vi.fn(),
  locateManagedToolPythonBin: vi.fn(),
  getToolRuntimeStatePath: vi.fn(),
  createCoreAudioDeviceInventoryBridge: vi.fn(),
  checkSpeakConsent: vi.fn(),
  createStandardYargs: vi.fn(),
  probeMacOSNativeAutomation: vi.fn(),
  evaluateGrantReadiness: vi.fn(),
}));

vi.mock('@agent/core/macos-native-automation', () => ({
  probeMacOSNativeAutomation: mocks.probeMacOSNativeAutomation,
}));

vi.mock('@agent/core/environment-capability', () => ({
  loadEnvironmentManifest: mocks.loadEnvironmentManifest,
  probeManifest: mocks.probeManifest,
}));

vi.mock('@agent/core/environment-capability-probes', () => ({
  installCoreEnvironmentProbes: vi.fn(),
}));

vi.mock('@agent/core/tool/tool-runtime-registry', () => ({
  listToolRuntimeInventory: mocks.listToolRuntimeInventory,
  locateManagedToolPythonBin: mocks.locateManagedToolPythonBin,
  getToolRuntimeStatePath: mocks.getToolRuntimeStatePath,
}));

vi.mock('@agent/core/coreaudio-device-inventory', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createCoreAudioDeviceInventoryBridge: mocks.createCoreAudioDeviceInventoryBridge,
  };
});

vi.mock('@agent/core/secure-io', () => ({
  safeExecResult: mocks.safeExecResult,
  safeExistsSync: mocks.safeExistsSync,
  safeReaddir: mocks.safeReaddir,
}));

vi.mock('@agent/core/cli-utils', () => ({
  createStandardYargs: mocks.createStandardYargs,
}));

vi.mock('@agent/core/governance/grant-readiness', () => ({
  evaluateGrantReadiness: mocks.evaluateGrantReadiness,
}));

vi.mock('../run_doctor.js', () => ({
  collectDoctorReport: mocks.collectDoctorReport,
}));

vi.mock('../../libs/actuators/meeting-actuator/src/meeting-actuator-helpers.js', () => ({
  checkSpeakConsent: mocks.checkSpeakConsent,
}));

describe('meeting_preflight', () => {
  const exitSpy = vi
    .spyOn(process, 'exit')
    .mockImplementation(((code?: number) => undefined as never) as any);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy.mockImplementation(((code?: number) => undefined as never) as any);
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({ mission: 'MSN-MEETING-TEST', json: false })),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);
    mocks.collectDoctorReport.mockResolvedValue({
      summaries: [
        {
          manifestId: 'meeting-participation-runtime',
          counts: { must: 0, should: 0, nice: 0 },
          lines: [],
        },
      ],
      totalMissing: 0,
      scheduleLines: [],
      maintenanceLines: [],
      governanceLines: [],
      backupLines: [],
      meshDeliveryLines: [],
    });
    mocks.loadEnvironmentManifest.mockImplementation((manifestId: string) => ({
      manifest_id: manifestId,
      version: 'test',
      capabilities: [],
    }));
    mocks.probeManifest.mockImplementation(async (manifest: any) => {
      if (manifest.manifest_id === 'kyberion-toolchain') {
        return [{ capability_id: 'playwright-chromium', satisfied: true }];
      }
      if (manifest.manifest_id === 'reasoning-backend') {
        return [{ capability_id: 'reasoning-backend.any-real', satisfied: true }];
      }
      return [];
    });
    mocks.safeExecResult.mockReturnValue({
      status: 0,
      stdout: 'Audio Devices:\n  BlackHole 2ch',
      stderr: '',
    });
    mocks.createCoreAudioDeviceInventoryBridge.mockReturnValue({
      probe: vi.fn().mockResolvedValue({
        available: true,
        devices: [
          {
            uid: 'BlackHole_UID_2ch',
            display_name: 'BlackHole 2ch',
            direction: 'duplex',
            channel_count: 2,
            supported_sample_rates: [16000, 24000, 48000],
            is_virtual: true,
            transport: 'virt',
          },
        ],
      }),
    });
    mocks.safeExistsSync.mockImplementation(
      (candidate: string) =>
        candidate.includes('/active/shared/runtime/voice-profiles') ||
        candidate.includes('/active/shared/runtime/voice-profiles/alpha/metadata.json') ||
        candidate.includes('/libs/core/voice/coreaudio-output-bridge.swift') ||
        candidate.includes('/libs/core/voice/coreaudio-device-inventory.swift')
    );
    mocks.safeReaddir.mockReturnValue(['alpha', 'README.md']);
    mocks.locateManagedToolPythonBin.mockImplementation((toolId: string) =>
      toolId === 'mlx_audio'
        ? `${process.cwd()}/active/shared/runtime/tool-runtimes/mlx-audio/bin/python`
        : null
    );
    mocks.getToolRuntimeStatePath.mockReturnValue(
      `${process.cwd()}/active/shared/runtime/tool-runtimes/mlx-audio/state.json`
    );
    mocks.listToolRuntimeInventory.mockReturnValue({
      version: 'test',
      platform: 'darwin',
      requested_mode: 'trial',
      default_tool_id: 'mlx_audio',
      items: [
        {
          tool: { tool_id: 'mlx_audio' },
          install_backend: { command: 'uv', args: ['pip', 'install', 'mlx-audio'] },
        },
      ],
    });
    mocks.checkSpeakConsent.mockReturnValue({ allowed: true });
    mocks.evaluateGrantReadiness.mockReturnValue({
      profile: 'meeting.online',
      description: 'online meeting',
      ready: true,
      missing: [],
      items: [
        {
          capability: 'meeting.recording',
          required: true,
          allowed: true,
          source: 'standing',
          grant_id: 'grant-weekly',
        },
        { capability: 'meeting.voice', required: false, allowed: true, source: 'mission' },
      ],
    });
    // Default: probe unavailable, so the env self-report fallback applies.
    mocks.probeMacOSNativeAutomation.mockReturnValue({ available: false, microphone: 'unknown' });
    process.env.KYBERION_AUDIO_PERMISSION_CONFIRMED = '1';
    delete process.env.MISSION_ID;
  });

  afterEach(() => {
    exitSpy.mockReset();
    logSpy.mockReset();
    errorSpy.mockReset();
    delete process.env.MISSION_ID;
    delete process.env.KYBERION_AUDIO_PERMISSION_CONFIRMED;
  });

  it('passes when the meeting runtime, browser cache, audio device, voice profile, consent, and reasoning backend are ready', async () => {
    const { runMeetingPreflight } = await import('./meeting_preflight.js');

    const report = await runMeetingPreflight({ missionId: 'MSN-MEETING-TEST', platform: 'darwin' });

    expect(report.ready).toBe(true);
    const coreAudio = report.items.find((item) => item.id === 'coreaudio.output.bridge');
    expect(coreAudio?.status).toMatch(/pass|warn/);
    expect(
      report.items
        .filter((item) => item.id !== 'coreaudio.output.bridge')
        .map((item) => [item.id, item.status])
    ).toEqual([
      ['doctor.meeting', 'pass'],
      ['playwright.browser', 'pass'],
      ['blackhole.device', 'pass'],
      ['audio.permission', 'pass'],
      ['mlx.audio.runtime', 'pass'],
      ['voice.profile', 'pass'],
      ['voice.consent', 'pass'],
      ['grant.meeting.recording', 'pass'],
      ['reasoning.backend', 'pass'],
    ]);
    const blackhole = report.items.find((item) => item.id === 'blackhole.device');
    expect(blackhole?.data).toMatchObject({
      uid_resolution: 'coreaudio_uid',
      input_device: { uid: 'BlackHole_UID_2ch', channel_count: 2 },
    });
  });

  it('maps missing voice consent to operator_action_required (warn), not a failure', async () => {
    const pause = {
      kind: 'voice_consent',
      reason: 'voice-consent.json missing',
      resume_check: 'voice-consent.json consent=granted',
      resume_command: 'pnpm meeting:consent grant --mission MSN-MEETING-TEST --operator <handle>',
      requested_at: '2026-12-01T00:00:00.000Z',
    };
    mocks.checkSpeakConsent.mockReturnValue({
      allowed: false,
      reason: 'voice-consent.json missing',
      pause,
    });
    const { runMeetingPreflight } = await import('./meeting_preflight.js');

    const report = await runMeetingPreflight({ missionId: 'MSN-MEETING-TEST', platform: 'darwin' });

    const consent = report.items.find((item) => item.id === 'voice.consent');
    expect(consent).toMatchObject({
      status: 'operator_action_required',
      fix: pause.resume_command,
      reason_code: 'VOICE_CONSENT_REQUIRED',
      data: { human_actuation: pause },
    });
    expect(report.ready).toBe(false);
    expect(report.readiness.checks.find((check) => check.id === 'voice.consent')).toMatchObject({
      severity: 'warn',
      next: pause.resume_command,
    });
    expect(report.readiness.status).toBe('warn');
    expect(report.readiness.next_steps).toContain(pause.resume_command);
  });

  it('keeps a true voice consent denial (no pause) as fail', async () => {
    mocks.checkSpeakConsent.mockReturnValue({
      allowed: false,
      reason: "voice-consent.json present but consent != 'granted' (got 'revoked')",
    });
    const { runMeetingPreflight } = await import('./meeting_preflight.js');

    const report = await runMeetingPreflight({ missionId: 'MSN-MEETING-TEST', platform: 'darwin' });

    expect(report.items.find((item) => item.id === 'voice.consent')?.status).toBe('fail');
    expect(report.readiness.status).toBe('fail');
  });

  it('prints remediation fixes and exits non-zero when the checks fail', async () => {
    mocks.collectDoctorReport.mockResolvedValueOnce({
      summaries: [
        {
          manifestId: 'meeting-participation-runtime',
          counts: { must: 1, should: 0, nice: 0 },
          lines: [],
        },
      ],
      totalMissing: 1,
      scheduleLines: [],
      maintenanceLines: [],
      governanceLines: [],
      backupLines: [],
      meshDeliveryLines: [],
    });
    mocks.probeManifest.mockImplementation(async (manifest: any) => {
      if (manifest.manifest_id === 'kyberion-toolchain') {
        return [
          {
            capability_id: 'playwright-chromium',
            satisfied: false,
            reason: 'missing chromium cache',
          },
        ];
      }
      if (manifest.manifest_id === 'reasoning-backend') {
        return [
          {
            capability_id: 'reasoning-backend.any-real',
            satisfied: false,
            reason: 'no real backend',
          },
        ];
      }
      return [];
    });
    mocks.safeExecResult.mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'BlackHole not found',
    });
    mocks.safeExistsSync.mockImplementation((candidate: string) =>
      candidate.includes('/does-not-exist/')
    );
    mocks.safeReaddir.mockReturnValue([]);
    mocks.locateManagedToolPythonBin.mockReturnValue(null);
    mocks.checkSpeakConsent.mockReturnValue({ allowed: false, reason: 'voice consent missing' });
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({ mission: 'MSN-MEETING-TEST', json: false })),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);

    const { main } = await import('./meeting_preflight.js');

    const print = vi.fn();
    const status = await main([], print);

    expect(status).toBe(1);
    expect(print).toHaveBeenCalledWith(
      expect.stringContaining('[meeting-preflight] doctor.meeting: fail')
    );
    expect(print).toHaveBeenCalledWith(
      expect.stringContaining('pnpm env:bootstrap --manifest meeting-participation-runtime --apply')
    );
    expect(print).toHaveBeenCalledWith(
      expect.stringContaining('pnpm exec playwright install chromium')
    );
    if (process.platform === 'darwin') {
      // BlackHole remediation is macOS-only; linux prints a warn with no fix.
      expect(print).toHaveBeenCalledWith(expect.stringContaining('brew install blackhole-2ch'));
    }
    expect(print).toHaveBeenCalledWith(expect.stringContaining('uv pip install mlx-audio'));
    expect(print).toHaveBeenCalledWith(
      expect.stringContaining(
        'Run Task 2: pnpm pipeline --input knowledge/product/pipeline-templates/voice-onboarding.json'
      )
    );
    expect(print).toHaveBeenCalledWith(
      expect.stringContaining(
        'pnpm meeting:consent grant --mission <MISSION_ID> --operator <handle>'
      )
    );
    expect(print).toHaveBeenCalledWith(expect.stringContaining('pnpm reasoning:setup'));
  });

  it('requires operator action when the exact BlackHole route is ambiguous', async () => {
    mocks.createCoreAudioDeviceInventoryBridge.mockReturnValue({
      probe: vi.fn().mockResolvedValue({
        available: true,
        devices: [
          {
            uid: 'BlackHole_UID_A',
            display_name: 'BlackHole 2ch',
            direction: 'duplex',
            channel_count: 2,
            is_virtual: true,
            transport: 'virt',
          },
          {
            uid: 'BlackHole_UID_B',
            display_name: 'BlackHole 2ch',
            direction: 'duplex',
            channel_count: 2,
            is_virtual: true,
            transport: 'virt',
          },
        ],
      }),
    });

    const { runMeetingPreflight } = await import('./meeting_preflight.js');
    const report = await runMeetingPreflight({ missionId: 'MSN-MEETING-TEST', platform: 'darwin' });
    const blackhole = report.items.find((item) => item.id === 'blackhole.device');
    expect(blackhole?.status).toBe('operator_action_required');
    expect(blackhole?.reason_code).toBe('BLACKHOLE_ROUTE_INCOMPLETE');
    expect(blackhole?.automatic_fix_available).toBe(false);
  });

  it('asks the operator for a missing recording grant and passes the meeting context', async () => {
    mocks.evaluateGrantReadiness.mockReturnValue({
      profile: 'meeting.online',
      description: 'online meeting',
      ready: false,
      missing: ['meeting.recording'],
      items: [
        {
          capability: 'meeting.recording',
          required: true,
          allowed: false,
          reason: 'no meeting.recording standing grant covers this meeting',
          remedy: 'pnpm kyberion grants grant --capability meeting.recording --request-approval',
        },
      ],
    });
    const { runMeetingPreflight } = await import('./meeting_preflight.js');
    const report = await runMeetingPreflight({
      missionId: 'MSN-MEETING-TEST',
      platform: 'darwin',
      grants: { tenantSlug: 'acme', meeting: { series_id: 'series-weekly' } },
    });
    expect(mocks.evaluateGrantReadiness).toHaveBeenCalledWith({
      profile: 'meeting.online',
      context: {
        mission_id: 'MSN-MEETING-TEST',
        tenant_slug: 'acme',
        meeting: { series_id: 'series-weekly' },
      },
    });
    const grant = report.items.find((item) => item.id === 'grant.meeting.recording');
    expect(grant?.status).toBe('operator_action_required');
    expect(grant?.fix).toMatch(/grants grant --capability meeting.recording/);
    expect(report.ready).toBe(false);
  });

  it('warns instead of failing on non-darwin hosts for BlackHole', async () => {
    const { runMeetingPreflight } = await import('./meeting_preflight.js');

    const report = await runMeetingPreflight({ missionId: 'MSN-MEETING-TEST', platform: 'linux' });

    const blackhole = report.items.find((item) => item.id === 'blackhole.device');
    expect(blackhole?.status).toBe('warn');
    expect(blackhole?.detail).toContain('skipped on linux');
  });

  describe('audio.permission real probe', () => {
    async function audioItem(probe: Record<string, unknown>, confirmed = false) {
      if (!confirmed) delete process.env.KYBERION_AUDIO_PERMISSION_CONFIRMED;
      mocks.probeMacOSNativeAutomation.mockReturnValue(probe);
      const { runMeetingPreflight } = await import('./meeting_preflight.js');
      const report = await runMeetingPreflight({
        missionId: 'MSN-MEETING-TEST',
        platform: 'darwin',
      });
      return report.items.find((entry) => entry.id === 'audio.permission')!;
    }

    it('passes on a granted microphone even without the env confirmation', async () => {
      const entry = await audioItem({
        available: true,
        microphone: 'granted',
        host_app: 'com.apple.Terminal',
      });
      expect(entry.status).toBe('pass');
      expect(entry.data).toEqual({ host_app: 'com.apple.Terminal' });
    });

    it('only warns on a granted microphone when the host app is unknown', async () => {
      const entry = await audioItem({ available: true, microphone: 'granted' });
      expect(entry.status).toBe('warn');
    });

    it('sends a policy-restricted microphone to the device administrator', async () => {
      const entry = await audioItem({ available: true, microphone: 'restricted' });
      expect(entry.status).toBe('operator_action_required');
      expect(entry.reason_code).toBe('MICROPHONE_PERMISSION_RESTRICTED');
      expect(entry.fix).not.toContain('KYBERION_AUDIO_PERMISSION_CONFIRMED');
    });

    it('asks for the warm-up command when the microphone is not determined', async () => {
      const entry = await audioItem({ available: true, microphone: 'not_determined' });
      expect(entry.status).toBe('operator_action_required');
      expect(entry.reason_code).toBe('MICROPHONE_PERMISSION_NOT_DETERMINED');
      expect(entry.fix).toBe('pnpm kyberion permissions warmup');
    });

    it('points at System Settings when the microphone is denied, ignoring the env self-report', async () => {
      const entry = await audioItem(
        { available: true, microphone: 'denied', host_app: 'iTerm.app' },
        true
      );
      expect(entry.status).toBe('operator_action_required');
      expect(entry.reason_code).toBe('MICROPHONE_PERMISSION_DENIED');
      expect(entry.fix).toContain('Privacy & Security > Microphone');
      expect(entry.fix).toContain('iTerm.app');
    });

    it('falls back to the env self-report only when the probe is unavailable', async () => {
      const missing = await audioItem({ available: false, microphone: 'unknown' });
      expect(missing.status).toBe('operator_action_required');
      expect(missing.reason_code).toBe('MICROPHONE_PERMISSION_REQUIRED');
      process.env.KYBERION_AUDIO_PERMISSION_CONFIRMED = '1';
      const confirmed = await audioItem({ available: false, microphone: 'unknown' }, true);
      expect(confirmed.status).toBe('pass');
    });
  });
});
