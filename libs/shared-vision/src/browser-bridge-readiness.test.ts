import { beforeEach, describe, expect, it } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import { safeUnlinkSync } from '@agent/core/secure-io';
import path from 'node:path';
import {
  diagnoseBrowserBridgeReadiness,
  formatBrowserBridgeReadinessHint,
  loadBrowserBridgeHostHeartbeat,
  touchBrowserBridgeHostHeartbeat,
} from './browser-bridge-readiness.js';
import { BROWSER_BRIDGE_MAILBOX_ROOT } from './browser-bridge-mailbox.js';

function heartbeatFile(): string {
  return pathResolver.rootResolve(
    path.posix.join(BROWSER_BRIDGE_MAILBOX_ROOT, 'personal', 'shared', '_host-heartbeat.json')
  );
}

describe('browser-bridge-readiness', () => {
  beforeEach(() => {
    try {
      safeUnlinkSync(heartbeatFile());
    } catch {
      /* missing is fine */
    }
  });

  it('writes and loads a host heartbeat for this checkout', () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const written = touchBrowserBridgeHostHeartbeat({
      source: 'poll_requests',
      now,
      root: pathResolver.rootDir(),
    });
    expect(written.kind).toBe('browser-bridge-host-heartbeat.v1');
    expect(written.polled_at).toBe(now.toISOString());
    expect(loadBrowserBridgeHostHeartbeat()?.root).toBe(pathResolver.rootDir());
  });

  it('fails doctor when no heartbeat has been seen', () => {
    const report = diagnoseBrowserBridgeReadiness({
      now: new Date('2026-12-01T10:00:00.000Z'),
    });
    expect(report.heartbeat).toBeNull();
    expect(report.checks.some((c) => c.id === 'heartbeat' && c.severity === 'fail')).toBe(true);
    expect(report.status).toBe('fail');
    expect(formatBrowserBridgeReadinessHint(report)).toContain('readiness=fail');
  });

  it('reports ok when a fresh matching heartbeat exists', () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    touchBrowserBridgeHostHeartbeat({
      source: 'poll_requests',
      now,
      root: pathResolver.rootDir(),
    });
    const report = diagnoseBrowserBridgeReadiness({ now });
    expect(report.status).toBe('ok');
    expect(report.checks.find((c) => c.id === 'heartbeat')?.severity).toBe('ok');
    expect(report.next_steps).toEqual([]);
    expect(formatBrowserBridgeReadinessHint(report)).not.toMatch(
      /このタブを接続|connect this tab/i
    );
  });

  it('warns when heartbeat is stale but root matches', () => {
    const polled = new Date('2026-12-01T10:00:00.000Z');
    touchBrowserBridgeHostHeartbeat({
      source: 'poll_requests',
      now: polled,
      root: pathResolver.rootDir(),
    });
    const report = diagnoseBrowserBridgeReadiness({
      now: new Date('2026-12-01T10:05:00.000Z'),
      staleMs: 60_000,
    });
    expect(report.status).toBe('warn');
    expect(report.checks.some((c) => c.id === 'heartbeat_stale')).toBe(true);
  });

  it('fails when heartbeat root differs from this checkout', () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    touchBrowserBridgeHostHeartbeat({
      source: 'poll_requests',
      now,
      root: '/tmp/other-kyberion-checkout',
    });
    const report = diagnoseBrowserBridgeReadiness({ now });
    expect(report.status).toBe('fail');
    expect(report.checks.some((c) => c.id === 'heartbeat_root' && c.severity === 'fail')).toBe(
      true
    );
  });
});
