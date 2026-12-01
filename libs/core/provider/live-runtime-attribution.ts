/**
 * Live-runtime attribution for rows appended to live state while a Vitest run
 * is in progress (the counterpart of session-hook-provenance.ts, which covers
 * interactive agent sessions' hooks).
 *
 * The checkout can host real daemons — the chronos scheduler, the agent
 * runtime supervisor, mission workers — and they keep appending to live
 * ledgers during a test run: trigger deliveries on their cron boundary,
 * process-log lines, worker-event envelopes, and re-saved runtime stores
 * (pipeline-schedules.json). None of those rows carry a session-hook stamp,
 * so the leak guard reported them as test pollution even though no test
 * wrote them.
 *
 * Attribution is structural AND liveness-checked, and it fails closed:
 *
 *  - a delivery/process-log row is attributed only when the writer's pid
 *    recorded on the row is still alive at report time. A test child's row
 *    claims the child's pid, which is dead by globalSetup teardown, so it
 *    stays reported; a daemon's pid outlives the run and attributes. A row
 *    without a pid is never attributed.
 *  - a worker-event envelope carries no pid; it attributes only when its
 *    `source.trigger_delivery_id` names an idempotency key recorded in the
 *    live trigger-deliveries journal (the correlation the emitter itself
 *    stamps via trigger-correlation). An envelope without a delivery id,
 *    or one naming a delivery the journal does not know, stays reported.
 *  - a replaced runtime store attributes only when its semantic signature
 *    (the schedule id set) is unchanged — a re-save with identical content
 *    ids is bookkeeping churn, an added or removed entry is a real change.
 *  - a daemon-owned journal whose rows carry no pid (the supervisor's
 *    decision ledger, a dot's key-result ledger) attributes only while the
 *    owning daemon's heartbeat names a live pid — the caller resolves the
 *    heartbeat directory once and passes the live daemon-id set in context.
 *
 * The module is dependency-free on purpose (no secure-io, no path-resolver):
 * the leak guard is a Vitest globalSetup and loads it straight from source.
 */

import { RUNTIME_STATE_PATHS } from '../foundation/runtime-state-roots.js';

/** Shape checks shared by the file rules below. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PROCESS_LOG_FILE = /^active\/shared\/logs\/process\/[^/]+\.log$/;
const WORKER_EVENT_FILE =
  /^active\/shared\/logs\/worker-events\/(?:missions\/[^/]+\/)?worker-events-[^/]*\.jsonl$/;
const HEARTBEAT_FILE = /^active\/shared\/runtime\/heartbeats\/[^/]+\.json$/;
const WATCHDOG_RUN_FILE = /^active\/shared\/runtime\/heartbeats\/watchdog-runs\/[^/]+\.json$/;
const DOT_AUTONOMY_FILE = /^active\/shared\/runtime\/dot\/[^/]+\/[^/]+\/autonomy\/[^/]+\.json$/;
const KR_LEDGER_FILE = /^active\/shared\/runtime\/dot\/[^/]+\/[^/]+\/kr-ledger\.jsonl$/;
const DOT_SIGNAL_FILE = /^active\/shared\/runtime\/dot-signal-ledger\.jsonl$/;
const RUNTIME_HEALTH_FILE = /^active\/shared\/runtime\/health\/[^/]+\.jsonl$/;
const SUPERVISOR_EVENTS_FILE =
  /^active\/shared\/observability\/mission-control\/agent-runtime-supervisor-events-[^/]*\.jsonl$/;
const AUDIT_FILE = /^active\/shared\/logs\/audit\/[^/]+\.jsonl$/;
const SESSION_LENGTH_FILE = /^active\/shared\/runtime\/session-length\/[^/]+\.json$/;
const PROVIDER_CACHE_STORE = RUNTIME_STATE_PATHS['provider.cache'];
const PROVIDER_CAPABILITY_REGISTRY_STORE = RUNTIME_STATE_PATHS['provider.capabilityRegistry'];
/** The supervisor daemon's heartbeat id — owner of the decision journal above. */
const SUPERVISOR_DAEMON_ID = 'agent-runtime-supervisor-daemon';
/**
 * Audit actions written by the runtime's own provider-broker path (the
 * supervisor's periodic reasoning-backend probe and any live surface call):
 * decisions, not operator or mission events.
 */
