/**
 * Vitest globalSetup: report test writes that land in live operational state.
 *
 * `active/` is the operator's real runtime tree (missions, audit, ops alerts,
 * inbox, …). Tests must write to `active/shared/tmp/` or a `vitest-*`
 * redirect root (see `approvalStoreRoots`). The gitignored roots outside
 * `active/` hold live state too — the tenant registry and personal tier
 * (`knowledge/personal/`), tenant knowledge (`knowledge/confidential/`),
 * customer stance overlays (`customer/`) and the metrics ledgers
 * (`work/metrics/`) — and git status cannot see writes there. This guard snapshots every root in `LIVE_STATE_ROOTS` before the run
 * and, after it, lists every file the run created, grew, shrank, replaced or
 * removed outside the sandboxes, so a new leak is visible instead of silently
 * mixing fixture data into an operator's mission list, audit trail or tenant
 * registry.
 *
 * Attributed, not ignored: an agent session working in this checkout keeps
 * appending to live state through its hooks while the run it launched is in
 * progress. A grown file (same inode) whose appended rows ALL are stamped hook
 * rows (libs/core/provider/session-hook-provenance.ts: audit rows and the Stop
 * hook's metrics usage row) is listed under `session_hook_appends`; one other
 * or unparseable row reports the file, with the first such line's ordinal and
 * row kind under `grown_unattributed`. Created files are always listed; ones
 * provably holding only stamped hook rows or only live-runtime rows land under
 * their named lists (`created_session_hook_only` / `created_live_runtime_only`)
 * and do not feed the leak total or strict mode — attribution is fail-closed,
 * so a file in a named list is evidence the run did not write it. A lock under
 * active/shared/runtime/locks/ that is gone when re-statted at report time is
 * a `transient_locks` entry.
 *
 * Daemons hosted by this checkout (the chronos scheduler, the agent runtime
 * supervisor, mission workers) append to their own live ledgers during a run
 * too — cron-boundary deliveries, process-log lines, worker-event envelopes —
 * and re-save declared runtime stores such as pipeline-schedules.json. Rows
 * provably written by a live runtime (libs/core/provider/live-runtime-attribution.ts:
 * live writer pid on the row, or a worker event correlated to a recorded
 * delivery; an unchanged store signature for a replaced store) are listed
 * under `live_runtime_writes`, not counted as leaks. Anything unrecognized
 * stays reported: attribution fails closed.
 *
 * Report: active/shared/tmp/vitest-active-leaks.json.
 * KYBERION_TEST_LEAK_STRICT=1 fails the run when anything leaked.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TENANT_AUDIT_MIRROR_ROOT_PATH } from '../libs/core/foundation/runtime-state-roots.js';
import { isSessionHookRow } from '../libs/core/provider/session-hook-provenance.js';
import {
  TRIGGER_DELIVERY_JOURNAL,
  collectDeliveryIds,
  heartbeatIdentity,
  isAuditLedgerFile,
  isDaemonOwnedJournalFile,
  isLiveRuntimeRow,
  isLiveRuntimeStoreFile,
  isWorkerEventLedgerFile,
  liveStoreAttribution,
  pidAlive,
  type LiveRuntimeContext,
} from '../libs/core/provider/live-runtime-attribution.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT = path.join(ROOT, 'active', 'shared', 'tmp', 'vitest-active-leaks.json');

/** Repo-relative roots holding live (gitignored) operator state a test run must not change. */
export const LIVE_STATE_ROOTS = [
  'active',
  'knowledge/personal',
  'knowledge/confidential',
  'customer',
  // Execution-metrics and resource-usage ledgers (the shared `metrics`
  // collector); path-resolver maps them into the Vitest live sandbox. The
  // tier/tenant-partitioned usage ledgers live under `active/` (covered above,
  // active/shared/runtime/usage-ledger/) and are sandboxed the same way.
  'work/metrics',
];

