import { isOperationsHalted } from './operations-halt.js';
import type { GovernedArtifactRole } from '../workforce/artifact-store.js';
import {
  appendLocatedApprovalEvent,
  locateApprovalRequest,
  writeLocatedApprovalRequest,
} from './approval-store-location.js';
import {
  withApprovalRecordLock,
  decideApprovalRequestUnderLock,
  listApprovalRequests,
  type ApprovalRequestRecord,
} from './approval-store.js';
import {
  APPROVAL_DELIVERY_CORRELATION,
  VETO_WINDOW_DECIDER,
  computeVetoDeadline,
  evaluateVetoWindow,
} from './approval-veto.js';
import { nowIso } from '../foundation/time.js';

export * from './approval-veto.js';

type LocatedRequest = NonNullable<ReturnType<typeof locateApprovalRequest>>;

/**
 * Run a veto transition under the record lock on a FRESH read of the record
 * (never a caller's possibly stale copy, which could flip a decided request
 * back to pending), writing it back where it is stored (system tree or its
 * tenant partition, approval-store-location.ts). Null when the record is gone.
 */
function withLockedVetoRecord<T>(
  role: GovernedArtifactRole,
  ref: { storageChannel: string; requestId: string },
  fn: (located: LocatedRequest) => T
): T | null {
  return withApprovalRecordLock(
    role,
    { channel: ref.storageChannel, storageChannel: ref.storageChannel, requestId: ref.requestId },
    () => {
      const located = locateApprovalRequest(ref.storageChannel, ref.requestId);
      return located ? fn(located) : null;
    }
  );
}

function persistWithEvent(
  role: GovernedArtifactRole,
  located: LocatedRequest,
  record: ApprovalRequestRecord,
  event: string,
  extra: Record<string, unknown> = {}
): void {
  writeLocatedApprovalRequest(role, located, record);
  appendLocatedApprovalEvent(role, located, {
    ts: nowIso(),
    event,
    request_id: record.id,
    correlation_id: record.correlationId,
    channel: record.channel,
    thread_ts: record.threadTs,
    ...extra,
  });
}