const BROKER_DECISION_ACTIONS = new Set(['provider_selection', 'reasoning_runtime_selection']);
export const TRIGGER_DELIVERY_JOURNAL = RUNTIME_STATE_PATHS['trigger.deliveryJournal'];
export const PIPELINE_SCHEDULES_STORE = RUNTIME_STATE_PATHS['pipeline.scheduleRegistry'];

const PROCESS_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const DELIVERY_STATUSES = new Set(['delivered', 'failed', 'rejected', 'duplicate']);

/** Whether `pid` names a live process. EPERM means alive-but-foreign: still alive. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The writer pid a row claims, or undefined. Positive integer only. */
function claimedPid(row: Record<string, unknown>): number | undefined {
  const meta = isRecord(row.meta) ? row.meta : undefined;
  for (const candidate of [row.claimOwnerPid, row.writer_pid, row.pid, meta?.pid]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

function isProcessLogRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.ts === 'string' &&
    typeof row.name === 'string' &&
    typeof row.msg === 'string' &&
    typeof row.level === 'string' &&
    PROCESS_LOG_LEVELS.has(row.level)
  );
}

function isTriggerDeliveryRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.idempotencyKey === 'string' &&
    typeof row.source === 'string' &&
    typeof row.status === 'string' &&
    DELIVERY_STATUSES.has(row.status) &&
    typeof row.recordedAt === 'string'
  );
}

function isWorkerEventRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.type === 'string' &&
    typeof row.ts === 'string' &&
    typeof row.seq === 'number' &&
    Number.isInteger(row.seq) &&
    row.seq >= 0
  );
}

function isSupervisorEventRow(row: Record<string, unknown>): boolean {
  return typeof row.ts === 'string' && typeof row.decision === 'string';
}

function isKrLedgerRow(row: Record<string, unknown>): boolean {
  return (
    row.scope === 'dot' &&
    typeof row.dot_id === 'string' &&
    typeof row.kr_id === 'string' &&
    typeof row.measured_at === 'string'
  );
}

function isDotSignalRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.dot_id === 'string' &&
    typeof row.signal === 'string' &&
    typeof row.measured_at === 'string'
  );
}

/** A daemon resource-usage sample appended by the runtime health sampler. */
function isRuntimeHealthRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.timestamp === 'string' &&
    typeof row.process_name === 'string' &&
    typeof row.rss_mb === 'number'
  );
}

/**
 * Whether a health sampler's `process_name` names a daemon whose heartbeat
 * is live. Sampler names are free-form — `agent-runtime-supervisor` writes
 * samples under its script name while its heartbeat id is
 * `agent-runtime-supervisor-daemon` — so a bare name also matches the
 * `<name>-daemon` heartbeat id.
 */
function liveHealthWriter(processName: string, liveDaemons: ReadonlySet<string>): boolean {
  const stripped = processName.endsWith('-daemon')
    ? processName.slice(0, -'-daemon'.length)
    : undefined;
  return (
    liveDaemons.has(processName) ||
    liveDaemons.has(`${processName}-daemon`) ||
    (stripped !== undefined && liveDaemons.has(stripped))
  );
}

/** A chained audit row: stable id, writer agentId, action, ISO timestamp. */
function isAuditRow(row: Record<string, unknown>): boolean {
  return (
    typeof row.id === 'string' &&
    typeof row.timestamp === 'string' &&
    typeof row.agentId === 'string' &&
    typeof row.action === 'string'
  );
}