/** Repo-relative prefixes tests may write freely. */
export const TEST_SANDBOX_PREFIXES = [
  'active/shared/tmp/',
  'active/shared/cache/',
  'active/shared/runtime/vitest-',
];

/**
 * Size and inode of every live file; an inode change means the file was
 * replaced. Declared runtime stores also record a semantic signature so a
 * bookkeeping re-save (`sig` unchanged) can be told apart from a real edit.
 */
type Snapshot = Map<string, { size: number; ino: number; sig?: string }>;

/**
 * Knowledge tier roots hold few, small, slowly-changing profile and tenant
 * docs — operator identity, vision, tenant manifests — that a live profile
 * sync may re-save byte-identically. Hashing them at snapshot time lets the
 * report prove an identical rewrite changed nothing. Files above the cap, or
 * anywhere else, keep the fail-closed inode rule instead.
 */
const CONTENT_HASH_ROOTS = ['knowledge/personal/', 'knowledge/confidential/'];
const MAX_CONTENT_HASH_BYTES = 1024 * 1024;

/** `sha256:` content hash for a small file under a knowledge tier root. */
function contentSignature(absolutePath: string, relFile: string, size: number): string | undefined {
  if (!CONTENT_HASH_ROOTS.some((prefix) => relFile.startsWith(prefix))) return undefined;
  if (size > MAX_CONTENT_HASH_BYTES) return undefined;
  try {
    return `sha256:${createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex')}`;
  } catch {
    return undefined;
  }
}

/** Signature of a declared runtime store file, or undefined. */
function storeSignature(absolutePath: string, relFile: string): string | undefined {
  if (!isLiveRuntimeStoreFile(relFile)) return undefined;
  try {
    return liveStoreAttribution(relFile, fs.readFileSync(absolutePath, 'utf8'))?.signature;
  } catch {
    return undefined;
  }
}

/**
 * Whether a replaced declared store is attributable to its live owner: the
 * semantic signature survived the rewrite and, when the store pins a writer
 * pid (a heartbeat), that process is still alive.
 */
function isAttributedStoreRewrite(
  rootDir: string,
  relFile: string,
  previousSig: string | undefined
): boolean {
  if (previousSig === undefined) return false;
  // A knowledge-tier file re-saved byte-identically changed nothing, whoever
  // wrote it — a periodic profile sync or an editor's atomic save alike.
  if (previousSig.startsWith('sha256:')) {
    try {
      const hash = createHash('sha256')
        .update(fs.readFileSync(path.join(rootDir, relFile)))
        .digest('hex');
      return `sha256:${hash}` === previousSig;
    } catch {
      return false;
    }
  }
  let attribution;
  try {
    attribution = liveStoreAttribution(
      relFile,
      fs.readFileSync(path.join(rootDir, relFile), 'utf8')
    );
  } catch {
    return false;
  }
  return (
    attribution?.signature === previousSig &&
    (attribution.livePid === undefined || pidAlive(attribution.livePid))
  );
}

export function isSandboxed(relativePath: string): boolean {
  return TEST_SANDBOX_PREFIXES.some((prefix) => relativePath.startsWith(prefix));
}

export function snapshot(rootDir = ROOT, roots: readonly string[] = LIVE_STATE_ROOTS): Snapshot {
  const files: Snapshot = new Map();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (!isSandboxed(`${relative}/`)) walk(full);
      } else if (entry.isFile() && !isSandboxed(relative)) {
        try {
          const stat = fs.statSync(full);
          files.set(relative, {
            size: stat.size,
            ino: stat.ino,
            sig: storeSignature(full, relative) ?? contentSignature(full, relative, stat.size),
          });
        } catch {
          // Removed between readdir and stat: not ours to report.
        }
      }
    }
  };
  for (const root of roots) walk(path.join(rootDir, root));
  return files;
}

