import { describe, expect, it } from 'vitest';
import {
  PIPELINE_SCHEDULES_STORE,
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
} from './live-runtime-attribution.js';

const PROCLOG = 'active/shared/logs/process/chronos_daemon.log';
const EVENTS = 'active/shared/logs/worker-events/worker-events-2026-11-30.jsonl';
const MISSION_EVENTS =
  'active/shared/logs/worker-events/missions/MSN-X/worker-events-2026-11-30.jsonl';
const LIVE_PID = process.pid;
const DEAD_PID = 0x7ffffffe;

const live = (pid: number) => pid === LIVE_PID;
const dead = () => false;

describe('pidAlive', () => {
  it('accepts the current process and rejects a pid above any platform ceiling', () => {
    expect(pidAlive(LIVE_PID)).toBe(true);
    expect(pidAlive(DEAD_PID)).toBe(false);
  });
});

describe('isLiveRuntimeRow', () => {
  const delivery = {
    idempotencyKey: 'cron:job@2026-11-30T10:00',
    source: 'cron',
    status: 'delivered',
    recordedAt: '2026-11-30T01:00:00.000Z',
    deliveryId: 'dot-wake:delivered',
    claimOwnerPid: LIVE_PID,
  };

  it('attributes a well-formed delivery row whose writer pid is alive', () => {
    expect(isLiveRuntimeRow(TRIGGER_DELIVERY_JOURNAL, delivery, { pidAlive: live })).toBe(true);
    expect(isLiveRuntimeRow(TRIGGER_DELIVERY_JOURNAL, delivery, { pidAlive: dead })).toBe(false);
    expect(
      isLiveRuntimeRow(
        TRIGGER_DELIVERY_JOURNAL,
        { ...delivery, claimOwnerPid: undefined },
        {
          pidAlive: live,
        }
      )
    ).toBe(false);
  });

  it('rejects malformed delivery rows and rows in other files', () => {
    expect(
      isLiveRuntimeRow(TRIGGER_DELIVERY_JOURNAL, { claimOwnerPid: LIVE_PID }, { pidAlive: live })
    ).toBe(false);
    expect(isLiveRuntimeRow(PROCLOG, delivery, { pidAlive: live })).toBe(false);
    expect(isLiveRuntimeRow('active/missions/m.json', delivery, { pidAlive: live })).toBe(false);
  });

  it('attributes process-log rows by live meta/pid fields', () => {
    const row = { ts: 't', level: 'info', name: 'n', msg: 'm', meta: { pid: LIVE_PID } };
    expect(isLiveRuntimeRow(PROCLOG, row, { pidAlive: live })).toBe(true);
    expect(isLiveRuntimeRow(PROCLOG, { ...row, level: 'bogus' }, { pidAlive: live })).toBe(false);
    expect(
      isLiveRuntimeRow(PROCLOG, { ts: 't', level: 'info', name: 'n', msg: 'm' }, { pidAlive: live })
    ).toBe(false);
  });

  it('attributes worker events only through a recorded delivery correlation', () => {
    const deliveryIds = new Set(['cron:job@2026-11-30T10:00']);
    const event = {
      type: 'step_end',
      ts: 't',
      seq: 3,
      source: { trigger_delivery_id: 'cron:job@2026-11-30T10:00' },
    };
    expect(isLiveRuntimeRow(EVENTS, event, { deliveryIds })).toBe(true);
    expect(isLiveRuntimeRow(MISSION_EVENTS, event, { deliveryIds })).toBe(true);
    expect(isLiveRuntimeRow(EVENTS, event, { deliveryIds: new Set() })).toBe(false);
    expect(isLiveRuntimeRow(EVENTS, { ...event, source: {} }, { deliveryIds })).toBe(false);
    expect(isLiveRuntimeRow(EVENTS, event)).toBe(false);
  });

  it('requires a well-formed event envelope before consulting correlation', () => {
    const deliveryIds = new Set(['cron:job@2026-11-30T10:00']);
    expect(
      isLiveRuntimeRow(
        EVENTS,
        {
          type: 'step_end',
          ts: 't',
          seq: 'x',
          source: { trigger_delivery_id: 'cron:job@2026-11-30T10:00' },
        },
        { deliveryIds }
      )
    ).toBe(false);
  });

  it('attributes supervisor decision rows only while the supervisor daemon is live', () => {
    const SUPERVISOR_EVENTS =
      'active/shared/observability/mission-control/agent-runtime-supervisor-events-2026-11-30.jsonl';
    const row = { ts: 't', decision: 'a2a_inflight_metric', inflight_total: 0 };
    const liveDaemons = new Set(['agent-runtime-supervisor-daemon']);
    expect(isLiveRuntimeRow(SUPERVISOR_EVENTS, row, { liveDaemons })).toBe(true);
    expect(isLiveRuntimeRow(SUPERVISOR_EVENTS, row, { liveDaemons: new Set() })).toBe(false);
    expect(isLiveRuntimeRow(SUPERVISOR_EVENTS, row)).toBe(false);
    expect(isLiveRuntimeRow(SUPERVISOR_EVENTS, { ts: 't' }, { liveDaemons })).toBe(false);
  });

  it('attributes key-result rows to the dot heartbeat the row names', () => {
    const KR = 'active/shared/runtime/dot/public/shared/kr-ledger.jsonl';
    const row = {
      scope: 'dot',
      dot_id: 'repo-guardian',
      kr_id: 'pipeline_failure_free_ratio',
      value: 15.7,
      measured_at: 't',
    };
    const liveDaemons = new Set(['dot-repo-guardian']);
    expect(isLiveRuntimeRow(KR, row, { liveDaemons })).toBe(true);
    expect(isLiveRuntimeRow(KR, { ...row, dot_id: 'other' }, { liveDaemons })).toBe(false);
    expect(isLiveRuntimeRow(KR, row)).toBe(false);
    expect(isLiveRuntimeRow(KR, { ...row, scope: 'mission' }, { liveDaemons })).toBe(false);
  });

  it('attributes dot-signal rows to the dot heartbeat the row names', () => {
    const SIGNALS = 'active/shared/runtime/dot-signal-ledger.jsonl';
    const row = { dot_id: 'repo-guardian', signal: 's', healthy: true, measured_at: 't' };
    const liveDaemons = new Set(['dot-repo-guardian']);
    expect(isLiveRuntimeRow(SIGNALS, row, { liveDaemons })).toBe(true);
    expect(isLiveRuntimeRow(SIGNALS, row)).toBe(false);
    expect(isLiveRuntimeRow(SIGNALS, { ...row, dot_id: 'other' }, { liveDaemons })).toBe(false);
  });

  it('attributes runtime-health samples to the daemon heartbeat the row names', () => {
    const HEALTH = 'active/shared/runtime/health/runtime-health.jsonl';
    const row = {
      timestamp: '2026-11-30T00:00:00.000Z',
      process_name: 'chronos-daemon',
      rss_mb: 100,
      heap_used_mb: 50,
    };
    const liveDaemons = new Set(['chronos-daemon', 'agent-runtime-supervisor-daemon']);
    expect(isLiveRuntimeRow(HEALTH, row, { liveDaemons })).toBe(true);
    // A sampler name without the `-daemon` heartbeat suffix still matches.
    expect(
      isLiveRuntimeRow(
        HEALTH,
        { ...row, process_name: 'agent-runtime-supervisor' },
        { liveDaemons }
      )
    ).toBe(true);
    // And the reverse direction: a `-daemon`-suffixed sampler name matches a
    // bare heartbeat id.
    expect(
      isLiveRuntimeRow(
        HEALTH,
        { ...row, process_name: 'chronos-daemon' },
        { liveDaemons: new Set(['chronos']) }
      )
    ).toBe(true);
    expect(isLiveRuntimeRow(HEALTH, row)).toBe(false);
    expect(
      isLiveRuntimeRow(HEALTH, { ...row, process_name: 'vitest-child' }, { liveDaemons })
    ).toBe(false);
    expect(isLiveRuntimeRow(HEALTH, { ...row, rss_mb: undefined }, { liveDaemons })).toBe(false);
  });

  it('attributes audit rows through a recorded delivery correlation', () => {
    const AUDIT = 'active/shared/logs/audit/audit-2026-11-30.jsonl';
    const row = {
      id: 'AUD-1',
      timestamp: 't',
      agentId: 'chronos_gateway',
      action: 'trigger.delivered',
      correlationId: 'cron:job@2026-11-30T10:00',
      metadata: {},
    };
    const deliveryIds = new Set(['cron:job@2026-11-30T10:00']);
    expect(isLiveRuntimeRow(AUDIT, row, { deliveryIds })).toBe(true);
    expect(isLiveRuntimeRow(AUDIT, row, { deliveryIds: new Set() })).toBe(false);
    // metadata.delivery_id correlates against journal delivery/claim ids too.
    const metaRow = {
      ...row,
      correlationId: undefined,
      metadata: { delivery_id: 'cron-run:abc' },
    };
    expect(isLiveRuntimeRow(AUDIT, metaRow, { deliveryIds: new Set(['cron-run:abc']) })).toBe(true);
  });

  it('attributes broker decision audit rows only while the supervisor is live', () => {
    const AUDIT = 'active/shared/logs/audit/audit-2026-11-30.jsonl';
    const row = {
      id: 'AUD-2',
      timestamp: 't',
      agentId: 'surface_runtime',
      action: 'provider_selection',
      metadata: {},
    };
    const liveDaemons = new Set(['agent-runtime-supervisor-daemon']);
    expect(isLiveRuntimeRow(AUDIT, row, { liveDaemons })).toBe(true);
    expect(
      isLiveRuntimeRow(AUDIT, { ...row, action: 'reasoning_runtime_selection' }, { liveDaemons })
    ).toBe(true);
    expect(isLiveRuntimeRow(AUDIT, row, { liveDaemons: new Set() })).toBe(false);
    expect(isLiveRuntimeRow(AUDIT, { ...row, action: 'approval.granted' }, { liveDaemons })).toBe(
      false
    );
    expect(isLiveRuntimeRow(AUDIT, { ...row, agentId: 'test_actor' }, { liveDaemons })).toBe(false);
    expect(isLiveRuntimeRow(AUDIT, { id: 'x' }, { liveDaemons })).toBe(false);
  });
});

