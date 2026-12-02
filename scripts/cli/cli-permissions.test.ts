import { describe, expect, it, vi } from 'vitest';
import { runPermissionsCommand, type PermissionsDeps } from './cli-permissions.js';
import {
  buildPermissionsDoctorReport,
  renderPermissionsStatus,
  renderPermissionsWarmup,
} from './cli-permissions.js';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
import { ScriptExitError } from '../lib/harness.js';

function probeWith(overrides: Record<string, unknown>) {
  return {
    available: true,
    automation: 'granted',
    browser_automation: 'granted',
    accessibility: 'granted',
    screen_recording: 'granted',
    microphone: 'granted',
    camera: 'granted',
    host_app: 'com.apple.Terminal',
    ...overrides,
  } as never;
}

function deps(): PermissionsDeps & { warmup: ReturnType<typeof vi.fn> } {
  return {
    probe: vi.fn(() => ({
      available: true,
      automation: 'unknown',
      browser_automation: 'unknown',
      accessibility: 'granted',
      screen_recording: 'denied',
      microphone: 'not_determined',
      camera: 'granted',
      host_app: 'com.apple.Terminal',
    })),
    warmup: vi.fn(() => ({
      supported: true,
      results: { microphone: { before: 'denied', after: 'denied', remedy: 'x-apple:pane' } },
    })),
  } as never;
}

async function run(argv: string[]): Promise<{ out: string; d: ReturnType<typeof deps> }>;
async function run<T extends PermissionsDeps>(argv: string[], d: T): Promise<{ out: string; d: T }>;
async function run(argv: string[], d: PermissionsDeps = deps()) {
  const out: string[] = [];
  await runPermissionsCommand(argv, (text) => out.push(text), d);
  return { out: out.join('\n'), d };
}

describe('cli permissions', () => {
  it('status renders a Markdown table and never warms up', async () => {
    const { out, d } = await run(['status']);
    expect(out).toContain('| microphone | not_determined |');
    expect(out).toContain('host app: com.apple.Terminal');
    expect(out).toContain('permissions warmup');
    expect(out).toContain('| accessibility | granted |');
    expect(out).toContain('Enable Screen Recording');
    expect(d.warmup).not.toHaveBeenCalled();
  });

  it('status --json is structured', async () => {
    const { out } = await run(['status', '--json']);
    expect(JSON.parse(out).permissions).toEqual({
      microphone: 'not_determined',
      camera: 'granted',
      screen_recording: 'denied',
      accessibility: 'granted',
      system_events_automation: 'unknown',
    });
  });

  it('explains Accessibility denial separately from capture consent', () => {
    const out = renderPermissionsStatus(
      {
        ...deps().probe(),
        accessibility: 'denied',
        screen_recording: 'granted',
      },
      false
    );
    expect(out).toContain('Privacy & Security > Accessibility');
    expect(out).not.toContain('Enable Screen Recording');
  });

  it('warmup defaults to the microphone and prints the remedy for denied kinds', async () => {
    const { out, d } = await run(['warmup']);
    expect(d.warmup).toHaveBeenCalledWith(['microphone']);
    expect(out).toContain('x-apple:pane');
  });

  it('warmup --only selects kinds and rejects unknown ones', async () => {
    const { d } = await run(['warmup', '--only', 'microphone,camera']);
    expect(d.warmup).toHaveBeenCalledWith(['microphone', 'camera']);
    await expect(run(['warmup', '--only', 'speakers'])).rejects.toThrow('Unknown permission kind');
  });

  it('warmup explains restricted kinds, per-kind failures and an unknown host', () => {
    const out = renderPermissionsWarmup(
      {
        supported: true,
        host_app: 'com.apple.Terminal',
        results: {
          microphone: { before: 'restricted', after: 'restricted' },
          camera: { before: 'unknown', after: 'unknown', error: 'native_execution_failed' },
        },
      },
      false
    );
    expect(out).toContain('host app: com.apple.Terminal');
    expect(out).toContain('microphone is restricted by a device policy');
    expect(out).toContain('camera warm-up failed: native_execution_failed');
    expect(
      renderPermissionsWarmup({ supported: true, results: {}, reason: 'host_app_unknown' }, false)
    ).toContain('must run from a terminal app');
  });
});

