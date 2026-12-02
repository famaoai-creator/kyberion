import { afterEach, describe, expect, it } from 'vitest';
import { setRegisteredEnv } from '@agent/core/foundation/env';
import * as path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeRmSync, safeStat, safeWriteFile } from '@agent/core/secure-io';
import { recordDaemonHeartbeat } from '@agent/core/daemon-heartbeat';
import {
  collectSurfaceActivityFacts,
  collectSurfaceReadinessFacts,
  doctorSurfaces,
  normalizeSurfaceRuntimeArgs,
} from './surface_runtime.js';

describe('surfaces doctor (MSG-02)', () => {
  const previousAllowlists = process.env.KYBERION_SURFACE_ALLOWLISTS;
  afterEach(() => {
    if (previousAllowlists === undefined) delete process.env.KYBERION_SURFACE_ALLOWLISTS;
    else setRegisteredEnv('KYBERION_SURFACE_ALLOWLISTS', previousAllowlists);
  });

  it('routes `doctor` as a surface-runtime action', () => {
    expect(normalizeSurfaceRuntimeArgs(['doctor', '--surface', 'slack'])).toEqual([
      '--action',
      'doctor',
      '--surface',
      'slack',
    ]);
  });

  it('reports slack and imessage with binding, connection and allowlist checks', async () => {
    const report = await doctorSurfaces();
    expect(Object.keys(report.surfaces).sort()).toEqual(['imessage', 'slack']);
    for (const sub of Object.values(report.surfaces)) {
      expect(sub.checks.map((c) => c.id)).toEqual(['binding', 'connection', 'allowlist']);
    }
    expect(['ok', 'warn', 'fail']).toContain(report.status);
  });

  it('narrows to one surface by name or runtime id and rejects unknown names', async () => {
    expect(Object.keys((await doctorSurfaces('slack')).surfaces)).toEqual(['slack']);
    expect(Object.keys((await doctorSurfaces('imessage-bridge')).surfaces)).toEqual(['imessage']);
    await expect(doctorSurfaces('telegram')).rejects.toThrow(/doctor supports/);
  });

  it('reads the allowlist state from the shared surface policy', async () => {
    setRegisteredEnv('KYBERION_SURFACE_ALLOWLISTS', '{"slack":["U123"],"imessage":["*"]}');
    const slack = await collectSurfaceReadinessFacts('slack');
    expect(slack.allowlist).toEqual({ configured: true, source: 'common', wildcard: false });
    const imessage = await collectSurfaceReadinessFacts('imessage');
    expect(imessage.allowlist).toEqual({ configured: true, source: 'common', wildcard: true });

    setRegisteredEnv('KYBERION_SURFACE_ALLOWLISTS', '{not json');
    expect((await collectSurfaceReadinessFacts('slack')).allowlist.source).toBe('invalid');
  });

  it('takes configured/source from describeSurfaceAllowlistConfiguration (MSG-03)', async () => {
    setRegisteredEnv('KYBERION_SURFACE_ALLOWLISTS', '{"slack":["U123"]}');
    const { describeSurfaceAllowlistConfiguration } =
      await import('@agent/core/surface/surface-access-policy');
    for (const surface of ['slack', 'imessage'] as const) {
      const described = describeSurfaceAllowlistConfiguration(surface);
      const facts = await collectSurfaceReadinessFacts(surface);
      expect({ configured: facts.allowlist.configured, source: facts.allowlist.source }).toEqual(
        described
      );
    }
    // A surface the policy has no entry for is reported unconfigured, never wildcard.
    expect((await collectSurfaceReadinessFacts('imessage')).allowlist.wildcard).toBe(false);
  });

  it('collects heartbeat age and last-activity from the existing stores (MSG-03b)', () => {
    const root = pathResolver.shared('tmp/surface-activity-test');
    safeRmSync(root, { recursive: true, force: true });
    safeMkdir(root, { recursive: true });
    try {
      // Nothing recorded yet → no evidence, not a failure.
      expect(
        collectSurfaceActivityFacts('slack-bridge', {
          logPath: path.join(root, 'absent.log'),
          heartbeatRoot: path.join(root, 'hb'),
        })
      ).toEqual({});

      const logPath = path.join(root, 'slack-bridge.log');
      safeWriteFile(logPath, 'delivered\n', { encoding: 'utf8' });
      const mtime = safeStat(logPath).mtimeMs;
      const hbRoot = path.join(root, 'hb');
      recordDaemonHeartbeat(
        'slack-bridge',
        { status: 'running' },
        {
          rootDir: hbRoot,
          now: new Date(mtime),
        }
      );
      const activity = collectSurfaceActivityFacts('slack-bridge', {
        logPath,
        heartbeatRoot: hbRoot,
        now: new Date(mtime + 5 * 60_000),
      });
      expect(activity.last_activity_at).toBe(new Date(mtime).toISOString());
      expect(Math.abs(activity.last_activity_age_ms! - 5 * 60_000)).toBeLessThan(2);
      // Default staleness is 3 minutes: a 5-minute-old heartbeat is stale.
      expect(activity.heartbeat?.status).toBe('stale');
      expect(Math.abs(activity.heartbeat!.age_ms! - 5 * 60_000)).toBeLessThan(2);
    } finally {
      safeRmSync(root, { recursive: true, force: true });
    }
  });
});