describe('collectDeliveryIds', () => {
  it('collects idempotency keys and skips unparseable lines', () => {
    const text =
      `${JSON.stringify({ idempotencyKey: 'a' })}\n` +
      'not json\n' +
      `${JSON.stringify({ other: 'b' })}\n` +
      `${JSON.stringify({ idempotencyKey: 'c' })}\n`;
    expect(collectDeliveryIds(text)).toEqual(new Set(['a', 'c']));
  });

  it('collects the journal delivery and claim ids alongside idempotency keys', () => {
    const text =
      `${JSON.stringify({ idempotencyKey: 'a', deliveryId: 'd-1', claimId: 'c-1' })}\n` +
      `${JSON.stringify({ deliveryId: 'd-2' })}\n`;
    expect(collectDeliveryIds(text)).toEqual(new Set(['a', 'd-1', 'c-1', 'd-2']));
  });
});

describe('liveStoreAttribution', () => {
  const store = (ids: string[]) =>
    JSON.stringify({ version: 1, schedules: ids.map((id) => ({ id, name: id })) });
  const HEARTBEAT = 'active/shared/runtime/heartbeats/supervisor-daemon.json';
  const DOT = 'active/shared/runtime/dot/public/shared/autonomy/repo-guardian.json';

  it('signatures the sorted schedule id set, ignoring bookkeeping', () => {
    expect(liveStoreAttribution(PIPELINE_SCHEDULES_STORE, store(['a', 'b']))?.signature).toEqual(
      liveStoreAttribution(PIPELINE_SCHEDULES_STORE, store(['b', 'a']))?.signature
    );
    expect(liveStoreAttribution(PIPELINE_SCHEDULES_STORE, store(['a']))?.signature).not.toEqual(
      liveStoreAttribution(PIPELINE_SCHEDULES_STORE, store(['a', 'b']))?.signature
    );
  });

  it('signatures a heartbeat by daemon identity and pins the writer pid', () => {
    const beat = JSON.stringify({ daemon_id: 'sup', pid: LIVE_PID, status: 'running' });
    const next = JSON.stringify({
      daemon_id: 'sup',
      pid: LIVE_PID,
      status: 'running',
      timestamp: 'later',
    });
    const attribution = liveStoreAttribution(HEARTBEAT, beat);
    expect(attribution?.signature).toEqual(liveStoreAttribution(HEARTBEAT, next)?.signature);
    expect(attribution?.livePid).toBe(LIVE_PID);
    expect(liveStoreAttribution(HEARTBEAT, beat)?.signature).not.toEqual(
      liveStoreAttribution(
        HEARTBEAT,
        JSON.stringify({ daemon_id: 'sup', pid: 42, status: 'running' })
      )?.signature
    );
    expect(liveStoreAttribution(HEARTBEAT, JSON.stringify({ daemon_id: 'sup' }))).toBeUndefined();
  });

  it('signatures a dot autonomy record by identity, level and history length', () => {
    const base = {
      dot_id: 'repo-guardian',
      level: 'L3',
      since: 's',
      history: [{ a: 1 }],
      last_promotion_check_day: 'd',
    };
    const rewritten = { ...base, history: [{ a: 1 }] };
    expect(liveStoreAttribution(DOT, JSON.stringify(base))?.signature).toEqual(
      liveStoreAttribution(DOT, JSON.stringify(rewritten))?.signature
    );
    expect(liveStoreAttribution(DOT, JSON.stringify(base))?.signature).not.toEqual(
      liveStoreAttribution(DOT, JSON.stringify({ ...base, history: [{ a: 1 }, { a: 2 }] }))
        ?.signature
    );
  });

  it('returns undefined for other files and unparseable content', () => {
    expect(liveStoreAttribution('active/shared/runtime/other.json', store(['a']))).toBeUndefined();
    expect(liveStoreAttribution(PIPELINE_SCHEDULES_STORE, 'not json')).toBeUndefined();
    expect(liveStoreAttribution(PIPELINE_SCHEDULES_STORE, '{}')).toBeUndefined();
    expect(liveStoreAttribution(DOT, '{}')).toBeUndefined();
  });

  it('signatures a watchdog last-run report by its anomaly sets, not the timestamp', () => {
    const WATCHDOG = 'active/shared/runtime/heartbeats/watchdog-runs/last-run.json';
    const base = { timestamp: 't1', unhealthy: {}, confirmed: [], alerted: [] };
    const next = { timestamp: 't2', unhealthy: {}, confirmed: [], alerted: [] };
    expect(liveStoreAttribution(WATCHDOG, JSON.stringify(base))?.signature).toEqual(
      liveStoreAttribution(WATCHDOG, JSON.stringify(next))?.signature
    );
    expect(liveStoreAttribution(WATCHDOG, JSON.stringify(base))?.signature).not.toEqual(
      liveStoreAttribution(WATCHDOG, JSON.stringify({ ...base, unhealthy: { chronos: 'stale' } }))
        ?.signature
    );
    expect(liveStoreAttribution(WATCHDOG, JSON.stringify({ timestamp: 't' }))).toBeUndefined();
  });

  it('signatures a session-length tracker by version and session id only', () => {
    const LENGTH = 'active/shared/runtime/session-length/devin-example.json';
    const base = {
      version: 1,
      session_id: 'example',
      prompts: 5,
      tool_events: 112,
      updated_at: 't1',
    };
    const next = { ...base, prompts: 6, tool_events: 130, updated_at: 't2' };
    expect(liveStoreAttribution(LENGTH, JSON.stringify(base))?.signature).toEqual(
      liveStoreAttribution(LENGTH, JSON.stringify(next))?.signature
    );
    expect(liveStoreAttribution(LENGTH, JSON.stringify(base))?.signature).not.toEqual(
      liveStoreAttribution(LENGTH, JSON.stringify({ ...base, session_id: 'other' }))?.signature
    );
    expect(liveStoreAttribution(LENGTH, JSON.stringify({ version: 1 }))).toBeUndefined();
  });

  it('signatures provider probe stores by their provider id sets', () => {
    const CACHE = 'active/shared/runtime/provider-cache.json';
    const REGISTRY = 'active/shared/runtime/provider-capability-registry.json';
    const cache = (ids: string[], ts = 1) =>
      JSON.stringify({ ts, providers: ids.map((provider) => ({ provider, installed: true })) });
    const registry = (ids: string[], at = 't') =>
      JSON.stringify({
        computed_at: at,
        ttl_ms: 900000,
        value: ids.map((provider_id) => ({ provider_id, binary_found: true })),
      });
    // Recomputed with a fresh timestamp but the same provider set: attributed.
    expect(liveStoreAttribution(CACHE, cache(['a', 'b'], 1))?.signature).toEqual(
      liveStoreAttribution(CACHE, cache(['b', 'a'], 2))?.signature
    );
    expect(liveStoreAttribution(REGISTRY, registry(['a'], 't1'))?.signature).toEqual(
      liveStoreAttribution(REGISTRY, registry(['a'], 't2'))?.signature
    );
    // A provider appearing or disappearing is a real change.
    expect(liveStoreAttribution(CACHE, cache(['a'], 1))?.signature).not.toEqual(
      liveStoreAttribution(CACHE, cache(['a', 'b'], 2))?.signature
    );
    expect(liveStoreAttribution(CACHE, '{ "providers": "x" }')).toBeUndefined();
    expect(liveStoreAttribution(REGISTRY, '{}')).toBeUndefined();
  });

  it('declares schedules, heartbeat and dot-autonomy stores as runtime store files', () => {
    expect(isLiveRuntimeStoreFile(PIPELINE_SCHEDULES_STORE)).toBe(true);
    expect(isLiveRuntimeStoreFile(HEARTBEAT)).toBe(true);
    expect(isLiveRuntimeStoreFile(DOT)).toBe(true);
    expect(
      isLiveRuntimeStoreFile('active/shared/runtime/heartbeats/watchdog-runs/last-run.json')
    ).toBe(true);
    expect(isLiveRuntimeStoreFile('active/shared/runtime/session-length/devin-x.json')).toBe(true);
    expect(isLiveRuntimeStoreFile('active/shared/runtime/provider-cache.json')).toBe(true);
    expect(isLiveRuntimeStoreFile('active/shared/runtime/provider-capability-registry.json')).toBe(
      true
    );
    expect(isLiveRuntimeStoreFile(TRIGGER_DELIVERY_JOURNAL)).toBe(false);
    expect(isLiveRuntimeStoreFile('active/shared/runtime/dot/x.json')).toBe(false);
  });
});

