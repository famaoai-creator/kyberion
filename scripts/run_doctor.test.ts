import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  listEnvironmentManifestIds: vi.fn(),
  loadEnvironmentManifest: vi.fn(),
  probeManifest: vi.fn(),
  createStandardYargs: vi.fn(),
  runAppPreflight: vi.fn(),
  formatAppPreflightReport: vi.fn(),
  collectVcsHostDoctorLines: vi.fn(async (_options?: { probeAuth?: boolean }) => [
    'VCS host: none available (fixture)',
  ]),
  diagnoseBrowserBridgeReadiness: vi.fn(),
}));

vi.mock('@agent/shared-vision/browser-bridge-readiness', () => ({
  diagnoseBrowserBridgeReadiness: mocks.diagnoseBrowserBridgeReadiness,
}));

vi.mock('@agent/core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as any),
    listEnvironmentManifestIds: mocks.listEnvironmentManifestIds,
    loadEnvironmentManifest: mocks.loadEnvironmentManifest,
    probeManifest: mocks.probeManifest,
  };
});

vi.mock('@agent/core/environment-capability', async () => {
  const actual = await vi.importActual<typeof import('@agent/core/environment-capability')>(
    '@agent/core/environment-capability'
  );
  return {
    ...actual,
    listEnvironmentManifestIds: mocks.listEnvironmentManifestIds,
    loadEnvironmentManifest: mocks.loadEnvironmentManifest,
    probeManifest: mocks.probeManifest,
  };
});

vi.mock('@agent/core/cli-utils', () => ({
  createStandardYargs: mocks.createStandardYargs,
}));

vi.mock('./app/app_preflight.js', () => ({
  runAppPreflight: mocks.runAppPreflight,
  formatAppPreflightReport: mocks.formatAppPreflightReport,
}));

// Doctor formatting tests must not probe the host's Apple model bridge or
// desktop sessions. Those probes have their own capability integration tests.
vi.mock('@agent/core/apple-intelligence-bridge', () => ({
  probeAppleIntelligence: vi.fn(async () => ({ available: false, reason: 'test fixture' })),
  probeAppleIntelligenceCapabilities: vi.fn(async () => null),
  probeAppleSpeechAvailability: vi.fn(async () => ({
    available: true,
    locale: 'en-US',
    asset_status: 'installed',
  })),
}));

vi.mock('@agent/core/virtual/desktop-observation-readiness', () => ({
  probeDesktopObservationReadiness: vi.fn(async () => []),
}));

// The vcs-host section has its own tests (lib/doctor-vcs-host.test.ts); do not
// spawn `gh --version` from doctor formatting tests.
vi.mock('./lib/doctor-vcs-host.js', () => ({
  collectVcsHostDoctorLines: mocks.collectVcsHostDoctorLines,
}));

