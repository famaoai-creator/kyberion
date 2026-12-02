/**
 * Terminal daemon doctor (PTY-04): turns raw daemon facts into the shared
 * `ok | warn | fail` readiness report (XC-02). Pure — fact collection lives
 * in terminal_session_cli.ts, next to the paths it owns.
 */
import {
  buildReadinessReport,
  type OperatorReadinessCheck,
  type OperatorReadinessReport,
} from '@agent/core/contracts/readiness-report';

export interface TerminalDoctorFacts {
  /** Recorded pid from the pidfile, or null when absent/unreadable. */
  pid: number | null;
  pidAlive: boolean;
  /** False for Windows named pipes, where presence is only observable via ping. */
  socketIsFilesystem: boolean;
  socketPresent: boolean;
  /** null = not attempted (nothing to ping). */
  ping: { ok: boolean; error?: string; sessions?: number } | null;
  actuatorBundlePresent: boolean;
  paths: { pidfile: string; socket: string; actuator: string; logfile: string | null };
}

const START_HINT = 'pnpm terminal list   # starts the resident daemon on demand';
const RESTART_HINT = 'pnpm terminal stop && pnpm terminal list   # clear stale state and restart';

export function buildTerminalDoctorReport(facts: TerminalDoctorFacts): OperatorReadinessReport {
  const checks: OperatorReadinessCheck[] = [];
  const running = facts.pid !== null && facts.pidAlive;

  checks.push(
    facts.actuatorBundlePresent
      ? {
          id: 'actuator_bundle',
          severity: 'ok',
          summary: 'terminal actuator bundle is built',
          evidence: { path: facts.paths.actuator },
        }
      : {
          id: 'actuator_bundle',
          severity: 'fail',
          summary: 'terminal actuator bundle is missing; the daemon cannot start',
          next: 'pnpm build:actuators',
          evidence: { path: facts.paths.actuator },
        }
  );

  if (running) {
    checks.push({
      id: 'pidfile',
      severity: 'ok',
      summary: `daemon pid ${facts.pid} is alive`,
      evidence: { pid: facts.pid, path: facts.paths.pidfile },
    });
  } else if (facts.pid !== null) {
    checks.push({
      id: 'pidfile',
      severity: 'warn',
      summary: `pidfile names pid ${facts.pid} but that process is gone (stale pidfile)`,
      next: RESTART_HINT,
      evidence: { pid: facts.pid, path: facts.paths.pidfile },
    });
  } else {
    checks.push({
      id: 'pidfile',
      severity: 'warn',
      summary: 'no daemon pidfile; the daemon is not running (PTY sessions do not persist)',
      next: START_HINT,
      evidence: { path: facts.paths.pidfile },
    });
  }

  const socketKnown = facts.socketIsFilesystem;
  if (running && socketKnown && !facts.socketPresent) {
    checks.push({
      id: 'socket',
      severity: 'fail',
      summary: 'daemon is alive but its IPC socket is missing',
      next: RESTART_HINT,
      evidence: { path: facts.paths.socket },
    });
  } else if (!running && facts.socketPresent) {
    checks.push({
      id: 'socket',
      severity: 'warn',
      summary: 'IPC socket exists without a live daemon (stale socket)',
      next: RESTART_HINT,
      evidence: { path: facts.paths.socket },
    });
  } else if (!running) {
    checks.push({
      id: 'socket',
      severity: 'warn',
      summary: 'no IPC socket; the daemon is not running',
      next: START_HINT,
      evidence: { path: facts.paths.socket },
    });
  } else {
    checks.push({
      id: 'socket',
      severity: 'ok',
      summary: socketKnown
        ? 'IPC socket is present'
        : 'IPC endpoint is a named pipe (checked by ping)',
      evidence: { path: facts.paths.socket },
    });
  }

  if (facts.ping === null) {
    checks.push({
      id: 'ping',
      severity: 'warn',
      summary: 'ping skipped: nothing is listening',
      next: START_HINT,
    });
  } else if (facts.ping.ok) {
    checks.push({
      id: 'ping',
      severity: 'ok',
      summary:
        facts.ping.sessions !== undefined
          ? `daemon answered (${facts.ping.sessions} session${facts.ping.sessions === 1 ? '' : 's'})`
          : 'daemon answered',
      ...(facts.ping.sessions !== undefined ? { evidence: { sessions: facts.ping.sessions } } : {}),
    });
  } else {
    checks.push({
      id: 'ping',
      severity: running ? 'fail' : 'warn',
      summary: `daemon did not answer a list request${facts.ping.error ? `: ${facts.ping.error}` : ''}`,
      next: RESTART_HINT,
      ...(facts.paths.logfile ? { evidence: { logfile: facts.paths.logfile } } : {}),
    });
  }

  return buildReadinessReport(checks, {
    surface: 'terminal',
    pid: facts.pid,
    socket: facts.paths.socket,
  });
}

const SYMBOL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' } as const;

export function formatTerminalDoctorReport(report: OperatorReadinessReport): string {
  const lines = [`terminal doctor: ${report.status}`];
  for (const check of report.checks) {
    lines.push(`  [${SYMBOL[check.severity]}] ${check.id}: ${check.summary}`);
  }
  if (report.next_steps.length > 0) {
    lines.push('next:');
    for (const step of report.next_steps) lines.push(`  ${step}`);
  }
  return lines.join('\n');
}