/** Whether the file's row attribution consults the deliveries journal. */
export function isWorkerEventLedgerFile(relFile: string): boolean {
  return WORKER_EVENT_FILE.test(relFile);
}

/** Whether the file's row attribution consults the live audit chain. */
export function isAuditLedgerFile(relFile: string): boolean {
  return AUDIT_FILE.test(relFile);
}

/** Whether the file's row attribution consults the live daemon set. */
export function isDaemonOwnedJournalFile(relFile: string): boolean {
  return (
    SUPERVISOR_EVENTS_FILE.test(relFile) ||
    KR_LEDGER_FILE.test(relFile) ||
    DOT_SIGNAL_FILE.test(relFile) ||
    RUNTIME_HEALTH_FILE.test(relFile) ||
    AUDIT_FILE.test(relFile)
  );
}

export interface LiveRuntimeContext {
  /** Idempotency keys present in the live trigger-deliveries journal. */
  deliveryIds?: ReadonlySet<string>;
  /** Daemon ids whose heartbeat currently names a live pid. */
  liveDaemons?: ReadonlySet<string>;
  /** Liveness probe seam for tests; defaults to {@link pidAlive}. */
  pidAlive?: (pid: number) => boolean;
}

/**
 * Whether `row` is provably a live-runtime append for `relFile`
 * (repo-relative path). False for anything unrecognized.
 */
export function isLiveRuntimeRow(
  relFile: string,
  row: unknown,
  ctx: LiveRuntimeContext = {}
): boolean {
  if (!isRecord(row)) return false;
  const alive = ctx.pidAlive ?? pidAlive;
  if (relFile === TRIGGER_DELIVERY_JOURNAL) {
    const pid = claimedPid(row);
    return isTriggerDeliveryRow(row) && pid !== undefined && alive(pid);
  }
  if (PROCESS_LOG_FILE.test(relFile)) {
    const pid = claimedPid(row);
    return isProcessLogRow(row) && pid !== undefined && alive(pid);
  }
  if (WORKER_EVENT_FILE.test(relFile)) {
    if (!isWorkerEventRow(row)) return false;
    const source = isRecord(row.source) ? row.source : undefined;
    const deliveryId = source?.trigger_delivery_id;
    return (
      typeof deliveryId === 'string' &&
      deliveryId.length > 0 &&
      ctx.deliveryIds?.has(deliveryId) === true
    );
  }
  if (SUPERVISOR_EVENTS_FILE.test(relFile)) {
    return isSupervisorEventRow(row) && ctx.liveDaemons?.has(SUPERVISOR_DAEMON_ID) === true;
  }
  if (KR_LEDGER_FILE.test(relFile)) {
    return isKrLedgerRow(row) && ctx.liveDaemons?.has(`dot-${row.dot_id as string}`) === true;
  }
  if (DOT_SIGNAL_FILE.test(relFile)) {
    return isDotSignalRow(row) && ctx.liveDaemons?.has(`dot-${row.dot_id as string}`) === true;
  }
  if (RUNTIME_HEALTH_FILE.test(relFile)) {
    return (
      isRuntimeHealthRow(row) &&
      liveHealthWriter(row.process_name as string, ctx.liveDaemons ?? new Set())
    );
  }
  if (AUDIT_FILE.test(relFile)) {
    if (!isAuditRow(row)) return false;
    // Delivery-correlated governance rows (a chronos trigger.delivery audit
    // entry) carry the delivery in one of several id fields — the journal's
    // idempotency key surfaces as `correlationId`; try each candidate.
    const meta = isRecord(row.metadata) ? row.metadata : undefined;
    for (const candidate of [meta?.delivery_id, row.correlationId, meta?.idempotency_key]) {
      if (
        typeof candidate === 'string' &&
        candidate.length > 0 &&
        ctx.deliveryIds?.has(candidate) === true
      ) {
        return true;
      }
    }
    // The provider broker records its decisions as surface_runtime while a
    // live supervisor hosts it; the row carries no pid, so the owning
    // daemon's heartbeat is the liveness check.
    return (
      row.agentId === 'surface_runtime' &&
      BROKER_DECISION_ACTIONS.has(row.action as string) &&
      ctx.liveDaemons?.has(SUPERVISOR_DAEMON_ID) === true
    );
  }
  return false;
}