/** Live audit stores whose created files may hold only hook rows (a daily rollover). */
const AUDIT_STORE_PREFIXES = ['active/shared/logs/audit/', `${TENANT_AUDIT_MIRROR_ROOT_PATH}/`];
/** lock-utils LOCK_ROOT: every audit append and metrics-ledger append takes a lock here. */
const LOCK_DIR = 'active/shared/runtime/locks/';
const MAX_ATTRIBUTED_GROWTH_BYTES = 8 * 1024 * 1024;

/** Why an appended region was not attributed; no payload content, only the row kind. */
export interface UnattributedAppend {
  reason: string;
  /** 1-based ordinal of the first unattributed line within the appended region. */
  line?: number;
  agentId?: string;
  action?: string;
  component?: string;
}

function rowKind(row: unknown): Pick<UnattributedAppend, 'agentId' | 'action' | 'component'> {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return {};
  const record = row as Record<string, unknown>;
  const pick = (key: string) =>
    typeof record[key] === 'string' ? { [key]: (record[key] as string).slice(0, 80) } : {};
  return { ...pick('agentId'), ...pick('action'), ...pick('component') };
}

/** The appended region attributed cleanly to one known writer class. */
export interface AttributedRegion {
  /** 'live_runtime' also covers a mix of session-hook and live-runtime rows. */
  attribution: 'session_hook' | 'live_runtime';
}

export type AppendInspection = AttributedRegion | UnattributedAppend;

function isUnattributed(inspection: AppendInspection): inspection is UnattributedAppend {
  return 'reason' in inspection;
}

/**
 * Classify the bytes a file gained between the two snapshots: an
 * {@link AttributedRegion} when every appended row was written by an agent
 * session's hooks (an audit row or the Stop hook's metrics usage row,
 * session-hook-provenance.ts) or by a live runtime of this checkout
 * (live-runtime-attribution.ts), otherwise why not. The session that launched
 * the run keeps appending while the run is in progress (PostToolUse for its
 * own Bash call and any parallel tool call, UserPromptSubmit / Stop, e.g.
 * after it ends a turn during a background run); hosted daemons append on
 * their own schedule (cron boundaries are not aligned to test runs). Only
 * the appended region is read. Fails closed: an unreadable or oversized
 * region, one not starting at a line boundary, a line that does not parse, or
 * any row that is neither an attributed hook row nor an attributed
 * live-runtime row.
 */
