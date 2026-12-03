/**
 * Shared operator readiness / doctor report contract (XC-02).
 *
 * Every surface doctor (browser bridge, desktop permissions, voice, terminal,
 * Slack/iMessage, meeting) projects the same severity vocabulary so CLI exit
 * codes and Concierge banners stay consistent.
 *
 * Named `OperatorReadiness*` to stay distinct from daemon `ReadinessReport`
 * (libs/core/daemon/*).
 */

export type OperatorReadinessSeverity = 'ok' | 'warn' | 'fail';

export interface OperatorReadinessCheck {
  id: string;
  severity: OperatorReadinessSeverity;
  summary: string;
  next?: string;
  evidence?: Record<string, unknown>;
}

export interface OperatorReadinessReport {
  status: OperatorReadinessSeverity;
  checks: OperatorReadinessCheck[];
  next_steps: string[];
  /** Surface-specific fields (heartbeat, checkout_root, …) may ride alongside. */
  [key: string]: unknown;
}

const RANK: Record<OperatorReadinessSeverity, number> = { ok: 0, warn: 1, fail: 2 };

export function worstReadinessSeverity(
  a: OperatorReadinessSeverity,
  b: OperatorReadinessSeverity
): OperatorReadinessSeverity {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Collapse check severities into a report status (empty → ok). */
export function summarizeReadinessChecks(
  checks: readonly OperatorReadinessCheck[]
): OperatorReadinessSeverity {
  return checks.reduce<OperatorReadinessSeverity>(
    (acc, check) => worstReadinessSeverity(acc, check.severity),
    'ok'
  );
}

/** Deduped next-step lines from checks that are not ok. */
export function nextStepsFromReadinessChecks(checks: readonly OperatorReadinessCheck[]): string[] {
  const seen = new Set<string>();
  const steps: string[] = [];
  for (const check of checks) {
    if (check.severity === 'ok') continue;
    const next = typeof check.next === 'string' ? check.next.trim() : '';
    if (!next || seen.has(next)) continue;
    seen.add(next);
    steps.push(next);
  }
  return steps;
}

export function buildReadinessReport(
  checks: readonly OperatorReadinessCheck[],
  extras: Record<string, unknown> = {}
): OperatorReadinessReport {
  return {
    status: summarizeReadinessChecks(checks),
    checks: [...checks],
    next_steps: nextStepsFromReadinessChecks(checks),
    ...extras,
  };
}

/**
 * Map meeting-preflight style statuses onto readiness severity.
 * `operator_action_required` is a warn (human gate), not a hard fail.
 */
export function readinessSeverityFromPreflightStatus(status: string): OperatorReadinessSeverity {
  switch (status) {
    case 'pass':
    case 'ok':
    case 'success':
      return 'ok';
    case 'warn':
    case 'warning':
    case 'operator_action_required':
    case 'operator_confirmation_required':
      return 'warn';
    case 'fail':
    case 'failed':
    case 'error':
    case 'denied':
      return 'fail';
    default:
      return 'fail';
  }
}

/** Process exit code: fail → 1, otherwise 0 (warn stays soft). */
export function readinessExitCode(status: OperatorReadinessSeverity): number {
  return status === 'fail' ? 1 : 0;
}