/**
 * Delivery identities recorded in a trigger-deliveries journal's text: the
 * idempotency key plus the journal's own delivery/claim ids — audit rows
 * correlate through any of them.
 */
export function collectDeliveryIds(journalText: string): Set<string> {
  const ids = new Set<string>();
  for (const line of journalText.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    for (const field of ['idempotencyKey', 'deliveryId', 'claimId']) {
      if (typeof row[field] === 'string') ids.add(row[field] as string);
    }
  }
  return ids;
}

/**
 * Semantic signature for a daemon-owned runtime store: the stable identity
 * that survives routine re-writes. `livePid` names a process whose liveness
 * is part of the attribution (a heartbeat is only its writer's heartbeat
 * while that writer is alive).
 */
export interface LiveStoreAttribution {
  signature: string;
  livePid?: number;
}

function schedulesAttribution(doc: Record<string, unknown>): string | undefined {
  if (!Array.isArray(doc.schedules)) return undefined;
  const ids = doc.schedules
    .map((entry) => (isRecord(entry) && typeof entry.id === 'string' ? entry.id : null))
    .filter((id): id is string => id !== null);
  return JSON.stringify(ids.sort());
}

function heartbeatAttribution(doc: Record<string, unknown>): LiveStoreAttribution | undefined {
  const { daemon_id: daemonId, pid, status } = doc;
  if (
    typeof daemonId !== 'string' ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof status !== 'string'
  ) {
    return undefined;
  }
  return { signature: JSON.stringify({ daemonId, pid }), livePid: pid };
}

function dotAutonomyAttribution(doc: Record<string, unknown>): string | undefined {
  const { dot_id: dotId, level, since, history, last_promotion_check_day: checkDay } = doc;
  if (typeof dotId !== 'string' || !Array.isArray(history)) return undefined;
  return JSON.stringify({
    dotId,
    level: typeof level === 'string' ? level : null,
    since: typeof since === 'string' ? since : null,
    historyLength: history.length,
    checkDay: typeof checkDay === 'string' ? checkDay : null,
  });
}

/**
 * The watchdog's last-run report is rewritten every cycle; the stable part is
 * which daemons it found unhealthy / confirmed / alerted on, not the timestamp.
 */
function watchdogRunAttribution(doc: Record<string, unknown>): string | undefined {
  const { timestamp, unhealthy, confirmed, alerted } = doc;
  if (
    typeof timestamp !== 'string' ||
    !isRecord(unhealthy) ||
    !Array.isArray(confirmed) ||
    !Array.isArray(alerted)
  ) {
    return undefined;
  }
  return JSON.stringify({
    unhealthy: Object.keys(unhealthy).sort(),
    confirmed: confirmed.length,
    alerted: alerted.length,
  });
}

/**
 * The provider probe cache (`provider-cache.json`) is rewritten by the live
 * reasoning-backend probe; the stable part is which providers it probed.
 */
function providerCacheAttribution(doc: Record<string, unknown>): string | undefined {
  if (typeof doc.ts !== 'number' || !Array.isArray(doc.providers)) return undefined;
  const ids = doc.providers
    .map((entry) => (isRecord(entry) && typeof entry.provider === 'string' ? entry.provider : null))
    .filter((id): id is string => id !== null);
  return JSON.stringify(ids.sort());
}

/**
 * The capability registry (`provider-capability-registry.json`) is recomputed
 * by the same probe cycle; the stable part is which provider ids it covers.
 */