describe('run_doctor', () => {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({})),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);
    mocks.loadEnvironmentManifest.mockImplementation((id: string) => {
      if (id === 'reasoning-backend') {
        return {
          manifest_id: 'reasoning-backend',
          version: '2026-04-29',
          capabilities: [
            {
              capability_id: 'reasoning-backend.preference',
              optional: true,
              required_for: ['wisdom-actuator'],
              install: { instruction: 'set backend' },
            },
          ],
        };
      }
      return {
        manifest_id: id,
        version: '2026-04-29',
        capabilities: [],
      };
    });
    mocks.probeManifest.mockImplementation(async (manifest: any) => {
      if (manifest.manifest_id === 'reasoning-backend') {
        return [
          { capability_id: 'reasoning-backend.preference', satisfied: false, reason: 'unset' },
        ];
      }
      return [];
    });
    mocks.listEnvironmentManifestIds.mockReturnValue([
      'kyberion-runtime-baseline',
      'reasoning-backend',
    ]);
    mocks.runAppPreflight.mockReturnValue({
      platform: 'android',
      items: [{ id: 'android.env', status: 'pass', detail: 'configured', fix: 'none' }],
      ready: true,
    });
    mocks.formatAppPreflightReport.mockReturnValue('[app-preflight] ready: true');
  });

  afterEach(() => {
    process.exitCode = undefined;
    logSpy.mockReset();
    errorSpy.mockReset();
  });

  it('includes reasoning backend in the default doctor run without failing on nice-level preferences', async () => {
    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor();

    expect(mocks.loadEnvironmentManifest).toHaveBeenCalledWith('kyberion-runtime-baseline');
    expect(mocks.loadEnvironmentManifest).toHaveBeenCalledWith('reasoning-backend');
    expect(process.exitCode ?? 0).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('reasoning-backend'));
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('pnpm kyberion setup report --persona first-time-user')
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Maintenance: janitor'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Governance controls:'));
  });

  it('prints usage for --help and exits 0 without running any probe', async () => {
    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor(['--help']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(mocks.loadEnvironmentManifest).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('pnpm run doctor'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--runtime'));
  });

  it('emits the same doctor report as structured JSON when requested', async () => {
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({ json: true })),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);

    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor(['--json']);

    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { summaries?: unknown[] };
    expect(payload.summaries).toEqual(expect.any(Array));
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('expands the meeting runtime preset to the meeting participation manifest', async () => {
    const { collectDoctorReport } = await import('./run_doctor.js');

    await collectDoctorReport({ runtime: 'meeting', mission: 'MSN-DOCTOR-RUNTIME' });

    expect(mocks.loadEnvironmentManifest).toHaveBeenCalledWith('meeting-participation-runtime');
    expect(mocks.loadEnvironmentManifest).not.toHaveBeenCalledWith('kyberion-runtime-baseline');
  });

  it('routes the browser runtime to Browser Bridge readiness, not the meeting manifest (meet ≠ bridge)', async () => {
    mocks.diagnoseBrowserBridgeReadiness.mockReturnValue({
      status: 'fail',
      checks: [
        {
          id: 'heartbeat',
          severity: 'fail',
          summary: 'No extension poll heartbeat in this checkout',
          next: 'Open the Kyberion Side Panel in Chrome',
        },
        { id: 'host_js', severity: 'ok', summary: 'Native host script is present' },
      ],
      next_steps: ['Open the Kyberion Side Panel in Chrome'],
    });
    const { collectDoctorReport, formatDoctorReport } = await import('./run_doctor.js');

    const report = await collectDoctorReport({ runtime: 'browser' });

    expect(mocks.loadEnvironmentManifest).not.toHaveBeenCalled();
    expect(mocks.diagnoseBrowserBridgeReadiness).toHaveBeenCalledTimes(1);
    expect(report.browserBridge?.status).toBe('fail');
    expect(report.totalMissing).toBe(1);
    const text = formatDoctorReport(report, { runtime: 'browser' });
    expect(text).toContain('Browser Bridge readiness: fail');
    expect(text).toContain('[fail] heartbeat');
    expect(text).toContain('Next step: Open the Kyberion Side Panel in Chrome');
    expect(text).not.toContain('meeting-participation-runtime');
  });

  it('treats a warn-only Browser Bridge as usable and never reads it for the meeting runtime', async () => {
    mocks.diagnoseBrowserBridgeReadiness.mockReturnValue({
      status: 'warn',
      checks: [
        {
          id: 'heartbeat_stale',
          severity: 'warn',
          summary: 'Extension last polled 120s ago',
          next: 'Open the Side Panel',
        },
      ],
      next_steps: ['Open the Side Panel'],
    });
    const { collectDoctorReport, formatDoctorReport } = await import('./run_doctor.js');

    const browser = await collectDoctorReport({ runtime: 'browser' });
    expect(browser.totalMissing).toBe(0);
    expect(formatDoctorReport(browser, { runtime: 'browser' })).toContain(
      'Browser Bridge is usable with warnings.'
    );

    mocks.diagnoseBrowserBridgeReadiness.mockClear();
    const meeting = await collectDoctorReport({
      runtime: 'meeting',
      mission: 'MSN-DOCTOR-RUNTIME',
    });
    expect(mocks.diagnoseBrowserBridgeReadiness).not.toHaveBeenCalled();
    expect(meeting.browserBridge).toBeUndefined();
  });

  it('routes app runtime preflight through the canonical doctor entrypoint', async () => {
    const { collectDoctorReport } = await import('./run_doctor.js');

    const report = await collectDoctorReport({ runtime: 'app', platform: 'android', full: true });

    expect(mocks.runAppPreflight).toHaveBeenCalledWith({ platform: 'android', full: true });
    expect(mocks.loadEnvironmentManifest).not.toHaveBeenCalled();
    expect(report.appPreflight).toMatchObject({ platform: 'android', ready: true });
    expect(report.totalMissing).toBe(0);
  });

  it('reports speech readiness independently when the text model is unavailable', async () => {
    const { collectDoctorReport } = await import('./run_doctor.js');
    const report = await collectDoctorReport({});
    expect(
      report.localCapabilityLines.some((line) => line.includes('text assist: unavailable'))
    ).toBe(true);
    expect(
      report.localCapabilityLines.some(
        (line) => line.includes('Apple Speech readiness:') && line.includes('"available":true')
      )
    ).toBe(true);
  });

  it('includes the vcs-host section without counting it as missing, probing auth only on --vcs-auth', async () => {
    const { collectDoctorReport } = await import('./run_doctor.js');
    const report = await collectDoctorReport({ runtime: 'app', platform: 'android' });
    expect(report.vcsHostLines).toEqual(['VCS host: none available (fixture)']);
    expect(report.totalMissing).toBe(0);
    expect(mocks.collectVcsHostDoctorLines).toHaveBeenLastCalledWith({ probeAuth: false });
    await collectDoctorReport({ runtime: 'app', platform: 'android', vcsAuth: true });
    expect(mocks.collectVcsHostDoctorLines).toHaveBeenLastCalledWith({ probeAuth: true });
  });

  it('reports surface outbox and dead-letter state in the doctor report', async () => {
    const { collectDoctorReport } = await import('./run_doctor.js');

    const report = await collectDoctorReport({});

    expect(report.surfaceDeliveryLines[0]).toContain('Surface delivery:');
  });

  it('includes the on-demand browser-actuator pull resolver for meeting runtime doctor output', async () => {
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({ runtime: 'meeting' })),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);
    mocks.loadEnvironmentManifest.mockReturnValue({
      manifest_id: 'meeting-participation-runtime',
      version: '2026-04-29',
      capabilities: [
        {
          capability_id: 'browser-meeting-join-driver',
          optional: false,
          required_for: ['browser-meeting-join-driver'],
          install: { instruction: 'Install Playwright' },
        },
      ],
    });
    mocks.probeManifest.mockResolvedValue([
      { capability_id: 'browser-meeting-join-driver', satisfied: false, reason: 'missing' },
    ]);

    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('pnpm deps:check --actuator browser')
    );
  });

  it('prints a runnable next action when required doctor capabilities are missing', async () => {
    const yargsStub = {
      option: vi.fn(() => yargsStub),
      parseSync: vi.fn(() => ({ runtime: 'meeting' })),
    };
    mocks.createStandardYargs.mockReturnValue(yargsStub);
    mocks.loadEnvironmentManifest.mockReturnValue({
      manifest_id: 'meeting-participation-runtime',
      version: '2026-04-29',
      capabilities: [
        {
          capability_id: 'browser-meeting-join-driver',
          optional: false,
          required_for: ['browser-meeting-join-driver'],
          install: { instruction: 'Install Playwright' },
        },
      ],
    });
    mocks.probeManifest.mockResolvedValue([
      { capability_id: 'browser-meeting-join-driver', satisfied: false, reason: 'missing' },
    ]);

    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Next Action: Bootstrap meeting-participation-runtime')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('pnpm env:bootstrap --manifest meeting-participation-runtime --apply')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('pnpm kyberion setup report --persona first-time-user')
    );
    expect(process.exitCode).toBe(1);
  });

  it('routes missing reasoning backend setup to reasoning:setup instead of env bootstrap', async () => {
    mocks.loadEnvironmentManifest.mockReturnValue({
      manifest_id: 'reasoning-backend',
      version: '2026-04-29',
      capabilities: [
        {
          capability_id: 'reasoning-backend.any-real',
          optional: false,
          required_for: ['wisdom-actuator', 'intent-extractor'],
          install: { instruction: 'Configure a real backend' },
        },
      ],
    });
    mocks.probeManifest.mockResolvedValue([
      {
        capability_id: 'reasoning-backend.any-real',
        satisfied: false,
        reason: 'no real backend',
      },
    ]);

    const { runDoctor } = await import('./run_doctor.js');

    await runDoctor();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Next step: run `pnpm reasoning:setup`')
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Next Action: Configure reasoning backend')
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('pnpm reasoning:setup'));
    expect(logSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('pnpm env:bootstrap --manifest reasoning-backend --apply')
    );
    expect(process.exitCode).toBe(1);
  });
});
