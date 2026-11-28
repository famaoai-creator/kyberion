/**
 * Dot learning loop — operator feedback and success-signal measurement.
 *
 * Two ledgers under `active/shared/runtime/`:
 *
 * - `dot-feedback.jsonl` — one row per settled decision (approved, rejected,
 *   expired, cancelled). Feedback shapes the next wake twice: recent rows are
 *   summarized into the wake prompt, and a rejection raises that action's
 *   decision floor (dot-wide) to `approve` until a human approves
 *   {@link DOT_FLOOR_RELEASE_APPROVALS} more of its actions. Rejections also land in the
 *   execution-feedback store so the distill pipeline can propose a reviewed
 *   improvement — feedback never silently rewrites a charter.
 * - `dot-signal-ledger.jsonl` — success-signal measurements from
 *   `goal.signal_probes` (healthy while the probe matches).
 *
 * MSN-STORE-BOUNDS-2: both ledgers own their retention at write time
 * (`maintainStoreAfterAppend` with an explicit time-window policy) and are
 * read without a whole-file load, so their size never makes a read fail.
 */

import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir } from '../secure-io.js';
import { appendJsonLine } from '../foundation/json.js';
import { readJsonLinesSince, streamJsonLines } from '../storage/jsonl-read.js';
import {
  writeTimeArchiveDir,
  maintainStoreAfterAppend,
  type AppendOnlyStorePolicy,
} from '../storage/append-only-store.js';
import { evaluateStateProbe, probeSpecId, type StateProbeDeps } from '../pipeline/state-probe.js';
import { dotStatePath } from './dot-state-paths.js';
import { dotAdmissionScopeHash } from './dot-admission-identity.js';
import { VETO_WINDOW_DECIDER } from '../governance/approval-veto-window.js';
import type { DotCharter } from './dot-charter.js';
import type { DotDecisionLevel } from './dot-proposals.js';
import { createLogger } from '../logger.js';

const logger = createLogger('dot-feedback');

export const DOT_FEEDBACK_PATH = 'active/shared/runtime/dot-feedback.jsonl';
export const DOT_SIGNAL_LEDGER_PATH = 'active/shared/runtime/dot-signal-ledger.jsonl';
/** Feedback older than this no longer shapes floors or prompts. */
export const DOT_FEEDBACK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Approvals after the latest rejection needed before a learned floor lifts. */
export const DOT_FLOOR_RELEASE_APPROVALS = 3;
const DEFAULT_SIGNAL_EVERY_S = 900;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Write-time window for dot-feedback.jsonl: the 30-day read window plus a
 * 7-day margin. Dropped rows go to the compaction archive (learning evidence).
 */
export const DOT_FEEDBACK_RETENTION_MS = DOT_FEEDBACK_WINDOW_MS + 7 * DAY_MS;
/** dot-feedback.jsonl size that triggers write-time window retention. */
export const DOT_FEEDBACK_RETENTION_MIN_BYTES = 8 * 1024 * 1024;
/**
 * Write-time window for dot-signal-ledger.jsonl. Not compacted to the latest
 * row per (dot_id, signal): KR `signal_ratio` reads the healthy ratio over up
 * to 720h (dot-charter.schema.json `window_hours` maximum), so the ledger keeps
 * 30 days plus a 7-day margin. Measurements are telemetry: no archive.
 */
export const DOT_SIGNAL_RETENTION_MS = 30 * DAY_MS + 7 * DAY_MS;
/** dot-signal-ledger.jsonl size that triggers write-time window retention. */
export const DOT_SIGNAL_RETENTION_MIN_BYTES = 8 * 1024 * 1024;

interface DotFeedbackStoreTuning {
  /** Retention thresholds (tests inject small values). */
  feedbackMinBytes?: number;
  signalMinBytes?: number;
  /** Range-read chunk size for the readers (tests inject small values). */
  chunkBytes?: number;
  /** Feedback archive directory (tests point it at a scratch dir). */
  archiveDir?: string;
}
let storeTuning: DotFeedbackStoreTuning = {};

/** Test seam: override store thresholds / read chunking; call with `{}` to reset. */
export function setDotFeedbackStoreTuningForTests(tuning: DotFeedbackStoreTuning): void {
  storeTuning = { ...tuning };
}

