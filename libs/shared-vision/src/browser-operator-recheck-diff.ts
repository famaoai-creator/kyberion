/** Pure recheck-report change detection (BR-P5-04). */
import type { BrowserOperatorReport } from './browser-operator-delegation-types.js';

/** Report fields that restate guidance, not the page — never count as a change. */
const RECHECK_VOLATILE_FIELDS = new Set(['next_recommended', 'stop_reason']);

export interface BrowserOperatorRecheckChange {
  source_job_id: string;
  /** Both runs reported `done`, so the comparison is meaningful. */
  comparable: boolean;
  changed: boolean;
  changes: Array<{ field: string; before: unknown; after: unknown }>;
  /** Why the comparison could not run (`comparable: false`). */
  reason?: string;
}

/**
 * Change detection between two recheck reports (BR-P5-04): what the page
 * reported last time vs now, field by field. Pure — no I/O — so the standing
 * grant a later phase adds can reuse it unchanged.
 */
export function diffBrowserOperatorRecheckReports(
  sourceJobId: string,
  previous: BrowserOperatorReport | undefined,
  next: BrowserOperatorReport | undefined
): BrowserOperatorRecheckChange {
  if (previous?.status !== 'done' || next?.status !== 'done') {
    return {
      source_job_id: sourceJobId,
      comparable: false,
      changed: false,
      changes: [],
      reason: !previous
        ? 'source job has no final report'
        : !next
          ? 'recheck has no final report yet'
          : `a report is not done (source=${previous.status}, recheck=${next.status})`,
    };
  }
  const before = previous.fields ?? {};
  const after = next.fields ?? {};
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => !RECHECK_VOLATILE_FIELDS.has(name))
    .sort();
  const changes = names
    .filter((name) => JSON.stringify(before[name] ?? null) !== JSON.stringify(after[name] ?? null))
    .map((field) => ({ field, before: before[field] ?? null, after: after[field] ?? null }));
  return {
    source_job_id: sourceJobId,
    comparable: true,
    changed: changes.length > 0,
    changes,
  };
}