function parseInstant(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Start the veto clock for a request whose notification reached the operator.
 * Idempotent: the first delivery wins, and a request past its delivery deadline
 * stays a human decision even if a late delivery arrives.
 */
export function markApprovalNotificationDelivered(
  role: GovernedArtifactRole,
  params: { storageChannel: string; requestId: string; deliveredAt?: string }
): ApprovalRequestRecord | null {
  return withLockedVetoRecord(role, params, (located) => {
    const record = located.record;
    if (!record.veto || record.status !== 'pending' || record.veto.deliveredAt) return record;
    const deliveredMs = parseInstant(params.deliveredAt ?? nowIso());
    if (!Number.isFinite(deliveredMs)) return record;
    // A stamp before the request existed is invalid — backdating would
    // collapse the whole window into 'elapsed'. Leave the clock unset
    // (fail-closed: undelivered falls back to a human decision). A stamp in
    // the future is harmless — it can only delay proceedsAt, never consent
    // early — so no upper bound is enforced here.
    const requestedMs = parseInstant(record.requestedAt);
    if (deliveredMs < requestedMs) return record;
    if (evaluateVetoWindow(record.veto, deliveredMs) === 'undelivered') {
      return fallBackToDecisionUnlocked(role, located, record);
    }
    const proceedsAt = computeVetoDeadline(
      deliveredMs,
      record.veto.windowMinutes,
      record.veto.activeHours
    );
    const updated: ApprovalRequestRecord = {
      ...record,
      veto: {
        ...record.veto,
        deliveredAt: new Date(deliveredMs).toISOString(),
        ...(proceedsAt ? { proceedsAt: proceedsAt.toISOString() } : {}),
      },
    };
    if (!proceedsAt) return fallBackToDecisionUnlocked(role, located, updated);
    persistWithEvent(role, located, updated, 'notification_delivered', {
      delivered_at: updated.veto?.deliveredAt,
      proceeds_at: updated.veto?.proceedsAt,
    });
    return updated;
  });
}

/** Caller holds the record lock and passes the fresh record (or a fresh-derived update). */
function fallBackToDecisionUnlocked(
  role: GovernedArtifactRole,
  located: LocatedRequest,
  record: ApprovalRequestRecord
): ApprovalRequestRecord {
  if (!record.veto || record.veto.fallback || record.status !== 'pending') return record;
  const updated: ApprovalRequestRecord = {
    ...record,
    veto: { ...record.veto, fallback: 'undelivered' },
  };
  persistWithEvent(role, located, updated, 'veto_window_fallback', { reason: 'undelivered' });
  return updated;
}

/**
 * Surface-delivery hook: when an outbox message tagged with an approval
 * correlation id is delivered, start that request's veto clock. Never throws —
 * a receipt failure must not fail the delivery that already happened.
 */
export function recordApprovalDeliveryReceipt(
  message: { correlation_id?: string },
  deliveredAt: string = nowIso()
): void {
  const match = APPROVAL_DELIVERY_CORRELATION.exec(message.correlation_id ?? '');
  if (!match) return;
  try {
    markApprovalNotificationDelivered('surface_runtime', {
      storageChannel: match[1].toLowerCase(),
      requestId: match[2].toLowerCase(),
      deliveredAt,
    });
  } catch {
    /* observability of the veto clock must never break delivery */
  }
}

export interface VetoWindowTickResult {
  proceeded: ApprovalRequestRecord[];
  shadowElapsed: ApprovalRequestRecord[];
  fellBack: ApprovalRequestRecord[];
  /** Requests the tick could not settle (e.g. expired meanwhile); the rest still advance. */
  errors: Array<{ requestId: string; error: string }>;
}

/**
 * Advance every pending veto window. Elapsed windows are decided `approved` by
 * the policy (a service, never presented as a human); undelivered ones become
 * human decisions; shadow windows are only recorded.
 */
export function tickVetoWindows(
  role: GovernedArtifactRole,
  params: { now?: number; storageChannels?: string[] } = {}
): VetoWindowTickResult {
  const now = params.now ?? Date.now();
  const result: VetoWindowTickResult = {
    proceeded: [],
    shadowElapsed: [],
    fellBack: [],
    errors: [],
  };
  // P1-9: a halt freezes the clock's consequences — silent consent must not
  // turn into action while the operator has stopped everything.
  if (isOperationsHalted()) return result;
  const pending = listApprovalRequests({
    status: 'pending',
    ...(params.storageChannels ? { storageChannels: params.storageChannels } : {}),
  });
  for (const record of pending) {
    if (!record.veto) continue;
    try {
      // The listing is only a pre-filter: the window is re-evaluated on the
      // fresh record under its lock, and an elapsed window is decided in that
      // same locked step — a fallback or decision recorded in between wins.
      const listed = evaluateVetoWindow(record.veto, now);
      if (listed !== 'undelivered' && listed !== 'elapsed_shadow' && listed !== 'elapsed') continue;
      const ref = { storageChannel: record.storageChannel, requestId: record.id };
      const outcome = withLockedVetoRecord(
        role,
        ref,
        (
          located
        ): {
          kind: keyof Omit<VetoWindowTickResult, 'errors'>;
          record: ApprovalRequestRecord;
        } | null => {
          const fresh = located.record;
          if (fresh.status !== 'pending' || !fresh.veto) return null;
          const veto = fresh.veto;
          const state = evaluateVetoWindow(veto, now);
          if (state === 'undelivered' && !veto.fallback) {
            return { kind: 'fellBack', record: fallBackToDecisionUnlocked(role, located, fresh) };
          }
          if (state === 'elapsed_shadow' && !veto.shadowElapsedAt) {
            const next: ApprovalRequestRecord = {
              ...fresh,
              veto: { ...veto, shadowElapsedAt: new Date(now).toISOString() },
            };
            persistWithEvent(role, located, next, 'veto_window_elapsed_shadow', {
              proceeds_at: veto.proceedsAt,
            });
            return { kind: 'shadowElapsed', record: next };
          }
          if (state === 'elapsed') {
            return {
              kind: 'proceeded',
              record: decideApprovalRequestUnderLock(role, {
                channel: fresh.channel,
                storageChannel: fresh.storageChannel,
                requestId: fresh.id,
                decision: 'approved',
                decidedBy: VETO_WINDOW_DECIDER,
                decidedByType: 'service',
                authenticated: false,
                note: `no objection within ${veto.windowMinutes} active minutes after delivery`,
              }),
            };
          }
          return null;
        }
      );
      if (outcome) result[outcome.kind].push(outcome.record);
    } catch (error) {
      result.errors.push({
        requestId: record.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
