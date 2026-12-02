import { describe, expect, it } from 'vitest';
import {
  buildReadinessReport,
  nextStepsFromReadinessChecks,
  readinessExitCode,
  readinessSeverityFromPreflightStatus,
  summarizeReadinessChecks,
  worstReadinessSeverity,
  type OperatorReadinessCheck,
} from './readiness-report.js';

describe('operator readiness-report contract (XC-02)', () => {
  const checks: OperatorReadinessCheck[] = [
    { id: 'host', severity: 'ok', summary: 'host present' },
    {
      id: 'heartbeat',
      severity: 'warn',
      summary: 'heartbeat stale',
      next: 'Open the Side Panel once',
    },
    {
      id: 'binding',
      severity: 'fail',
      summary: 'token missing',
      next: 'Run pnpm kyberion service bind …',
    },
  ];

  it('ranks severities and summarizes checks', () => {
    expect(worstReadinessSeverity('ok', 'warn')).toBe('warn');
    expect(worstReadinessSeverity('warn', 'fail')).toBe('fail');
    expect(summarizeReadinessChecks([])).toBe('ok');
    expect(summarizeReadinessChecks(checks)).toBe('fail');
  });

  it('builds a report with deduped next steps and extras', () => {
    const report = buildReadinessReport(checks, { checkout_root: '/tmp/kyberion' });
    expect(report.status).toBe('fail');
    expect(report.next_steps).toEqual([
      'Open the Side Panel once',
      'Run pnpm kyberion service bind …',
    ]);
    expect(report.checkout_root).toBe('/tmp/kyberion');
    expect(nextStepsFromReadinessChecks([{ id: 'a', severity: 'ok', summary: 'fine' }])).toEqual(
      []
    );
  });

  it('maps preflight statuses and exit codes', () => {
    expect(readinessSeverityFromPreflightStatus('pass')).toBe('ok');
    expect(readinessSeverityFromPreflightStatus('operator_action_required')).toBe('warn');
    expect(readinessSeverityFromPreflightStatus('operator_confirmation_required')).toBe('warn');
    expect(readinessSeverityFromPreflightStatus('fail')).toBe('fail');
    expect(readinessExitCode('ok')).toBe(0);
    expect(readinessExitCode('warn')).toBe(0);
    expect(readinessExitCode('fail')).toBe(1);
  });
});
