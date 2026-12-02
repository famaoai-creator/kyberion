import { afterEach, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { readinessExitCode } from '@agent/core/contracts/readiness-report';
import { resolveLocalIpcAddress } from '@agent/core/local-ipc';
import { collectTerminalDoctorFacts } from './terminal_session_cli.js';
import {
  buildTerminalDoctorReport,
  formatTerminalDoctorReport,
  type TerminalDoctorFacts,
} from './terminal_doctor.js';

function facts(overrides: Partial<TerminalDoctorFacts> = {}): TerminalDoctorFacts {
  return {
    pid: 4242,
    pidAlive: true,
    socketIsFilesystem: true,
    socketPresent: true,
    ping: { ok: true, sessions: 2 },
    actuatorBundlePresent: true,
    paths: {
      pidfile: '/r/daemon.pid',
      socket: '/r/terminal-daemon.sock',
      actuator: '/r/index.js',
      logfile: null,
    },
    ...overrides,
  };
}

const sev = (report: ReturnType<typeof buildTerminalDoctorReport>) =>
  Object.fromEntries(report.checks.map((c) => [c.id, c.severity]));

describe('buildTerminalDoctorReport (PTY-04)', () => {
  it('is ok when pidfile, socket and ping all check out', () => {
    const report = buildTerminalDoctorReport(facts());
    expect(report.status).toBe('ok');
    expect(sev(report)).toEqual({
      actuator_bundle: 'ok',
      pidfile: 'ok',
      socket: 'ok',
      ping: 'ok',
    });
    expect(report.next_steps).toEqual([]);
    expect(readinessExitCode(report.status)).toBe(0);
  });

  it('warns (exit 0) when the daemon is simply not running', () => {
    const report = buildTerminalDoctorReport(
      facts({ pid: null, pidAlive: false, socketPresent: false, ping: null })
    );
    expect(report.status).toBe('warn');
    expect(sev(report)).toMatchObject({ pidfile: 'warn', socket: 'warn', ping: 'warn' });
    expect(report.next_steps).toEqual([
      'pnpm terminal list   # starts the resident daemon on demand',
    ]);
    expect(readinessExitCode(report.status)).toBe(0);
  });

  it('warns on a stale pidfile and a stale socket', () => {
    const report = buildTerminalDoctorReport(
      facts({ pidAlive: false, socketPresent: true, ping: { ok: false, error: 'ECONNREFUSED' } })
    );
    expect(report.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'pidfile')?.summary).toMatch(/stale pidfile/);
    expect(report.checks.find((c) => c.id === 'socket')?.summary).toMatch(/stale socket/);
  });

  it('fails when the daemon is alive but the socket is missing', () => {
    const report = buildTerminalDoctorReport(facts({ socketPresent: false, ping: null }));
    expect(report.status).toBe('fail');
    expect(sev(report).socket).toBe('fail');
    expect(readinessExitCode(report.status)).toBe(1);
  });

  it('fails when the daemon is alive but does not answer ping', () => {
    const report = buildTerminalDoctorReport(facts({ ping: { ok: false, error: 'timed out' } }));
    expect(report.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'ping')?.summary).toMatch(/timed out/);
  });

  it('fails when the actuator bundle is missing', () => {
    const report = buildTerminalDoctorReport(facts({ actuatorBundlePresent: false }));
    expect(report.status).toBe('fail');
    expect(report.next_steps).toContain('pnpm build:actuators');
  });

  it('formats a human summary with next steps', () => {
    const text = formatTerminalDoctorReport(
      buildTerminalDoctorReport(
        facts({ pid: null, pidAlive: false, socketPresent: false, ping: null })
      )
    );
    expect(text).toMatch(/^terminal doctor: warn/);
    expect(text).toMatch(/\[warn\] pidfile:/);
    expect(text).toMatch(/next:/);
  });
});

const servers: net.Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('collectTerminalDoctorFacts', () => {
  it('reports "not running" for absent pidfile and socket without throwing', async () => {
    const dir = path.join(os.tmpdir(), `terminal-doctor-${process.pid}-${Date.now()}`);
    const collected = await collectTerminalDoctorFacts({
      sock: path.join(dir, 'missing.sock'),
      pidfile: path.join(dir, 'daemon.pid'),
      actuator: path.join(dir, 'index.js'),
      logfile: path.join(dir, 'daemon.log'),
    });
    expect(collected).toMatchObject({
      pid: null,
      pidAlive: false,
      socketPresent: false,
      ping: null,
      actuatorBundlePresent: false,
    });
    expect(buildTerminalDoctorReport(collected).status).toBe('fail'); // bundle path is fake
  });

  it('pings a live daemon socket and counts its sessions', async () => {
    const sockPath = path.join(
      os.tmpdir(),
      `terminal-doctor-${process.pid}-${Math.random().toString(36).slice(2)}.sock`
    );
    const address = resolveLocalIpcAddress(sockPath);
    const server = net.createServer((conn) => {
      conn.on('data', () => {
        conn.write(`${JSON.stringify({ ok: true, result: { sessions: ['a', 'b', 'c'] } })}\n`);
      });
      conn.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(address, resolve));
    servers.push(server);

    const collected = await collectTerminalDoctorFacts({
      sock: address,
      pidfile: path.join(os.tmpdir(), 'no-such-terminal-doctor.pid'),
      actuator: process.execPath,
    });
    expect(collected.ping).toEqual({ ok: true, sessions: 3 });
    expect(collected.actuatorBundlePresent).toBe(true);
    // Socket answers but there is no live pid: socket reads as stale, ping still ok.
    const report = buildTerminalDoctorReport(collected);
    expect(sev(report).ping).toBe('ok');
    expect(report.status).toBe('warn');
  });
});