function timeField(field: 'recorded_at' | 'measured_at'): (record: unknown) => number | undefined {
  return (record) => {
    const raw = (record as Record<string, unknown> | null)?.[field];
    if (typeof raw !== 'string') return undefined;
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : undefined;
  };
}
const feedbackTime = timeField('recorded_at');
const signalTime = timeField('measured_at');

function feedbackPolicy(filePath: string): AppendOnlyStorePolicy {
  return {
    action: 'window',
    minBytes: storeTuning.feedbackMinBytes ?? DOT_FEEDBACK_RETENTION_MIN_BYTES,
    windowMs: DOT_FEEDBACK_RETENTION_MS,
    timeOf: feedbackTime,
    archiveDir: storeTuning.archiveDir ?? writeTimeArchiveDir(filePath),
  };
}

function signalPolicy(): AppendOnlyStorePolicy {
  return {
    action: 'window',
    minBytes: storeTuning.signalMinBytes ?? DOT_SIGNAL_RETENTION_MIN_BYTES,
    windowMs: DOT_SIGNAL_RETENTION_MS,
    timeOf: signalTime,
    archiveDir: null,
  };
}

export type DotFeedbackOutcome = 'approved' | 'rejected' | 'expired' | 'cancelled';

export interface DotFeedbackEntry {
  dot_id: string;
  action_id: string;
  action_ref: string;
  outcome: DotFeedbackOutcome;
  title: string;
  decided_by?: string;
  decided_by_type?: 'human' | 'ai_agent' | 'service';
  note?: string;
  recorded_at: string;
}

export interface DotSignalEntry {
  dot_id: string;
  signal: string;
  healthy: boolean;
  detail?: string;
  measured_at: string;
  probe_id?: string;
  scope_hash?: string;
  unavailable?: true;
}

function dotSignalLedgerPath(charter?: DotCharter): string {
  return charter?.notification?.signal_alerts
    ? dotStatePath(charter, 'signal-ledger.jsonl')
    : DOT_SIGNAL_LEDGER_PATH;
}

export interface DotFeedbackDeps {
  scope?: DotCharter['scope'];
  rootDir?: string;
  now?: () => Date;
  /** Distill hook for rejections; production records execution feedback. */
  onRejection?: (entry: DotFeedbackEntry) => void;
}

function runtimeFile(rootDir: string | undefined, rel: string): string {
  return path.join(rootDir ?? pathResolver.rootDir(), rel);
}

function appendRow(
  rel: string,
  value: unknown,
  rootDir: string | undefined,
  policy: (filePath: string) => AppendOnlyStorePolicy,
  now: Date
): void {
  const filePath = runtimeFile(rootDir, rel);
  safeMkdir(path.dirname(filePath), { recursive: true });
  appendJsonLine(filePath, value);
  // Never throws: a failed or unshrinkable maintenance only warns (P3).
  maintainStoreAfterAppend(filePath, policy(filePath), {
    now,
    chunkBytes: storeTuning.chunkBytes,
  });
}

function dotFeedbackPath(scope: DotFeedbackDeps['scope']): string {
  return scope ? dotStatePath({ scope }, 'dot-feedback.jsonl') : DOT_FEEDBACK_PATH;
}

export function readDotFeedback(dotId: string, deps: DotFeedbackDeps = {}): DotFeedbackEntry[] {
  const cutoff = (deps.now?.() ?? new Date()).getTime() - DOT_FEEDBACK_WINDOW_MS;
  return readJsonLinesSince<DotFeedbackEntry>(
    runtimeFile(deps.rootDir, dotFeedbackPath(deps.scope)),
    {
      onMalformed: 'skip',
      sinceMs: cutoff,
      timeOf: feedbackTime,
      chunkBytes: storeTuning.chunkBytes,
    }
  ).filter(
    (row) =>
      row?.dot_id === dotId &&
      typeof row.action_id === 'string' &&
      Date.parse(row.recorded_at) >= cutoff
  );
}

