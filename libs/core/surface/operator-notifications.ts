import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { pathResolver } from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { parseSafeJsonObjectValue, readJsonIfPresent } from '../foundation/json.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { isVitestProcess } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import { fixedWindowLimiter } from '../foundation/rate-limit.js';
import { loadRuntimeControlPolicy } from '../governance/runtime-control-policy.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeWriteFile,
  safePublishExclusiveFileSync,
  safeUnlinkSync,
} from '../secure-io.js';
import { logger } from '../core.js';
import { t, type VocabularyKey } from '../localization/t.js';
import { formatDiagnostic } from '../logger.js';
import {
  enqueueSurfaceOutboxMessage,
  listSurfaceOutboxMessages,
} from './surface-coordination-store.js';
import type { SurfaceAsyncChannel } from './channel-surface-types.js';
import { getChannelAdapter, listOperatorNotificationChannels } from './channel-adapter-registry.js';
import { addInboxEntry, listInboxEntries } from '../task/deliverable-inbox.js';
import { DELIVERABLE_INBOX_WRITER_ROLE } from '../foundation/deliverable-inbox-writer-capability.js';
import { sendIMessage } from '../integrations/imessage-bridge.js';
import { currentTriggerDeliveryId } from '../event/trigger-correlation.js';
import {
  appendOpsAlertLogRecord,
  loadOpsAlertDedupeState,
  opsAlertDedupeStatePathFor,
  OPS_ALERT_DEFAULT_MIN_INTERVAL_MS,
  persistOpsAlertDedupeState,
} from '../daemon/ops-alert-log.js';
import { withExecutionContext, withStoreGrant } from '../authority.js';
import { sendWebPushForEvent, webPushWouldDeliver } from './web-push.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from '../knowledge/memory-scope.js';
import { normalizeEventScope, type EventScopeInput } from '../event/event-scope.js';
import { physicalScopedPath, partitionedScopedPath } from '../storage/physical-namespace.js';
import { PARTITIONED_RUNTIME_STATE_ROOTS } from '../foundation/runtime-state-roots.js';

/**
 * E2E-04 Task 2: the return path (Kyberion → operator).
 *
 * Workflow events (questions, approvals, completions, deliverables) are pushed
 * to the operator's configured channel instead of waiting to be discovered.
 * Configuration lives in knowledge/personal/notification-preferences.json;
 * unset events fall back to default_channel, and with no default at all the
 * event is recorded to the ops-alert JSONL (never silently dropped).
 */

export type OperatorEvent =
  | 'question'
  | 'approval_required'
  | 'mission_completed'
  | 'mission_failed'
  | 'deliverable_ready'
  | 'ops_alert'
  | 'decision_digest';

export interface NotificationChannelTarget {
  surface: 'slack' | 'imessage' | 'telegram' | 'discord' | 'inbox';
  /** Channel/chat/recipient ID on that surface (e.g. Slack channel ID);
   *  for `inbox` this is a free-form local recipient label. */
  target: string;
}

/**
 * A recurring daily window in which non-urgent events are parked in the local
 * inbox instead of being pushed to the phone. `start` > `end` wraps midnight
 * (e.g. 22:00–07:00). Times are wall-clock in `timezone` (IANA name).
 */
export interface NotificationQuietHours {
  start: string; // HH:MM
  end: string; // HH:MM
  timezone: string;
}

export interface NotificationPreferences {
  default_channel?: NotificationChannelTarget;
  per_event?: Partial<Record<OperatorEvent, NotificationChannelTarget | 'mute'>>;
  quiet_hours?: NotificationQuietHours;
  /** Events that break through quiet hours. Defaults to {@link DEFAULT_URGENT_EVENTS}. */
  urgent_events?: OperatorEvent[];
}

/**
 * Stops and alarms must never wait for morning. A charter tripwire is
 * delivered as `ops_alert`, so this default keeps "stop the world" audible.
 */