function providerCapabilityAttribution(doc: Record<string, unknown>): string | undefined {
  if (typeof doc.computed_at !== 'string' || !Array.isArray(doc.value)) return undefined;
  const ids = doc.value
    .map((entry) =>
      isRecord(entry) && typeof entry.provider_id === 'string' ? entry.provider_id : null
    )
    .filter((id): id is string => id !== null);
  return JSON.stringify(ids.sort());
}

/**
 * A provider session's length tracker (`session-length/<session>.json`) is
 * rewritten by the live provider host on every prompt/tool event; the stable
 * part is which session the file belongs to.
 */
function sessionLengthAttribution(doc: Record<string, unknown>): string | undefined {
  const { version, session_id: sessionId, prompts, tool_events: toolEvents, updated_at } = doc;
  if (
    typeof version !== 'number' ||
    typeof sessionId !== 'string' ||
    typeof prompts !== 'number' ||
    typeof toolEvents !== 'number' ||
    typeof updated_at !== 'string'
  ) {
    return undefined;
  }
  return JSON.stringify({ version, sessionId });
}

/**
 * Attribution data for a daemon-owned runtime store, or undefined when the
 * file has no declared signature rule or its content does not parse. Two
 * snapshots with equal signatures differ only in bookkeeping, not in content.
 */
export function liveStoreAttribution(
  relFile: string,
  text: string
): LiveStoreAttribution | undefined {
  const isHeartbeat = HEARTBEAT_FILE.test(relFile);
  const isDotAutonomy = DOT_AUTONOMY_FILE.test(relFile);
  const isWatchdogRun = WATCHDOG_RUN_FILE.test(relFile);
  const isSessionLength = SESSION_LENGTH_FILE.test(relFile);
  const isProviderCache = relFile === PROVIDER_CACHE_STORE;
  const isProviderRegistry = relFile === PROVIDER_CAPABILITY_REGISTRY_STORE;
  if (
    relFile !== PIPELINE_SCHEDULES_STORE &&
    !isHeartbeat &&
    !isDotAutonomy &&
    !isWatchdogRun &&
    !isSessionLength &&
    !isProviderCache &&
    !isProviderRegistry
  ) {
    return undefined;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  if (isHeartbeat) return heartbeatAttribution(doc);
  const signature = isDotAutonomy
    ? dotAutonomyAttribution(doc)
    : isWatchdogRun
      ? watchdogRunAttribution(doc)
      : isSessionLength
        ? sessionLengthAttribution(doc)
        : isProviderCache
          ? providerCacheAttribution(doc)
          : isProviderRegistry
            ? providerCapabilityAttribution(doc)
            : schedulesAttribution(doc);
  return signature === undefined ? undefined : { signature };
}

/** Whether `relFile` is a daemon-owned store whose replacement can be attributed. */
export function isLiveRuntimeStoreFile(relFile: string): boolean {
  return (
    relFile === PIPELINE_SCHEDULES_STORE ||
    relFile === PROVIDER_CACHE_STORE ||
    relFile === PROVIDER_CAPABILITY_REGISTRY_STORE ||
    HEARTBEAT_FILE.test(relFile) ||
    WATCHDOG_RUN_FILE.test(relFile) ||
    DOT_AUTONOMY_FILE.test(relFile) ||
    SESSION_LENGTH_FILE.test(relFile)
  );
}

/**
 * The `{daemon_id, pid}` identity a heartbeat file claims, or undefined when
 * the text is not a well-formed heartbeat. Callers use it to build the live
 * daemon-id set for journal attribution ({@link LiveRuntimeContext.liveDaemons}).
 */
export function heartbeatIdentity(text: string): { daemonId: string; pid: number } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  const attribution = heartbeatAttribution(doc);
  if (attribution === undefined || typeof doc.daemon_id !== 'string') return undefined;
  return { daemonId: doc.daemon_id, pid: attribution.livePid as number };
}
