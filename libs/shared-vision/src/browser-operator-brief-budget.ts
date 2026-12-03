/** Brief step / time budget parsing and effective-budget resolution (BR-P0-04). */
import { BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS } from './browser-operator-drive.js';
import type { BrowserOperatorBrief } from './browser-operator-delegation-types.js';

export function parseBriefBudget(
  value: unknown,
  field: 'max_steps' | 'timeout_sec',
  rule: { integer: boolean; limit: number }
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > rule.limit ||
    (rule.integer && !Number.isInteger(value))
  ) {
    throw new Error(
      `[BROWSER_OPERATOR_INVALID] brief.${field} must be a positive ${rule.integer ? 'integer' : 'number'} <= ${rule.limit}`
    );
  }
  return value;
}

/**
 * Effective step budget for a drive: the caller's request (default 8) capped by
 * the brief's own `max_steps` — a caller can lower the brief's budget, never
 * raise it (BR-P0-04).
 */
export function resolveBrowserOperatorMaxSteps(
  brief: Pick<BrowserOperatorBrief, 'max_steps'>,
  requested?: number
): number {
  const base = Math.max(
    1,
    requested ?? brief.max_steps ?? BROWSER_OPERATOR_DRIVE_DEFAULT_MAX_STEPS
  );
  return brief.max_steps !== undefined ? Math.min(base, brief.max_steps) : base;
}