describe('isWorkerEventLedgerFile', () => {
  it('matches flat and mission-partitioned worker-event ledgers', () => {
    expect(isWorkerEventLedgerFile(EVENTS)).toBe(true);
    expect(isWorkerEventLedgerFile(MISSION_EVENTS)).toBe(true);
    expect(isWorkerEventLedgerFile(PROCLOG)).toBe(false);
  });
});

describe('isDaemonOwnedJournalFile', () => {
  it('matches the supervisor decision ledger and dot key-result ledgers', () => {
    expect(
      isDaemonOwnedJournalFile(
        'active/shared/observability/mission-control/agent-runtime-supervisor-events-2026-11-30.jsonl'
      )
    ).toBe(true);
    expect(
      isDaemonOwnedJournalFile('active/shared/runtime/dot/public/shared/kr-ledger.jsonl')
    ).toBe(true);
    expect(isDaemonOwnedJournalFile('active/shared/runtime/dot-signal-ledger.jsonl')).toBe(true);
    expect(isDaemonOwnedJournalFile('active/shared/runtime/health/runtime-health.jsonl')).toBe(
      true
    );
    expect(isDaemonOwnedJournalFile('active/shared/logs/audit/audit-2026-11-30.jsonl')).toBe(true);
    expect(isDaemonOwnedJournalFile(EVENTS)).toBe(false);
    expect(isDaemonOwnedJournalFile('active/shared/runtime/dot/x.jsonl')).toBe(false);
  });
});

describe('isAuditLedgerFile', () => {
  it('matches daily audit-chain files only', () => {
    expect(isAuditLedgerFile('active/shared/logs/audit/audit-2026-11-30.jsonl')).toBe(true);
    expect(isAuditLedgerFile('active/shared/logs/audit/notes.txt')).toBe(false);
    expect(isAuditLedgerFile('active/shared/logs/audit/nested/audit-1.jsonl')).toBe(false);
  });
});

describe('heartbeatIdentity', () => {
  it('extracts the daemon identity a heartbeat claims, rejecting malformed docs', () => {
    expect(
      heartbeatIdentity(JSON.stringify({ daemon_id: 'chronos-daemon', pid: 42, status: 'running' }))
    ).toEqual({ daemonId: 'chronos-daemon', pid: 42 });
    expect(heartbeatIdentity(JSON.stringify({ daemon_id: 'x' }))).toBeUndefined();
    expect(heartbeatIdentity('not json')).toBeUndefined();
    expect(heartbeatIdentity('[]')).toBeUndefined();
  });
});
