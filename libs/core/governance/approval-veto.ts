import type { AutonomousOpsPolicy } from './autonomous-ops-policy.js';
import type { ApprovalRequestRecord } from './approval-store.js';

/**
 * Autonomous-operation P1-7: the veto window ("silence is consent, but only
 * silence the operator could actually hear").
 *
 * A veto-level request proceeds on its own once its window elapses without an
 * objection. The window is safety-first by construction:
 *
 *  - the clock starts only when a surface bridge confirms the notification was
 *    delivered (`recordApprovalDeliveryReceipt`), never when it was queued;
 *  - only minutes inside the operator's active hours count;
 *  - a notification not delivered within the delivery grace falls back to an
 *    ordinary human decision — it can never auto-proceed afterwards;
 *  - shadow windows record "would have proceeded" and leave the request for a
 *    human, so the operator's real decision can be compared (P1-10).
 */

export type ActiveHours = NonNullable<AutonomousOpsPolicy['active_hours']>;

export interface ApprovalVetoWindow {
  /** Active-hours minutes of silence after delivery before the request proceeds. */
  windowMinutes: number;
  activeHours?: ActiveHours;
  /** The notification must be delivered before this instant, or the request becomes a decision. */
  deliveryDeadlineAt: string;
  deliveredAt?: string;
  /** Computed on delivery: when silence becomes consent. */
  proceedsAt?: string;
  /** Shadow windows never decide; they only record that the request would have proceeded. */
  shadow?: boolean;
  /** Set once the window can no longer auto-proceed; the request then waits for a human. */
  fallback?: 'undelivered';
  shadowElapsedAt?: string;
  /**
   * The payload the notification announced: silence consents to exactly this
   * payload. A call carrying a different hash is a different announcement and
   * gets its own request — the window never covers it.
   */
  payloadHash?: string;
  /** The operation the window binds; a different operation is a different announcement. */
  effectBinding?: string;
}

export type VetoWindowState =
  'awaiting_delivery' | 'counting' | 'elapsed' | 'elapsed_shadow' | 'undelivered';

export const DEFAULT_VETO_DELIVERY_GRACE_MINUTES = 30;
export const VETO_WINDOW_DECIDER = 'policy:veto-window';
export const APPROVAL_DELIVERY_CORRELATION = /^approval:([a-z][a-z0-9-]{0,63}):([0-9a-f-]{36})$/i;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE_MS = 60_000;
// Bounds the search for a deadline; a window that cannot fit is treated as never elapsing.
const MAX_SCAN_MINUTES = 60 * 24 * 60;

function parseHhMm(value: string): number {
  const match = HH_MM.exec(value);
  if (!match) throw new Error(`[POLICY_VIOLATION] Invalid active-hours time: ${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function localMinuteOfDay(ms: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

/** True when the minute starting at `ms` lies inside the active hours (end exclusive). */
export function isWithinActiveHours(ms: number, activeHours?: ActiveHours): boolean {
  if (!activeHours) return true;
  const start = parseHhMm(activeHours.start);
  const end = parseHhMm(activeHours.end);
  if (start === end) return true;
  const minute = localMinuteOfDay(ms, activeHours.timezone);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * The instant at which `windowMinutes` active minutes have passed since `startMs`.
 * Minutes outside the active hours pause the clock. Returns null when the window
 * cannot complete within the scan bound (e.g. an empty active-hours range).
 */
export function computeVetoDeadline(
  startMs: number,
  windowMinutes: number,
  activeHours?: ActiveHours
): Date | null {
  const minutes = Math.max(0, Math.ceil(windowMinutes));
  if (!activeHours) return new Date(startMs + minutes * MINUTE_MS);
  let cursor = Math.ceil(startMs / MINUTE_MS) * MINUTE_MS;
  let counted = 0;
  for (let scanned = 0; counted < minutes; scanned += 1) {
    if (scanned >= MAX_SCAN_MINUTES) return null;
    if (isWithinActiveHours(cursor, activeHours)) counted += 1;
    cursor += MINUTE_MS;
  }
  return new Date(cursor);
}

export function buildVetoWindow(params: {
  windowMinutes: number;
  activeHours?: ActiveHours;
  shadow?: boolean;
  deliveryGraceMinutes?: number;
  now?: number;
}): ApprovalVetoWindow {
  if (!Number.isFinite(params.windowMinutes) || params.windowMinutes <= 0) {
    throw new Error('[POLICY_VIOLATION] Veto window requires a positive window length');
  }
  const now = params.now ?? Date.now();
  const grace = params.deliveryGraceMinutes ?? DEFAULT_VETO_DELIVERY_GRACE_MINUTES;
  return {
    windowMinutes: params.windowMinutes,
    ...(params.activeHours ? { activeHours: params.activeHours } : {}),
    deliveryDeadlineAt: new Date(now + grace * MINUTE_MS).toISOString(),
    ...(params.shadow ? { shadow: true } : {}),
  };
}

function parseInstant(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Pure state of a veto window at `now`; malformed timestamps never read as elapsed. */
export function evaluateVetoWindow(veto: ApprovalVetoWindow, now = Date.now()): VetoWindowState {
  if (veto.fallback) return 'undelivered';
  if (!veto.deliveredAt) {
    const deliveryDeadline = parseInstant(veto.deliveryDeadlineAt);
    return !Number.isFinite(deliveryDeadline) || deliveryDeadline <= now
      ? 'undelivered'
      : 'awaiting_delivery';
  }
  const proceedsAt = parseInstant(veto.proceedsAt);
  if (!Number.isFinite(proceedsAt) || proceedsAt > now) return 'counting';
  return veto.shadow ? 'elapsed_shadow' : 'elapsed';
}

/** The outbox correlation id that lets a delivery receipt find its approval request. */
export function approvalDeliveryCorrelationId(
  record: Pick<ApprovalRequestRecord, 'storageChannel' | 'id'>
): string {
  return `approval:${record.storageChannel}:${record.id}`;
}