describe('cli permissions doctor (DESK-05)', () => {
  it('is ok and exits 0 when every grant is present', async () => {
    const clearGrantedDesktopTccGates = vi.fn(() => ['tcc_accessibility']);
    const d = {
      ...deps(),
      probe: vi.fn(() => probeWith({})),
      clearGrantedDesktopTccGates,
    } as never;
    const { out } = await run(['doctor', '--json'], d);
    const report = JSON.parse(out);
    expect(report.status).toBe('ok');
    expect(report.next_steps).toEqual([]);
    expect(report.checks.map((c: { id: string }) => c.id)).toEqual([
      'accessibility',
      'screen_recording',
      'system_events_automation',
      'microphone',
      'camera',
    ]);
    expect(report.host_app).toBe('com.apple.Terminal');
    // Doctor CTA also retires Concierge desktop-tcc banners for granted kinds (P1-2).
    expect(clearGrantedDesktopTccGates).toHaveBeenCalledTimes(1);
  });

  it('fails with exit code 1 when a desktop-control grant is denied, still printing the report', async () => {
    const out: string[] = [];
    const d = { ...deps(), probe: vi.fn(() => probeWith({ accessibility: 'denied' })) } as never;
    const error = await runPermissionsCommand(['doctor', '--json'], (t) => out.push(t), d).then(
      () => undefined,
      (e) => e
    );
    expect(error).toBeInstanceOf(ScriptExitError);
    expect((error as ScriptExitError).code).toBe(1);
    expect((error as ScriptExitError).silent).toBe(true);
    const report = JSON.parse(out.join('\n'));
    expect(report.status).toBe('fail');
    const check = report.checks.find((c: { id: string }) => c.id === 'accessibility');
    expect(check.severity).toBe('fail');
    expect(check.evidence.resume_check).toBe('macos_permission:accessibility=granted');
    expect(check.evidence.settings_pane).toContain('Privacy_Accessibility');
    expect(report.next_steps[0]).toContain('Accessibility');
  });

  it('keeps capture-only and undetermined states soft (warn, exit 0)', async () => {
    const d = {
      ...deps(),
      probe: vi.fn(() =>
        probeWith({ microphone: 'denied', camera: 'not_determined', automation: 'unknown' })
      ),
    } as never;
    const { out } = await run(['doctor', '--json'], d);
    const report = JSON.parse(out);
    expect(report.status).toBe('warn');
    expect(
      (report.checks as Array<{ id: string; severity: string }>)
        .filter((c) => c.severity === 'warn')
        .map((c) => c.id)
    ).toEqual(['system_events_automation', 'microphone', 'camera']);
  });

  it('fails when the native probe itself is unavailable', () => {
    const report = buildPermissionsDoctorReport(
      probeWith({
        available: false,
        accessibility: 'unknown',
        screen_recording: 'unknown',
        reason: 'native_compiler_unavailable',
      })
    );
    expect(report.status).toBe('fail');
    expect(report.checks[0]).toMatchObject({ id: 'native_probe', severity: 'fail' });
  });

  it('is only a warning on non-macOS platforms', () => {
    const report = buildPermissionsDoctorReport(
      probeWith({
        available: false,
        automation: 'unsupported',
        accessibility: 'unsupported',
        screen_recording: 'unsupported',
        microphone: 'unsupported',
        camera: 'unsupported',
        reason: 'macos_only_capability',
        host_app: undefined,
      })
    );
    expect(report.status).toBe('warn');
  });

  it('renders a Markdown table with next steps and never warms up', async () => {
    const d = deps();
    const out: string[] = [];
    await runPermissionsCommand(['doctor'], (t) => out.push(t), d).catch(() => undefined);
    const text = out.join('\n');
    expect(text).toContain('# OS permissions doctor');
    expect(text).toContain('| screen_recording | fail |');
    expect(text).toContain('Next:');
    expect(d.warmup).not.toHaveBeenCalled();
  });

  describe('login-lease (DESK-04)', () => {
    function leaseDeps() {
      const loginLease = {
        spawn: vi.fn((input: { subject: string; ttl_ms?: number }) => ({
          lease_id: 'DLL-11111111-1111-4111-8111-111111111111',
          subject: input.subject,
          expires_at: '2026-12-02T00:05:00.000Z',
        })),
        release: vi.fn((leaseId: string) => leaseId.endsWith('1111')),
      };
      return { ...deps(), loginLease } as PermissionsDeps & { loginLease: typeof loginLease };
    }

    it('spawn passes the application and ttl and prints the lease id and next step', async () => {
      const d = leaseDeps();
      const { out } = await run(
        ['login-lease', 'spawn', '--application', 'Safari', '--ttl-sec', '90', '--json'],
        d
      );
      expect(d.loginLease.spawn).toHaveBeenCalledWith({ subject: 'Safari', ttl_ms: 90_000 });
      const view = JSON.parse(out);
      expect(view.lease_id).toBe('DLL-11111111-1111-4111-8111-111111111111');
      expect(view.next).toContain('login_lease_id=DLL-11111111-1111-4111-8111-111111111111');
      expect(d.probe).not.toHaveBeenCalled();

      const human = await run(['login-lease', 'spawn', '--application', 'Safari'], leaseDeps());
      expect(human.out).toContain(
        'login lease DLL-11111111-1111-4111-8111-111111111111 for Safari'
      );
      expect(human.d.loginLease.spawn).toHaveBeenCalledWith({ subject: 'Safari' });
    });

    it('spawn rejects a missing application, a bad ttl and unknown options', async () => {
      const d = leaseDeps();
      await expect(run(['login-lease', 'spawn'], d)).rejects.toThrow(/requires --application/);
      await expect(
        run(['login-lease', 'spawn', '--application', 'Safari', '--ttl-sec', '0'], d)
      ).rejects.toThrow(/positive number/);
      await expect(
        run(['login-lease', 'spawn', '--application', 'Safari', '--bogus'], d)
      ).rejects.toThrow(/Unknown option: --bogus/);
      expect(d.loginLease.spawn).not.toHaveBeenCalled();
    });

    it('release revokes an existing lease and exits non-zero for an unknown one', async () => {
      const d = leaseDeps();
      const ok = await run(
        ['login-lease', 'release', 'DLL-11111111-1111-4111-8111-111111111111', '--json'],
        d
      );
      expect(JSON.parse(ok.out)).toEqual({
        lease_id: 'DLL-11111111-1111-4111-8111-111111111111',
        released: true,
      });
      await expect(
        run(['login-lease', 'release', 'DLL-22222222-2222-4222-8222-222222222222'], d)
      ).rejects.toThrow(/not found/);
      await expect(run(['login-lease', 'release'], d)).rejects.toThrow(/requires <DLL/);
      await expect(run(['login-lease', 'bogus'], d)).rejects.toThrow(/Unknown login-lease action/);
    });

    it('speak-lease spawns per mission and releases through the same verbs (MEET-04)', async () => {
      const speakLease = {
        spawn: vi.fn((input: { subject: string; ttl_ms?: number }) => ({
          lease_id: 'MSL-11111111-1111-4111-8111-111111111111',
          subject: input.subject,
          expires_at: '2026-12-02T00:15:00.000Z',
        })),
        release: vi.fn((leaseId: string) => leaseId.endsWith('1111')),
      };
      const d = { ...deps(), speakLease } as PermissionsDeps;
      const spawned = JSON.parse(
        (
          await run(
            ['speak-lease', 'spawn', '--mission', 'MSN-DEMO', '--ttl-sec', '60', '--json'],
            d
          )
        ).out
      );
      expect(speakLease.spawn).toHaveBeenCalledWith({ subject: 'MSN-DEMO', ttl_ms: 60_000 });
      expect(spawned).toMatchObject({
        lease_id: 'MSL-11111111-1111-4111-8111-111111111111',
        mission: 'MSN-DEMO',
      });
      expect(spawned.next).toContain('speak_lease_id=MSL-11111111-1111-4111-8111-111111111111');
      await expect(run(['speak-lease', 'spawn'], d)).rejects.toThrow(/requires --mission/);
      await expect(run(['speak-lease', 'spawn', '--application', 'x'], d)).rejects.toThrow(
        /Unknown option: --application/
      );
      await run(['speak-lease', 'release', 'MSL-11111111-1111-4111-8111-111111111111'], d);
      await expect(
        run(['speak-lease', 'release', 'MSL-22222222-2222-4222-8222-222222222222'], d)
      ).rejects.toThrow(/speak lease .* not found/);
      // A second live lease for the mission is refused by the store; surface it as an error.
      speakLease.spawn.mockImplementationOnce(() => {
        throw new Error(
          '[MEETING_SPEAK_LEASE_HELD] mission MSN-DEMO already has a live speaker lease'
        );
      });
      await expect(run(['speak-lease', 'spawn', '--mission', 'MSN-DEMO'], d)).rejects.toThrow(
        /LEASE_HELD/
      );
    });

    it('operates the real speak lease store: one speaker per mission', async () => {
      const lease =
        await import('../../libs/actuators/meeting-actuator/src/meeting-speak-lease.js');
      lease.overrideMeetingSpeakLeaseRootForTests('active/shared/tmp/vitest-cli-speak-lease');
      try {
        const first = JSON.parse(
          (await run(['speak-lease', 'spawn', '--mission', 'MSN-CLI-SPEAK', '--json'], deps())).out
        );
        expect(first.lease_id).toMatch(/^MSL-/);
        expect(() =>
          lease.assertMeetingSpeakLease({ lease_id: first.lease_id, mission_id: 'MSN-CLI-SPEAK' })
        ).not.toThrow();
        await expect(
          run(['speak-lease', 'spawn', '--mission', 'MSN-CLI-SPEAK'], deps())
        ).rejects.toThrow(/LEASE_HELD/);
        await run(['speak-lease', 'release', first.lease_id], deps());
        expect(() =>
          lease.assertMeetingSpeakLease({ lease_id: first.lease_id, mission_id: 'MSN-CLI-SPEAK' })
        ).toThrow(/RELEASED/);
      } finally {
        lease.overrideMeetingSpeakLeaseRootForTests(null);
        safeRmSync(pathResolver.rootResolve('active/shared/tmp/vitest-cli-speak-lease'), {
          recursive: true,
          force: true,
        });
      }
    });

    it('operates the real lease store end to end', async () => {
      const lease = await import('../../libs/actuators/system-actuator/src/desktop-login-lease.js');
      lease.overrideDesktopLoginLeaseRootForTests('active/shared/tmp/vitest-cli-login-lease');
      try {
        const spawned = JSON.parse(
          (await run(['login-lease', 'spawn', '--application', 'Safari', '--json'], deps())).out
        );
        expect(spawned.lease_id).toMatch(/^DLL-/);
        expect(() =>
          lease.assertDesktopLoginLease(spawned.lease_id, { application: 'Safari' })
        ).not.toThrow();
        await run(['login-lease', 'release', spawned.lease_id], deps());
        expect(() =>
          lease.assertDesktopLoginLease(spawned.lease_id, { application: 'Safari' })
        ).toThrow(/DESKTOP_LOGIN_LEASE/);
      } finally {
        lease.overrideDesktopLoginLeaseRootForTests(null);
        safeRmSync(pathResolver.rootResolve('active/shared/tmp/vitest-cli-login-lease'), {
          recursive: true,
          force: true,
        });
      }
    });
  });
});