export const DEFAULT_URGENT_EVENTS: readonly OperatorEvent[] = ['ops_alert'];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function minutesOfDayIn(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function isWithinQuietHours(now: Date, quiet: NotificationQuietHours): boolean {
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return false; // an empty window, not "always quiet"
  const current = minutesOfDayIn(now, quiet.timezone);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export interface OperatorNotificationPayload {
  title: string;
  body: string;
  link_hint?: string;
  correlation_id?: string;
}

const PREFERENCES_LOGICAL_PATH = 'personal/notification-preferences.json';
const NOTIFICATION_PREFERENCES_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/notification-preferences.schema.json'
);

// Notification destinations are the channel-adapter registry entries that
// declare `operator_notification` (RS-06).
function isNotificationSurface(value: unknown): value is NotificationChannelTarget['surface'] {
  return typeof value === 'string' && listOperatorNotificationChannels().includes(value);
}
const OPERATOR_EVENTS = new Set<OperatorEvent>([
  'question',
  'approval_required',
  'mission_completed',
  'mission_failed',
  'deliverable_ready',
  'ops_alert',
  'decision_digest',
]);

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function parseNotificationChannelTarget(value: unknown): NotificationChannelTarget | null {
  let record: Record<string, unknown>;
  try {
    record = parseSafeJsonObjectValue(value, 'notification channel target');
  } catch {
    return null;
  }
  if (!hasOnlyKeys(record, ['surface', 'target'])) return null;
  if (
    typeof record.surface !== 'string' ||
    !isNotificationSurface(record.surface) ||
    typeof record.target !== 'string' ||
    !record.target.trim()
  ) {
    return null;
  }
  return {
    surface: record.surface as NotificationChannelTarget['surface'],
    target: record.target.trim(),
  };
}

function parseNotificationPreferences(value: unknown): NotificationPreferences | null {
  let record: Record<string, unknown>;
  try {
    record = parseSafeJsonObjectValue(value, 'notification preferences');
  } catch {
    return null;
  }
  if (!hasOnlyKeys(record, ['default_channel', 'per_event', 'quiet_hours', 'urgent_events'])) {
    return null;
  }

  let quietHours: NotificationQuietHours | undefined;
  if (record.quiet_hours !== undefined) {
    let q: Record<string, unknown>;
    try {
      q = parseSafeJsonObjectValue(record.quiet_hours, 'notification quiet_hours');
    } catch {
      return null;
    }
    if (!hasOnlyKeys(q, ['start', 'end', 'timezone'])) return null;
    if (
      typeof q.start !== 'string' ||
      typeof q.end !== 'string' ||
      typeof q.timezone !== 'string' ||
      !HHMM.test(q.start) ||
      !HHMM.test(q.end) ||
      !isValidTimezone(q.timezone)
    ) {
      return null;
    }
    quietHours = { start: q.start, end: q.end, timezone: q.timezone };
  }

  let urgentEvents: OperatorEvent[] | undefined;
  if (record.urgent_events !== undefined) {
    if (
      !Array.isArray(record.urgent_events) ||
      !record.urgent_events.every(
        (e) => typeof e === 'string' && OPERATOR_EVENTS.has(e as OperatorEvent)
      )
    ) {
      return null;
    }
    urgentEvents = [...new Set(record.urgent_events as OperatorEvent[])];
  }

  const defaultChannel =
    record.default_channel === undefined
      ? undefined
      : parseNotificationChannelTarget(record.default_channel);
  if (record.default_channel !== undefined && !defaultChannel) return null;

  let perEvent: Partial<Record<OperatorEvent, NotificationChannelTarget | 'mute'>> | undefined;
  if (record.per_event !== undefined) {
    let perEventRecord: Record<string, unknown>;
    try {
      perEventRecord = parseSafeJsonObjectValue(record.per_event, 'notification per_event');
    } catch {
      return null;
    }
    perEvent = {};
    for (const [event, target] of Object.entries(perEventRecord)) {
      if (!OPERATOR_EVENTS.has(event as OperatorEvent)) return null;
      if (target === 'mute') {
        perEvent[event as OperatorEvent] = 'mute';
        continue;
      }
      const parsedTarget = parseNotificationChannelTarget(target);
      if (!parsedTarget) return null;
      perEvent[event as OperatorEvent] = parsedTarget;
    }
  }

  return {
    ...(defaultChannel ? { default_channel: defaultChannel } : {}),
    ...(perEvent ? { per_event: perEvent } : {}),
    ...(quietHours ? { quiet_hours: quietHours } : {}),
    ...(urgentEvents ? { urgent_events: urgentEvents } : {}),
  };
}

export function notificationPreferencesPath(): string {
  return assertSafeRepositoryPath(pathResolver.knowledge(PREFERENCES_LOGICAL_PATH), {
    allowMissingLeaf: true,
  });
}

function notificationPreferencesCatalogAtPath(filePath: string) {
  return defineCatalog<NotificationPreferences>({
    id: 'notification-preferences',
    path: filePath,
    schema: NOTIFICATION_PREFERENCES_SCHEMA_PATH,
  });
}

export function loadNotificationPreferences(): NotificationPreferences {
  try {
    // Shared delivery callers only need this one routing-preferences file.
    return withStoreGrant('notification_preferences_reader', () => {
      const filePath = notificationPreferencesPath();
      if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) return {};
      return (
        parseNotificationPreferences(notificationPreferencesCatalogAtPath(filePath).load()) || {}
      );
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.warn(`[operator-notifications] failed to read preferences: ${detail}`);
    return {};
  }
}

export function saveNotificationPreferences(prefs: NotificationPreferences): string {
  const parsed = parseNotificationPreferences(prefs);
  if (!parsed) throw new Error('Invalid notification preferences');
  const filePath = notificationPreferencesPath();
  const validated = notificationPreferencesCatalogAtPath(filePath).validate(parsed, filePath);
  safeMkdir(path.dirname(filePath), { recursive: true });
  safeWriteFile(filePath, `${JSON.stringify(validated, null, 2)}\n`);
  return filePath;
}

// Rate limit per event×correlation so retry storms do not spam the operator
// (same shape as UX-01's shouldPostBridgeError, event-scoped).
function notificationIntervalMs(): number {
  return loadRuntimeControlPolicy().operator_notifications.window_ms;
}
let notificationLimiter: ReturnType<typeof fixedWindowLimiter> | undefined;
function operatorNotificationLimiter() {
  if (!notificationLimiter) {
    const policy = loadRuntimeControlPolicy().operator_notifications;
    notificationLimiter = fixedWindowLimiter({
      windowMs: policy.window_ms,
      maxKeys: policy.max_keys,
      eviction: 'deny',
    });
  }
  return notificationLimiter;
}

export function shouldNotifyOperator(
  dedupeKey: string,
  nowMs: number = Date.now(),
  intervalMs: number = notificationIntervalMs()
): boolean {
  return operatorNotificationLimiter().take(dedupeKey, 1, nowMs, intervalMs).allowed;
}

export function resetOperatorNotificationRateLimiter(): void {
  notificationLimiter?.clear();
}

const EVENT_LABEL_KEYS: Record<OperatorEvent, VocabularyKey | null> = {
  question: 'surface:operator_event_question',
  approval_required: 'surface:operator_event_approval_required',
  mission_completed: 'surface:operator_event_mission_completed',
  mission_failed: 'surface:operator_event_mission_failed',
  deliverable_ready: 'surface:operator_event_deliverable_ready',
  ops_alert: 'surface:operator_event_ops_alert',
  // The digest title is localized by the digest itself.
  decision_digest: null,
};

function eventLabel(event: OperatorEvent): string {
  const key = EVENT_LABEL_KEYS[event];
  return key ? t(key) : '🗂';
}

function formatNotificationText(
  event: OperatorEvent,
  payload: OperatorNotificationPayload
): string {
  return [
    `${eventLabel(event)} — ${payload.title}`,
    payload.body,
    payload.link_hint ? `→ ${payload.link_hint}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Re-entrancy guard: the delivery-gap alert is appended straight to the log
 * with shared dedupe (never via sendOpsAlert, which would re-enter this
 * notify path). The guard stays so a future delivery attempt added here can
 * never recurse undelivered → alert → undelivered.
 */
let emittingDeliveryGapAlert = false;
const DELIVERY_GAP_ALERT_MIN_INTERVAL_MS = OPS_ALERT_DEFAULT_MIN_INTERVAL_MS;

function recordUndeliveredNotification(
  event: OperatorEvent,
  payload: OperatorNotificationPayload,
  reason: string,
  scope?: MemoryScopeEnvelope
): void {
  // The reason class (text before the first ':') is what dedupe and scoped
  // records key on — the tail can carry volatile detail like a channel id.
  const reasonClass = reason.split(':')[0];
  try {
    const logPath = assertSafeRepositoryPath(
      pathResolver.shared('observability/ops-alerts.jsonl'),
      { allowMissingLeaf: true }
    );
    safeMkdir(path.dirname(logPath), { recursive: true });
    appendOpsAlertLogRecord(logPath, {
      ts: nowIso(),
      kind: 'operator_notification_undelivered',
      event,
      title:
        scope && (scope.tier !== 'public' || scope.tenant_slug)
          ? 'Scoped notification pending'
          : payload.title,
      correlation_id:
        scope && (scope.tier !== 'public' || scope.tenant_slug)
          ? undefined
          : payload.correlation_id,
      reason: scope && (scope.tier !== 'public' || scope.tenant_slug) ? reasonClass : reason,
    });
    // The undelivered row alone reaches nobody — it sits in a queue nobody
    // reads. Surface the delivery gap itself as a deduped alert record so a
    // missing channel is a first-class signal, not silent attrition. Written
    // directly with the shared dedupe state (never via sendOpsAlert — that
    // would re-enter this notify path). Skipped for the ops_alert event (its
    // own redelivery envelope already covers it).
    if (!emittingDeliveryGapAlert && event !== 'ops_alert') {
      emittingDeliveryGapAlert = true;
      try {
        const dedupeKey = `operator-notification-undelivered:${event}:${reasonClass}`;
        const dedupePath = opsAlertDedupeStatePathFor(logPath);
        const nowMs = Date.now();
        const state = loadOpsAlertDedupeState(dedupePath, nowMs);
        const prior = state.get(dedupeKey);
        if (prior === undefined || nowMs - prior >= DELIVERY_GAP_ALERT_MIN_INTERVAL_MS) {
          state.set(dedupeKey, nowMs);
          persistOpsAlertDedupeState(dedupePath, state);
          const timestamp = new Date(nowMs).toISOString();
          appendOpsAlertLogRecord(logPath, {
            id: `${timestamp.replace(/[:.]/g, '-')}-${dedupeKey.replace(/[^a-zA-Z0-9_.-]/g, '_')}`,
            timestamp,
            suppressed: false,
            severity: 'warning',
            title: `Operator notification undelivered: ${event}`,
            context: { event, reason: reasonClass },
            recommendation:
              'Configure a notification channel for this deployment (webhook env / inbox delivery); undelivered rows stay queued for `ops:alerts --redeliver`.',
            dedupe_key: dedupeKey,
            category: 'notification',
          });
        }
      } finally {
        emittingDeliveryGapAlert = false;
      }
    }
  } catch {
    // observability only — never throw from the notification path
  }
}

export function resolveOperatorNotificationRoute(
  event: OperatorEvent,
  prefs: NotificationPreferences,
  now: Date = new Date()
): NotificationChannelTarget | 'mute' | null {
  const perEvent = prefs.per_event?.[event];
  const route = perEvent || prefs.default_channel || null;
  // Muted stays muted and an unconfigured event stays undelivered-and-recorded;
  // quiet hours only ever *defers* a real delivery to the local inbox.
  if (!route || route === 'mute' || !prefs.quiet_hours) return route;
  const urgent = prefs.urgent_events ?? DEFAULT_URGENT_EVENTS;
  if (urgent.includes(event)) return route;
  if (route.surface === 'inbox') return route;
  return isWithinQuietHours(now, prefs.quiet_hours)
    ? { surface: 'inbox', target: 'quiet-hours' }
    : route;
}

/**
 * Caller-owned routing (e.g. a dot charter's `deliver_to` + `quiet_hours`).
 * Preferences still decide urgency; quiet hours defer to the inbox exactly as
 * for preference routes.
 */
export interface OperatorNotificationOptions {
  /** Producer-owned custody, preserved through quiet-hours fallback and replay. */
  scope?: MemoryScopeEnvelope | EventScopeInput;
  route?: NotificationChannelTarget;
  quietHours?: NotificationQuietHours;
  /** Stable identity for one logical notification; never reuse for different content. */
  deduplicationKey?: string;
}

export function resolveCallerNotificationRoute(
  event: OperatorEvent,
  route: NotificationChannelTarget,
  quietHours: NotificationQuietHours | undefined,
  prefs: NotificationPreferences,
  now: Date = new Date()
): NotificationChannelTarget {
  if (!quietHours || route.surface === 'inbox') return route;
  const urgent = prefs.urgent_events ?? DEFAULT_URGENT_EVENTS;
  if (urgent.includes(event)) return route;
  return isWithinQuietHours(now, quietHours) ? { surface: 'inbox', target: 'quiet-hours' } : route;
}

function deliver(
  route: NotificationChannelTarget,
  text: string,
  correlationId: string,
  title: string,
  deduplicationKey?: string,
  scope?: MemoryScopeEnvelope
): void {
  // Delivery mechanics are declared per channel in the adapter registry (RS-06);
  // an unregistered surface fails closed in getChannelAdapter.
  const delivery = getChannelAdapter(route.surface).operator_notification?.delivery;
  switch (delivery) {
    case 'imessage-direct':
      sendIMessage({ recipient: route.target, text });
      return;
    case 'local-inbox': {
      // Local fallback surface: no bridge/daemon required. The notification
      // lands in the deliverable inbox that `pnpm kyberion` surfaces on the
      // home screen and `pnpm kyberion inbox` lists/acknowledges.
      // Derive from a hash of the full correlation id, not its tail: callers
      // like sendOpsAlert build correlation_id as "<isoTs>-<dedupeKey>", and a
      // tail-only slice collapsed every recurring alert of one dedupe class
      // onto a single inbox entry — the next stale-daemon alert would
      // silently no-op behind the first. Hashing keeps one entry per alert
      // instance while staying deterministic for retries of the same alert.
      const entryId = `INBOX-N-${createHash('sha256')
        .update(
          deduplicationKey || (scope ? JSON.stringify([scope, correlationId]) : correlationId)
        )
        .digest('hex')
        .slice(-20)
        .toUpperCase()}`;
      withNotificationStorageContext(scope, () => {
        // Deliver through the inbox's own narrow writer: the ambient persona
        // (e.g. infrastructure_sentinel reporting a dot digest) has no inbox
        // grant, so relying on its authority made every notification a
        // POLICY_VIOLATION. The grant covers the entries file(s), the inbox
        // dir and the inbox lock — nothing else. The binding carries the
        // scope's tenant so tenant lanes stay tenant-bound.
        withStoreGrant(
          DELIVERABLE_INBOX_WRITER_ROLE,
          () => {
            const alreadyQueued = listInboxEntries({ entryId: entryId, limit: 1, scope }).some(
              (entry) => entry.entry_id === entryId
            );
            if (!alreadyQueued) {
              addInboxEntry({
                entryId,
                title: title || 'Operator notification',
                summary: text,
                kind: 'operator_notification',
                status: 'unread',
                ifAbsent: true,
                scope,
              });
            }
          },
          { tenantSlug: scope?.tenant_slug ?? '' }
        );
      });
      return;
    }
    // Remote chat surfaces: enqueue to the surface outbox; each bridge drains
    // its own outbox and performs the actual API send.
    case 'surface-outbox':
      enqueueSurfaceOutboxMessage({
        surface: route.surface as SurfaceAsyncChannel,
        correlationId,
        channel: route.target,
        threadTs: '',
        text,
        source: 'system',
        deduplicationKey,
        scope: scope
          ? normalizeEventScope({ ...scope, nhi_id: scope.owner_nhi ?? scope.nhi_id })
          : undefined,
      });
      return;
    default:
      throw new Error(
        `[operator-notifications] channel "${route.surface}" declares no operator_notification delivery in the channel adapter registry`
      );
  }
}

/**
 * Push a workflow event to the operator's configured channel.
 * Returns true when the notification was handed to a delivery path,
 * false when muted, rate-limited, unconfigured, or delivery failed.
 * Never throws — callers wire this in as a fire-and-forget side effect.
 */
export async function notifyOperator(
  event: OperatorEvent,
  payload: OperatorNotificationPayload
): Promise<boolean> {
  return notifyOperatorSync(event, payload);
}

/** Fire-and-forget Web Push; true when a push was attempted (never throws). */
function fanOutWebPush(event: OperatorEvent, dedupeKey: string): boolean {
  try {
    if (!webPushWouldDeliver(event, {}, 'operator') || !shouldNotifyOperator(dedupeKey)) {
      return false;
    }
    void sendWebPushForEvent(event, { audience: 'operator' }).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/** A durable handoff is acceptance, not proof of delivery to the user. */
export interface OperatorNotificationReceipt {
  status: 'accepted' | 'suppressed' | 'retryable' | 'uncertain';
  reason?: string;
  retryAfterMs?: number;
}

interface NotificationClaim {
  fingerprint: string;
  surface: NotificationChannelTarget['surface'];
  delivery: string;
  entryId: string;
}

const digestIdentity = (value: string): string => createHash('sha256').update(value).digest('hex');

function withNotificationStorageContext<T>(
  scope: MemoryScopeEnvelope | undefined,
  run: () => T
): T {
  // A supplied scope narrows storage; it never grants tier access. Preserve the
  // authenticated producer's authority instead of replacing its private persona.
  return scope ? run() : withExecutionContext('surface_runtime', run);
}

/**
 * Receipt and intent tombstones are never automatically expired. Removing them
 * removes replay protection even if a bridge has already drained its outbox.
 * An intent without a receipt is reconciled only by positive durable evidence;
 * absence is NOT proof that an external effect did not happen.
 */
function stableNotificationAttempt(
  event: OperatorEvent,
  payload: OperatorNotificationPayload,
  route: NotificationChannelTarget | null,
  key: string,
  attempt: (durableKey: string) => OperatorNotificationReceipt,
  scope?: MemoryScopeEnvelope
): OperatorNotificationReceipt {
  return withNotificationStorageContext(scope, () => {
    const identity = digestIdentity(JSON.stringify([event, key, ...(scope ? [scope] : [])]));
    const durableKey = 'operator:' + identity;
    let base = pathResolver.shared('runtime/operator-notification-receipts/' + identity);
    if (scope) {
      const receiptScope = { ...scope, nhi_id: scope.owner_nhi ?? scope.nhi_id };
      const root = PARTITIONED_RUNTIME_STATE_ROOTS.operator_notification_receipts;
      const legacyBase = pathResolver.rootResolve(physicalScopedPath(root, receiptScope, identity));
      // An old intent remains delivery authority: moving namespaces must never
      // resend an effect whose outcome is unknown. Consult only this exact lane.
      base = safeExistsSync(legacyBase + '.intent.json')
        ? legacyBase
        : pathResolver.rootResolve(partitionedScopedPath(root, receiptScope, identity));
    }
    const claimPath = assertSafeRepositoryPath(base + '.intent.json', { allowMissingLeaf: true });
    const receiptPath = assertSafeRepositoryPath(base + '.accepted.json', {
      allowMissingLeaf: true,
    });
    const fingerprint = digestIdentity(
      JSON.stringify([event, payload.title, payload.body, payload.link_hint || ''])
    );
    const existing = readJsonIfPresent<NotificationClaim>(claimPath);
    if (safeExistsSync(claimPath)) {
      if (!existing || existing.fingerprint !== fingerprint) {
        return { status: 'uncertain', reason: 'deduplication_identity_conflict' };
      }
      const accepted = readJsonIfPresent<{ fingerprint: string }>(receiptPath);
      if (accepted?.fingerprint === fingerprint)
        return { status: 'accepted', reason: 'durable_replay' };
      const queued =
        existing.delivery === 'local-inbox'
          ? listInboxEntries({ entryId: existing.entryId, limit: 1, scope }).some(
              (entry) => entry.entry_id === existing.entryId
            )
          : existing.delivery === 'surface-outbox'
            ? listSurfaceOutboxMessages(existing.surface as SurfaceAsyncChannel, {
                scope: scope
                  ? normalizeEventScope({ ...scope, nhi_id: scope.owner_nhi ?? scope.nhi_id })
                  : undefined,
              }).some((message) => message.deduplication_key === durableKey)
            : false;
      if (queued) {
        // The accepted marker is advisory; a concurrent reconciler may publish it.
        try {
          safePublishExclusiveFileSync(receiptPath, JSON.stringify({ fingerprint }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        return { status: 'accepted', reason: 'durable_reconciled' };
      }
      return { status: 'uncertain', reason: 'prior_attempt_outcome_unknown' };
    }
    const claim: NotificationClaim = {
      fingerprint,
      surface: route?.surface || 'inbox',
      delivery: route
        ? getChannelAdapter(route.surface).operator_notification?.delivery || ''
        : 'webpush-direct',
      entryId: 'INBOX-N-' + digestIdentity(durableKey).slice(-20).toUpperCase(),
    };
    try {
      safePublishExclusiveFileSync(claimPath, JSON.stringify(claim));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { status: 'uncertain', reason: 'concurrent_attempt' };
      }
      return { status: 'retryable', reason: 'intent_not_created' };
    }
    const receipt = attempt(durableKey);
    if (receipt.status === 'accepted') {
      try {
        safePublishExclusiveFileSync(receiptPath, JSON.stringify({ fingerprint }));
      } catch {
        /* Keep the intent: a retry must reconcile, never blindly resend. */
      }
    } else if (receipt.status === 'retryable' || receipt.status === 'suppressed') {
      safeUnlinkSync(claimPath); // Only definite no-effect outcomes release ownership.
    }
    return receipt;
  });
}

/** Compatible boolean: true still means a delivery path was handed the event. */
export function notifyOperatorSync(
  event: OperatorEvent,
  payload: OperatorNotificationPayload,
  options: OperatorNotificationOptions = {}
): boolean {
  const receipt = notifyOperatorWithReceiptSync(event, payload, options);
  return receipt.status === 'accepted' || receipt.reason === 'direct_delivery_attempted';
}

/** Never retries an uncertain external effect; caller may retry only retryable. */
export function notifyOperatorWithReceiptSync(
  event: OperatorEvent,
  payload: OperatorNotificationPayload,
  options: OperatorNotificationOptions = {}
): OperatorNotificationReceipt {
  if (isVitestProcess() && getRegisteredEnvText('KYBERION_ALLOW_TEST_NOTIFICATIONS') !== '1') {
    return { status: 'suppressed', reason: 'test_notifications_disabled' };
  }
  let scope: MemoryScopeEnvelope | undefined;
  try {
    scope = options.scope
      ? assertMemoryScope({
          ...options.scope,
          tier: options.scope.tier ?? 'public',
          owner_nhi:
            'owner_nhi' in options.scope
              ? options.scope.owner_nhi
              : options.scope.tier === 'personal'
                ? options.scope.nhi_id
                : undefined,
        })
      : undefined;
    if (scope?.tier === 'personal' && !scope.owner_nhi?.trim())
      return { status: 'suppressed', reason: 'personal_owner_required' };
    const prefs = loadNotificationPreferences();
    const route = options.route
      ? resolveCallerNotificationRoute(event, options.route, options.quietHours, prefs)
      : resolveOperatorNotificationRoute(event, prefs);
    if (prefs.per_event?.[event] === 'mute' || route === 'mute')
      return { status: 'suppressed', reason: 'muted' };
    const key = options.deduplicationKey?.trim();
    if (
      options.deduplicationKey !== undefined &&
      (!key || key.length > 500 || key.includes('\u0000'))
    ) {
      return { status: 'suppressed', reason: 'invalid_deduplication_key' };
    }
    if (!route) {
      const pushOnly = (): OperatorNotificationReceipt => {
        const pushed = fanOutWebPush(
          event,
          'webpush:' + event + ':' + (payload.correlation_id || payload.title)
        );
        if (pushed) return { status: 'uncertain', reason: 'direct_delivery_attempted' };
        recordUndeliveredNotification(event, payload, 'no_channel_configured', scope);
        return {
          status: 'retryable',
          reason: 'no_channel_configured',
          retryAfterMs: notificationIntervalMs(),
        };
      };
      return key
        ? stableNotificationAttempt(event, payload, null, key, pushOnly, scope)
        : pushOnly();
    }
    const correlationId =
      payload.correlation_id ||
      currentTriggerDeliveryId() ||
      'notify:' + event + ':' + Date.now().toString(36);
    const rateKey =
      event +
      ':' +
      (scope ? digestIdentity(JSON.stringify(scope)) + ':' : '') +
      (payload.correlation_id || currentTriggerDeliveryId() || payload.title);
    const attempt = (durableKey?: string): OperatorNotificationReceipt => {
      if (!shouldNotifyOperator(rateKey)) {
        return {
          status: 'retryable',
          reason: 'rate_limited',
          retryAfterMs:
            operatorNotificationLimiter().retryAfterMs(rateKey) ?? notificationIntervalMs(),
        };
      }
      let delivery: string | undefined;
      try {
        delivery = getChannelAdapter(route.surface).operator_notification?.delivery;
        if (!delivery) {
          operatorNotificationLimiter().forget(rateKey);
          return { status: 'retryable', reason: 'no_delivery_adapter' };
        }
        deliver(
          route,
          formatNotificationText(event, payload),
          correlationId,
          payload.title,
          durableKey,
          scope
        );
        if (route.target !== 'quiet-hours') fanOutWebPush(event, 'webpush:' + rateKey);
        return delivery === 'imessage-direct'
          ? { status: 'uncertain', reason: 'direct_delivery_attempted' }
          : {
              status: 'accepted',
              reason: delivery === 'local-inbox' ? 'local_inbox' : 'durable_outbox',
            };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        recordUndeliveredNotification(
          event,
          payload,
          'delivery_failed:' + detail.slice(0, 200),
          scope
        );
        // This error is thrown before outbox creation; other transport/storage
        // errors may happen after an effect and are deliberately not retryable.
        if (delivery === 'surface-outbox' && detail.startsWith('surface_target_dead:')) {
          operatorNotificationLimiter().forget(rateKey);
          return {
            status: 'retryable',
            reason: 'surface_target_dead',
            retryAfterMs: notificationIntervalMs(),
          };
        }
        return { status: 'uncertain', reason: 'delivery_outcome_unknown' };
      }
    };
    if (key) return stableNotificationAttempt(event, payload, route, key, attempt, scope);
    return attempt();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.warn(
      formatDiagnostic({
        component: 'operator-notifications',
        what: 'delivery failed for ' + event,
        why: options.scope ? 'Scoped notification could not be delivered' : detail,
      })
    );
    recordUndeliveredNotification(
      event,
      payload,
      'delivery_failed:' + detail.slice(0, 200),
      scope || (options.scope ? { tier: 'personal' } : undefined)
    );
    return { status: 'uncertain', reason: 'notification_outcome_unknown' };
  }
}