async function recordRejectionForDistill(
  entry: DotFeedbackEntry,
  scope: DotCharter['scope'] | undefined
): Promise<void> {
  if (!scope) return;
  const { submitExecutionFeedback } = await import('../knowledge/execution-feedback.js');
  submitExecutionFeedback(
    {
      scenario_id: `dot:${entry.dot_id}`,
      intent_id: entry.action_id,
      correlation_id: entry.action_ref,
      surface: 'dot',
      outcome: 'dissatisfied',
      comment: `Operator rejected "${entry.title}"${entry.note ? `: ${entry.note}` : ''}`,
      source: 'operator',
      scope,
    },
    { procedureId: `dot:${entry.dot_id}` }
  );
}

/** Append one settled decision; rejections also feed the distill pipeline. */
export function recordDotFeedback(
  entry: Omit<DotFeedbackEntry, 'recorded_at'>,
  deps: DotFeedbackDeps = {}
): DotFeedbackEntry {
  const now = deps.now?.() ?? new Date();
  const row: DotFeedbackEntry = { ...entry, recorded_at: now.toISOString() };
  appendRow(dotFeedbackPath(deps.scope), row, deps.rootDir, feedbackPolicy, now);
  if (row.outcome === 'rejected') {
    const hook =
      deps.onRejection ??
      ((rejected: DotFeedbackEntry) => {
        void recordRejectionForDistill(rejected, deps.scope).catch((error) =>
          logger.warn(
            `[dot-feedback] distill hand-off failed for ${rejected.dot_id} — ${error instanceof Error ? error.message : error} | next: the rejection is still in ${dotFeedbackPath(deps.scope)}`
          )
        );
      });
    try {
      hook(row);
    } catch (error) {
      logger.warn(
        `[dot-feedback] rejection hook failed for ${row.dot_id} — ${error instanceof Error ? error.message : error}`
      );
    }
  }
  return row;
}

/** Only an explicit human decision re-earns trust; veto-window silence or an agent/service decider does not. */
function isHumanApproval(row: DotFeedbackEntry): boolean {
  return (
    row.outcome === 'approved' &&
    row.decided_by_type === 'human' &&
    row.decided_by !== VETO_WINDOW_DECIDER
  );
}

/**
 * Floor learned from operator feedback, dot-wide (a rejection is about the
 * dot's judgment, so re-labelling the work as another action cannot escape
 * it): `approve` while the latest rejection has not been followed by enough
 * human approvals, else undefined.
 */
export function learnedDotDecisionFloor(
  dotId: string,
  deps: DotFeedbackDeps = {}
): DotDecisionLevel | undefined {
  const rows = readDotFeedback(dotId, deps);
  // Only the time of a legacy rejection can raise the approval floor.
  // Scoped views, settlement and learning never receive the unscoped row.
  const recorded = new Set(rows.map(({ action_ref }) => action_ref));
  const legacyRejections = deps.scope
    ? readDotFeedback(dotId, { ...deps, scope: undefined }).filter(
        (row) => row.outcome === 'rejected' && !recorded.has(row.action_ref)
      )
    : [];
  const decisions = [...legacyRejections, ...rows].sort((a, b) =>
    a.recorded_at.localeCompare(b.recorded_at)
  );
  let lastRejection = -1;
  decisions.forEach((row, index) => {
    if (row.outcome === 'rejected') lastRejection = index;
  });
  if (lastRejection < 0) return undefined;
  const approvalsSince = decisions.slice(lastRejection + 1).filter(isHumanApproval).length;
  return approvalsSince >= DOT_FLOOR_RELEASE_APPROVALS ? undefined : 'approve';
}

/** True when feedback for this action_ref was already recorded (settlement is idempotent). */
export function hasDotFeedbackFor(
  dotId: string,
  actionRef: string,
  deps: DotFeedbackDeps = {}
): boolean {
  return readDotFeedback(dotId, deps).some((row) => row.action_ref === actionRef);
}

/** Recent feedback, newest first, phrased for the wake prompt. */
export function dotFeedbackPromptLines(
  dotId: string,
  deps: DotFeedbackDeps = {},
  limit = 5
): string[] {
  return readDotFeedback(dotId, deps)
    .slice(-limit)
    .reverse()
    .map(
      (row) =>
        `- ${row.outcome}: "${row.title}" (${row.action_id})${row.note ? ` — ${row.note.slice(0, 200)}` : ''}`
    );
}

/**
 * This dot's signal rows, oldest first. Constant-memory forward scan (the
 * write-time window bounds what it returns); KR `signal_ratio` needs the
 * history inside its window, not just the latest row per signal.
 */
