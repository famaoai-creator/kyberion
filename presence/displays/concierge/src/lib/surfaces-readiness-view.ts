/**
 * MSG-04 — Concierge projection of the surfaces doctor report.
 *
 * Pure view-model: takes the shared OperatorReadinessReport shape (from
 * `pnpm surfaces doctor --json` / scripts/surface/surface-readiness.ts) and
 * returns rows suitable for settings / ops without navigating the operator.
 */
import type {
  OperatorReadinessReport,
  OperatorReadinessSeverity,
} from '@agent/core/contracts/readiness-report';

export type SurfacesReadinessRow = {
  surface: string;
  status: OperatorReadinessSeverity;
  summary: string;
  next?: string;
  checks: Array<{ id: string; severity: OperatorReadinessSeverity; summary: string }>;
};

export type SurfacesReadinessView = {
  status: OperatorReadinessSeverity;
  next_steps: string[];
  rows: SurfacesReadinessRow[];
};

function isSeverity(value: unknown): value is OperatorReadinessSeverity {
  return value === 'ok' || value === 'warn' || value === 'fail';
}

/**
 * Project a surfaces doctor JSON body. Accepts either the roll-up report with
 * a `surfaces` map, or a single-surface report (then `surface` defaults to `all`).
 */
export function projectSurfacesReadinessView(
  report: OperatorReadinessReport & {
    surfaces?: Record<string, OperatorReadinessReport>;
  }
): SurfacesReadinessView {
  const status = isSeverity(report.status) ? report.status : 'fail';
  const next_steps = Array.isArray(report.next_steps)
    ? report.next_steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const surfaces = report.surfaces;
  const rows: SurfacesReadinessRow[] = [];
  if (surfaces && typeof surfaces === 'object') {
    for (const [surface, entry] of Object.entries(surfaces)) {
      if (!entry || typeof entry !== 'object') continue;
      const entryStatus = isSeverity(entry.status) ? entry.status : 'fail';
      const checks = Array.isArray(entry.checks)
        ? entry.checks
            .filter((c) => c && typeof c === 'object')
            .map((c) => ({
              id: String((c as { id?: unknown }).id ?? ''),
              severity: isSeverity((c as { severity?: unknown }).severity)
                ? (c as { severity: OperatorReadinessSeverity }).severity
                : ('fail' as const),
              summary: String((c as { summary?: unknown }).summary ?? ''),
            }))
            .filter((c) => c.id)
        : [];
      const firstBad = checks.find((c) => c.severity !== 'ok');
      const next =
        typeof entry.next_steps?.[0] === 'string'
          ? entry.next_steps[0]
          : firstBad &&
              typeof (entry.checks as Array<{ next?: string }> | undefined)?.find?.((c) => c.next)
                ?.next === 'string'
            ? (entry.checks as Array<{ next?: string }>).find((c) => c.next)?.next
            : undefined;
      rows.push({
        surface,
        status: entryStatus,
        summary: firstBad?.summary ?? `${surface} ${entryStatus}`,
        ...(next ? { next } : {}),
        checks,
      });
    }
  } else {
    const checks = Array.isArray(report.checks)
      ? report.checks
          .filter((c) => c && typeof c.id === 'string')
          .map((c) => ({
            id: c.id,
            severity: isSeverity(c.severity) ? c.severity : ('fail' as const),
            summary: String(c.summary ?? ''),
          }))
      : [];
    rows.push({
      surface: 'all',
      status,
      summary: checks.find((c) => c.severity !== 'ok')?.summary ?? `surfaces ${status}`,
      ...(next_steps[0] ? { next: next_steps[0] } : {}),
      checks,
    });
  }
  return { status, next_steps, rows };
}
