import { describe, expect, it } from 'vitest';
import { readinessExitCode } from '@agent/core/contracts/readiness-report';
import {
  buildSurfaceReadinessReport,
  buildSurfacesDoctorReport,
  formatSurfacesDoctorReport,
  type SurfaceReadinessFacts,
} from './surface-readiness.js';

function slack(overrides: Partial<SurfaceReadinessFacts> = {}): SurfaceReadinessFacts {
  return {
    surface: 'slack',
    runtime_id: 'slack-bridge',
    manifest: { registered: true, enabled: true },
    binding: { kind: 'service_auth', valid: true, missing_secrets: [] },
    connection: { running: true, pid: 99, health: 'unknown', detail: 'no_port_or_health_path' },
    allowlist: { configured: true, source: 'common', wildcard: false },
    ...overrides,
  };
}

function imessage(overrides: Partial<SurfaceReadinessFacts> = {}): SurfaceReadinessFacts {
  return {
    surface: 'imessage',
    runtime_id: 'imessage-bridge',
    manifest: { registered: true, enabled: true },
    binding: { kind: 'local_adapter', ready: true, adapter: 'imsg', detail: 'imsg_cli_available' },
    connection: { running: true, pid: 7, health: 'healthy', detail: 'http_200' },
    allowlist: { configured: true, source: 'legacy', wildcard: false },
    ...overrides,
  };
}

const sev = (facts: SurfaceReadinessFacts) => {
  const report = buildSurfaceReadinessReport(facts);
  return { report, by: Object.fromEntries(report.checks.map((c) => [c.id, c.severity])) };
};

describe('connection activity evidence (MSG-03b)', () => {
  const connection = (facts: SurfaceReadinessFacts) =>
    buildSurfaceReadinessReport(facts).checks.find((c) => c.id === 'connection')!;

  it('names heartbeat and last-activity age in the summary and evidence', () => {
    const check = connection(
      slack({
        activity: {
          heartbeat: { status: 'healthy', age_ms: 20_000, at: '2026-12-01T10:00:00.000Z' },
          last_activity_at: '2026-12-01T09:55:00.000Z',
          last_activity_age_ms: 5 * 60_000,
        },
      })
    );
    expect(check.severity).toBe('ok');
    expect(check.summary).toContain('heartbeat 20s ago');
    expect(check.summary).toContain('last activity 5m ago');
    expect(check.evidence).toMatchObject({
      heartbeat_status: 'healthy',
      heartbeat_age_ms: 20_000,
      last_activity_at: '2026-12-01T09:55:00.000Z',
      last_activity_age_ms: 300_000,
    });
  });

  it('warns when a running bridge has a stale heartbeat', () => {
    const check = connection(
      slack({ activity: { heartbeat: { status: 'stale', age_ms: 3_600_000 } } })
    );
    expect(check.severity).toBe('warn');
    expect(check.summary).toContain('heartbeat stale');
    expect(check.next).toContain('surfaces repair');
  });

  it('is unchanged when no store has evidence', () => {
    const check = connection(slack());
    expect(check.severity).toBe('ok');
    expect(check.summary).not.toContain('last activity');
    expect(check.evidence).toEqual({ pid: 99, health: 'unknown' });
  });
});

describe('buildSurfaceReadinessReport (MSG-01)', () => {
  it('is ok when binding, connection and allowlist are all in place', () => {
    for (const facts of [slack(), imessage()]) {
      const { report, by } = sev(facts);
      expect(by).toEqual({ binding: 'ok', connection: 'ok', allowlist: 'ok' });
      expect(report.status).toBe('ok');
      expect(report.next_steps).toEqual([]);
    }
  });

  describe('binding', () => {
    it('fails when an enabled Slack surface lacks credentials, with the missing secrets named', () => {
      const { report, by } = sev(
        slack({
          binding: { kind: 'service_auth', valid: false, missing_secrets: ['SLACK_BOT_TOKEN'] },
        })
      );
      expect(by.binding).toBe('fail');
      expect(report.checks[0].summary).toContain('SLACK_BOT_TOKEN');
      expect(report.next_steps).toContain('pnpm surfaces setup');
      expect(readinessExitCode(report.status)).toBe(1);
    });

    it('only warns when the surface is disabled (not set up yet)', () => {
      const { by } = sev(
        slack({
          manifest: { registered: true, enabled: false },
          binding: { kind: 'service_auth', valid: false, missing_secrets: ['SLACK_BOT_TOKEN'] },
        })
      );
      expect(by.binding).toBe('warn');
    });

    it('fails an enabled iMessage surface with no imsg / BlueBubbles adapter', () => {
      const { by } = sev(
        imessage({
          binding: {
            kind: 'local_adapter',
            ready: false,
            adapter: 'none',
            detail: 'imsg_cli_not_found',
          },
        })
      );
      expect(by.binding).toBe('fail');
    });
  });

  describe('connection', () => {
    it('warns when disabled, fail when enabled but not running', () => {
      expect(sev(slack({ manifest: { registered: true, enabled: false } })).by.connection).toBe(
        'warn'
      );
      const stopped = sev(
        slack({
          connection: { running: false, health: 'unknown', detail: 'no_port_or_health_path' },
        })
      );
      expect(stopped.by.connection).toBe('fail');
      expect(stopped.report.next_steps).toContain('pnpm surfaces start -- --surface slack-bridge');
    });

    it('fails when running but unhealthy', () => {
      const { by, report } = sev(
        imessage({ connection: { running: true, pid: 7, health: 'unhealthy', detail: 'http_503' } })
      );
      expect(by.connection).toBe('fail');
      expect(report.next_steps).toContain('pnpm surfaces repair -- --surface imessage-bridge');
    });

    it('accepts an externally started surface that answers its health probe', () => {
      expect(
        sev(imessage({ connection: { running: false, health: 'healthy', detail: 'http_200' } })).by
          .connection
      ).toBe('ok');
    });

    it('fails when the runtime is not in the manifest', () => {
      expect(sev(slack({ manifest: { registered: false, enabled: false } })).by.connection).toBe(
        'fail'
      );
    });
  });

  describe('allowlist', () => {
    it('warns when unconfigured (open) and when it contains "*"', () => {
      expect(
        sev(slack({ allowlist: { configured: false, source: 'default', wildcard: false } })).by
          .allowlist
      ).toBe('warn');
      expect(
        sev(slack({ allowlist: { configured: true, source: 'common', wildcard: true } })).by
          .allowlist
      ).toBe('warn');
    });

    it('fails when configured but invalid', () => {
      const { by } = sev(
        slack({ allowlist: { configured: true, source: 'invalid', wildcard: false } })
      );
      expect(by.allowlist).toBe('fail');
    });
  });
});

describe('buildSurfacesDoctorReport (MSG-02)', () => {
  it('rolls up the worst severity and prefixes check ids by surface', () => {
    const report = buildSurfacesDoctorReport({
      slack: buildSurfaceReadinessReport(slack()),
      imessage: buildSurfaceReadinessReport(
        imessage({ allowlist: { configured: false, source: 'default', wildcard: false } })
      ),
    });
    expect(report.status).toBe('warn');
    expect(report.checks.map((c) => c.id)).toContain('imessage.allowlist');
    expect(report.surfaces.slack.status).toBe('ok');
    expect(readinessExitCode(report.status)).toBe(0);

    const text = formatSurfacesDoctorReport(report);
    expect(text).toMatch(/^surfaces doctor: warn/);
    expect(text).toMatch(/imessage: warn/);
    expect(text).toMatch(/\[warn\] allowlist:/);
  });
});