export function inspectAppendedRegion(
  absolutePath: string,
  previousSize: number,
  size: number,
  options: { relFile?: string; ctx?: LiveRuntimeContext } = {}
): AppendInspection {
  const length = size - previousSize;
  if (previousSize < 0 || length <= 0) return { reason: 'no appended region' };
  // Hook rows are under 1 KiB each; growth beyond the cap is reported unread.
  if (length > MAX_ATTRIBUTED_GROWTH_BYTES) return { reason: 'appended region above 8 MiB' };
  let region: Buffer;
  try {
    const fd = fs.openSync(absolutePath, 'r');
    try {
      region = Buffer.alloc(length);
      if (fs.readSync(fd, region, 0, length, previousSize) !== length) {
        return { reason: 'appended region unreadable' };
      }
      if (previousSize > 0) {
        // The region must begin a new line, or it continues a row we never saw whole.
        const prior = Buffer.alloc(1);
        if (
          fs.readSync(fd, prior, 0, 1, previousSize - 1) !== 1 ||
          (prior[0] !== 0x0a && region[0] !== 0x0a)
        ) {
          return { reason: 'appended region does not start at a line boundary' };
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { reason: 'file unreadable' };
  }
  const text = region.toString('utf8');
  if (!text.endsWith('\n')) return { reason: 'appended region ends mid-line' };
  const relFile = options.relFile ?? path.relative(ROOT, absolutePath).split(path.sep).join('/');
  let hookRows = 0;
  let runtimeRows = 0;
  let ordinal = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    ordinal += 1;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return { reason: 'line does not parse', line: ordinal };
    }
    if (isSessionHookRow(row)) {
      hookRows += 1;
    } else if (isLiveRuntimeRow(relFile, row, options.ctx)) {
      runtimeRows += 1;
    } else {
      return {
        reason: 'row is not an attributed row',
        line: ordinal,
        ...rowKind(row),
      };
    }
  }
  return hookRows + runtimeRows > 0
    ? { attribution: runtimeRows > 0 ? 'live_runtime' : 'session_hook' }
    : { reason: 'no rows in appended region' };
}

/** Whether every byte a file gained is attributed session-hook rows ({@link inspectAppendedRegion}). */
export function grewOnlyBySessionHooks(
  absolutePath: string,
  previousSize: number,
  size: number,
  options: { relFile?: string } = {}
): boolean {
  const inspection = inspectAppendedRegion(absolutePath, previousSize, size, options);
  return !isUnattributed(inspection) && inspection.attribution === 'session_hook';
}

/** Group leaked paths by their first four segments so the report stays readable. */
export function summarizeLeaks(before: Snapshot, after: Snapshot, rootDir = ROOT) {
  const created: string[] = [];
  const grown: string[] = [];
  const removed: string[] = [];
  const sessionHookAppends: string[] = [];
  const liveRuntimeWrites: string[] = [];
  const transientLocks: string[] = [];
  const unattributed: Record<string, UnattributedAppend> = {};
  // Loaded lazily: only a grown worker-events or audit ledger consults them.
  let deliveryIds: ReadonlySet<string> | undefined;
  const deliveryIdSet = (): ReadonlySet<string> => {
    if (deliveryIds === undefined) {
      try {
        deliveryIds = collectDeliveryIds(
          fs.readFileSync(path.join(rootDir, TRIGGER_DELIVERY_JOURNAL), 'utf8')
        );
      } catch {
        deliveryIds = new Set();
      }
    }
    return deliveryIds;
  };
  // Loaded lazily: only a grown daemon-owned journal or the audit chain
  // consults heartbeat liveness.
  let liveDaemons: ReadonlySet<string> | undefined;
  const liveDaemonIds = (): ReadonlySet<string> => {
    if (liveDaemons === undefined) {
      liveDaemons = new Set();
      try {
        for (const name of fs.readdirSync(path.join(rootDir, 'active/shared/runtime/heartbeats'))) {
          if (!name.endsWith('.json')) continue;
          try {
            const identity = heartbeatIdentity(
              fs.readFileSync(path.join(rootDir, 'active/shared/runtime/heartbeats', name), 'utf8')
            );
            if (identity !== undefined && pidAlive(identity.pid)) {
              liveDaemons.add(identity.daemonId);
            }
          } catch {
            // A heartbeat that vanished mid-read attributes nothing.
          }
        }
      } catch {
        // No heartbeats directory: no daemon can be live.
      }
    }
    return liveDaemons;
  };
  const ctxFor = (file: string): LiveRuntimeContext | undefined => {
    const wantsDeliveries = isWorkerEventLedgerFile(file) || isAuditLedgerFile(file);
    const wantsDaemons = isDaemonOwnedJournalFile(file);
    if (!wantsDeliveries && !wantsDaemons) return undefined;
    return {
      deliveryIds: wantsDeliveries ? deliveryIdSet() : undefined,
      liveDaemons: wantsDaemons ? liveDaemonIds() : undefined,
    };
  };
  for (const [file, { size, ino }] of after) {
    const previous = before.get(file);
    if (previous === undefined) {
      // A lock taken during the run and released since is not persistent state:
      // re-stat it now. A lock that still exists stays reported.
      if (file.startsWith(LOCK_DIR) && !fs.existsSync(path.join(rootDir, file))) {
        transientLocks.push(file);
      } else created.push(file);
    } else if (ino !== previous.ino || size !== previous.size) {
      // Any change is inspected: the semantic signature first — a declared
      // store re-saved in any form, or a knowledge-tier file rewritten
      // byte-identically, is bookkeeping churn — then appended bytes for
      // same-inode growth, and otherwise fail-closed: an inode change without
      // a matching signature, or an in-place shrink/rewrite the appended-
      // region check cannot describe.
      const verdict: AppendInspection = isAttributedStoreRewrite(rootDir, file, previous.sig)
        ? { attribution: 'live_runtime' }
        : ino !== previous.ino
          ? { reason: 'file was replaced (inode changed), not appended to' }
          : size > previous.size
            ? inspectAppendedRegion(path.join(rootDir, file), previous.size, size, {
                relFile: file,
                ctx: ctxFor(file),
              })
            : { reason: 'file shrank or was rewritten in place' };
      if (isUnattributed(verdict)) {
        grown.push(file);
        unattributed[file] = verdict;
      } else if (verdict.attribution === 'session_hook') {
        sessionHookAppends.push(file);
      } else {
        liveRuntimeWrites.push(file);
      }
    }
  }
  // A file present at setup and gone at teardown was deleted mid-run: that is
  // live-state damage the appended-region view cannot see, so it is reported
  // like a create or a grow. Retention sweeps by live daemons can surface here
  // too — a deleted row-file is named so the reader can tell prune from leak.
  // A lock released during the run is transient by definition, not a removal.
  for (const file of before.keys()) {
    if (after.has(file)) continue;
    if (file.startsWith(LOCK_DIR)) transientLocks.push(file);
    else removed.push(file);
  }
  // Still leaks (fail closed), but named so the reader knows the likely cause:
  // a new audit daily file (UTC date rollover) or the first audit file of a
  // fresh checkout, created mid-run by the session's hooks (master chain and,
  // for a tenant-bound session, its tenant mirror).
  const createdSessionHookOnly = created.filter(
    (file) =>
      AUDIT_STORE_PREFIXES.some((prefix) => file.startsWith(prefix)) &&
      grewOnlyBySessionHooks(path.join(rootDir, file), 0, after.get(file)?.size ?? 0, {
        relFile: file,
      })
  );
  // Same naming for daemon-created ledgers (a fresh worker-events daily file
  // on the UTC boundary) and daemon-owned stores first written mid-run (a new
  // daemon's heartbeat, a new provider session's length tracker): counted as
  // created, named so the reader sees it is runtime provenance, not a test
  // fixture dropped into live state. A created store attributes only when its
  // content is a well-formed declared signature and, for a heartbeat, the pid
  // it claims is still alive — a test child's pid is dead by teardown.
  const createdLiveRuntimeOnly = created.filter((file) => {
    if (isLiveRuntimeStoreFile(file)) {
      try {
        const attribution = liveStoreAttribution(
          file,
          fs.readFileSync(path.join(rootDir, file), 'utf8')
        );
        return (
          attribution !== undefined &&
          (attribution.livePid === undefined || pidAlive(attribution.livePid))
        );
      } catch {
        return false;
      }
    }
    const inspection = inspectAppendedRegion(
      path.join(rootDir, file),
      0,
      after.get(file)?.size ?? 0,
      {
        relFile: file,
        ctx: ctxFor(file),
      }
    );
    return !isUnattributed(inspection) && inspection.attribution === 'live_runtime';
  });
  // Proven-attributed created files stay listed under `created` (visibility),
  // but they are not leaks — attribution is fail-closed, so a file that
  // reached a named list is evidence the run did not write it. Only the
  // unattributed remainder feeds the leak total, the by-area map and strict
  // mode; otherwise a UTC-midnight audit rollover would flake strict CI.
  const attributedCreated = new Set([...createdSessionHookOnly, ...createdLiveRuntimeOnly]);
  const createdUnattributed = created.filter((file) => !attributedCreated.has(file));
  const byArea: Record<string, number> = {};
  for (const file of [...createdUnattributed, ...grown, ...removed]) {
    const area = file.split('/').slice(0, 4).join('/');
    byArea[area] = (byArea[area] ?? 0) + 1;
  }
  return {
    created: created.sort(),
    created_unattributed: createdUnattributed.sort(),
    grown: grown.sort(),
    removed: removed.sort(),
    by_area: byArea,
    // Per reported grown file: why its appended region was not attributed.
    grown_unattributed: unattributed,
    // Not leaks: files that grew only by stamped agent-session hook rows.
    session_hook_appends: sessionHookAppends.sort(),
    // Not leaks: files grown or identically re-saved by a live hosted runtime.
    live_runtime_writes: liveRuntimeWrites.sort(),
    // Not leaks: locks created during the run and gone at report time.
    transient_locks: transientLocks.sort(),
    created_session_hook_only: createdSessionHookOnly.sort(),
    created_live_runtime_only: createdLiveRuntimeOnly.sort(),
  };
}

export default function setup(): () => void {
  const before = snapshot();
  return () => {
    const leaks = summarizeLeaks(before, snapshot());
    // Headline/strict counts name test leaks only: created files that are
    // provably pure hook or pure live-runtime rows are reported under their
    // named lists but are not counted here.
    const total =
      (leaks.created_unattributed?.length ?? leaks.created.length) +
      leaks.grown.length +
      leaks.removed.length;
    try {
      fs.mkdirSync(path.dirname(REPORT), { recursive: true });
      fs.writeFileSync(REPORT, JSON.stringify(leaks, null, 2));
    } catch {
      // The report is advisory; never fail teardown on it.
    }
    if (total === 0) return;
    const areas = Object.entries(leaks.by_area)
      .sort((a, b) => b[1] - a[1])
      .map(([area, count]) => `  ${count}\t${area}`)
      .join('\n');
    const details = Object.entries(leaks.grown_unattributed)
      .map(
        ([file, d]) =>
          `  grown ${file}: ${d.reason}` +
          (d.line ? ` (appended line ${d.line}` : '') +
          [
            d.agentId && ` agentId=${d.agentId}`,
            d.action && ` action=${d.action}`,
            d.component && ` component=${d.component}`,
          ]
            .filter(Boolean)
            .join('') +
          (d.line ? ')' : '')
      )
      .join('\n');
    const rollover = leaks.created_session_hook_only.length
      ? `note: ${leaks.created_session_hook_only.join(', ')} contain(s) only agent-session hook rows — ` +
        `most likely an audit daily-file rollover (UTC midnight) or the first audit file of a fresh checkout ` +
        `created by the session's hooks during the run, not a test leak; rerun to confirm (still counted here)\n`
      : '';
    const runtimeNote = leaks.created_live_runtime_only.length
      ? `note: ${leaks.created_live_runtime_only.join(', ')} contain(s) only live-runtime rows — ` +
        `a hosted daemon created the ledger during the run (daily rollover or first write), ` +
        `not a test leak; rerun to confirm (still counted here)\n`
      : '';
    const removedList = leaks.removed.length
      ? `  removed ${leaks.removed.join('\n  removed ')}\n`
      : '';
    process.stderr.write(
      `\n[vitest-active-leak-guard] tests wrote ${total} file(s) into live state (${LIVE_STATE_ROOTS.join('/, ')}/) ` +
        `(created ${leaks.created_unattributed?.length ?? leaks.created.length}, grown ${leaks.grown.length}, removed ${leaks.removed.length}) — ` +
        `redirect them to active/shared/tmp/, a vitest-* root or a fixture root | evidence: ${path.relative(ROOT, REPORT)}\n${areas}\n${details ? `${details}\n` : ''}${removedList}${rollover}${runtimeNote}`
    );
    if (process.env.KYBERION_TEST_LEAK_STRICT === '1') {
      throw new Error(
        `[vitest-active-leak-guard] ${total} live-state write(s) from tests` +
          (leaks.created_session_hook_only.length
            ? ` (${leaks.created_session_hook_only.length} created audit file(s) hold only session-hook rows — likely a daily rollover; rerun)`
            : '') +
          (leaks.created_live_runtime_only.length
            ? ` (${leaks.created_live_runtime_only.length} created ledger file(s) hold only live-runtime rows — likely a hosted daemon; rerun)`
            : '')
      );
    }
  };
}