export function readDotSignals(
  dotId: string,
  deps: { rootDir?: string; charter?: DotCharter } = {}
): DotSignalEntry[] {
  const rows: DotSignalEntry[] = [];
  const scopeHash = deps.charter?.notification?.signal_alerts
    ? dotAdmissionScopeHash(deps.charter)
    : undefined;
  for (const row of streamJsonLines<DotSignalEntry>(
    runtimeFile(deps.rootDir, dotSignalLedgerPath(deps.charter)),
    { onMalformed: 'skip', chunkBytes: storeTuning.chunkBytes }
  )) {
    if (row?.dot_id === dotId && typeof row.signal === 'string' && row.scope_hash === scopeHash) {
      rows.push(row);
    }
  }
  return rows;
}

/** Latest measurement per declared signal (undefined entries are unmeasured). */
export function latestDotSignals(
  charter: DotCharter,
  deps: { rootDir?: string } = {}
): Array<{ signal: string; latest?: DotSignalEntry }> {
  const rows = readDotSignals(charter.dot_id, { ...deps, charter });
  return (charter.goal.signal_probes ?? []).map(({ signal, probe }) => {
    let latest: DotSignalEntry | undefined;
    const probeId = charter.notification?.signal_alerts ? probeSpecId(probe) : undefined;
    for (const row of rows) if (row.signal === signal && row.probe_id === probeId) latest = row;
    return { signal, ...(latest ? { latest } : {}) };
  });
}

/**
 * Measure every due `goal.signal_probes` entry (throttled by `every_s`,
 * default 15 min). Probe failures record `healthy: false` with the error so a
 * broken measurement is visible instead of silently stale.
 */
export async function measureDotSuccessSignals(
  charter: DotCharter,
  deps: { rootDir?: string; now?: () => Date; serviceCall?: StateProbeDeps['serviceCall'] } = {}
): Promise<DotSignalEntry[]> {
  const probes = charter.goal.signal_probes ?? [];
  if (probes.length === 0) return [];
  const now = deps.now?.() ?? new Date();
  const latest = new Map(
    latestDotSignals(charter, deps).map((entry) => [entry.signal, entry.latest])
  );
  const measured: DotSignalEntry[] = [];
  for (const spec of probes) {
    const previous = latest.get(spec.signal);
    const everyMs = (spec.every_s ?? DEFAULT_SIGNAL_EVERY_S) * 1000;
    if (previous && now.getTime() - Date.parse(previous.measured_at) < everyMs) continue;
    let entry: DotSignalEntry;
    try {
      const result = await evaluateStateProbe(spec.probe, {
        rootDir: deps.rootDir,
        serviceCall: deps.serviceCall,
        strictFileRead: Boolean(charter.notification?.signal_alerts),
      });
      entry = {
        dot_id: charter.dot_id,
        signal: spec.signal,
        healthy: result.matched,
        ...(result.detail ? { detail: String(result.detail).slice(0, 300) } : {}),
        measured_at: now.toISOString(),
        ...(result.fingerprint === 'unavailable' ? { unavailable: true } : {}),
      };
    } catch (error) {
      entry = {
        dot_id: charter.dot_id,
        signal: spec.signal,
        healthy: false,
        detail:
          `measurement failed: ${error instanceof Error ? error.message : String(error)}`.slice(
            0,
            300
          ),
        measured_at: now.toISOString(),
        unavailable: true,
      };
    }
    if (charter.notification?.signal_alerts) {
      entry.probe_id = probeSpecId(spec.probe);
      entry.scope_hash = dotAdmissionScopeHash(charter);
    }
    appendRow(dotSignalLedgerPath(charter), entry, deps.rootDir, signalPolicy, now);
    measured.push(entry);
  }
  return measured;
}

/** Signal status lines for the wake prompt and digest. */
export function dotSignalStatusLines(
  charter: DotCharter,
  deps: { rootDir?: string } = {}
): string[] {
  return latestDotSignals(charter, deps).map(({ signal, latest }) =>
    latest
      ? `- ${latest.healthy ? 'OK' : 'NG'} ${signal}${latest.detail && !latest.healthy ? ` (${latest.detail})` : ''}`
      : `- ?? ${signal} (not measured yet)`
  );
}
