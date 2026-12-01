import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  pathResolver,
  safeAppendFileSync,
  safeMkdir,
  safeMoveSync,
  safeRmSync,
  safeWriteFile,
} from '@agent/core';
import {
  isSessionHookAuditRow,
  isSessionHookMetricsRow,
  sessionHookProvenance,
} from '../libs/core/provider/session-hook-provenance.js';
import {
  LIVE_STATE_ROOTS,
  grewOnlyBySessionHooks,
  snapshot,
  summarizeLeaks,
} from './vitest-active-leak-guard.js';

const FIXTURE_ROOT = pathResolver.sharedTmp(`vitest-leak-guard-${process.pid}`);

function write(relative: string, content = 'x'): void {
  const file = path.join(FIXTURE_ROOT, relative);
  safeMkdir(path.dirname(file), { recursive: true });
  safeWriteFile(file, content);
}

describe('vitest live-state leak guard', () => {
  beforeEach(() => {
    safeRmSync(FIXTURE_ROOT, { recursive: true, force: true });
    write('active/missions/existing.json');
    write('knowledge/personal/README.md');
  });

  afterEach(() => {
    safeRmSync(FIXTURE_ROOT, { recursive: true, force: true });
  });

  it('snapshots the gitignored live roots outside active/', () => {
    expect(LIVE_STATE_ROOTS).toEqual(
      expect.arrayContaining([
        'active',
        'knowledge/personal',
        'knowledge/confidential',
        'customer',
        'work/metrics',
      ])
    );
  });

  it('reports files created in the tenant registry and customer overlays', () => {
    const before = snapshot(FIXTURE_ROOT);
    write('knowledge/personal/tenants/default.json', '{}');
    write('knowledge/confidential/probe-co/notes.md');
    write('customer/probe-co/customer.json');
    write('active/shared/tmp/scratch.json');
    write('knowledge/public/ignored.md');

    const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT));

    expect(leaks.created).toEqual([
      'customer/probe-co/customer.json',
      'knowledge/confidential/probe-co/notes.md',
      'knowledge/personal/tenants/default.json',
    ]);
    expect(leaks.grown).toEqual([]);
    expect(leaks.by_area).toEqual({
      'customer/probe-co/customer.json': 1,
      'knowledge/confidential/probe-co/notes.md': 1,
      'knowledge/personal/tenants/default.json': 1,
    });
  });

  it('reports a tracked personal-tier file that grew', () => {
    const before = snapshot(FIXTURE_ROOT);
    write('knowledge/personal/README.md', 'grown');

    expect(summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT).grown).toEqual([
      'knowledge/personal/README.md',
    ]);
  });

  describe('agent-session hook appends to the live audit chain', () => {
    const AUDIT = 'active/shared/logs/audit/audit-2026-11-13.jsonl';
    const existingRow = { id: 'AUD-OLD-1', agentId: 'mission_controller', action: 'x' };

    // The row shape recordPostToolUse writes from a hook process (no VITEST in its env).
    const hookRow = (n: number) => ({
      id: `AUD-HOOK-${n}`,
      timestamp: '2026-11-13T00:00:00.000Z',
      agentId: 'claude-code',
      action: 'claude_code_tool',
      operation: 'Bash',
      result: 'completed',
      metadata: {
        tool: 'Bash',
        command: 'pnpm exec vitest run',
        cwd: '/repo',
        session_hook: sessionHookProvenance('claude', 'PostToolUse', 'session-abc', {}),
      },
      previousHash: 'a',
      currentHash: 'b',
    });
    // The same tool row written by a test: no provenance stamp.
    const testRow = { ...hookRow(99), metadata: { tool: 'Bash', command: 'fixture' } };

    const jsonl = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    const append = (content: string) => safeAppendFileSync(path.join(FIXTURE_ROOT, AUDIT), content);

    beforeEach(() => {
      write(AUDIT, jsonl(existingRow));
    });

    it('stamps hook rows only outside Vitest and only with a host session id', () => {
      expect(sessionHookProvenance('claude', 'Stop', 's1', {})).toEqual({
        host: 'claude',
        event: 'Stop',
        session_id: 's1',
      });
      expect(sessionHookProvenance('claude', 'Stop', 's1', { VITEST: 'true' })).toBeUndefined();
      expect(sessionHookProvenance('claude', 'Stop', '', {})).toBeUndefined();
      expect(sessionHookProvenance('claude', 'Stop', undefined, {})).toBeUndefined();
    });

    it('refuses the stamp when any test-run marker is set (a test child spawned with VITEST: "")', () => {
      for (const env of [
        { VITEST: '', KYBERION_VITEST_RUN_ID: 'run-1' },
        { VITEST: '', VITEST_POOL_ID: '3' },
        { VITEST_WORKER_ID: '2' },
      ]) {
        expect(sessionHookProvenance('claude', 'PostToolUse', 's1', env)).toBeUndefined();
      }
    });

    it('does not report growth made only of stamped session-hook rows', () => {
      const before = snapshot(FIXTURE_ROOT);
      append(jsonl(hookRow(1), hookRow(2)));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.grown).toEqual([]);
      expect(leaks.created).toEqual([]);
      expect(leaks.session_hook_appends).toEqual([AUDIT]);
    });

    it('reports an unstamped append to the same file', () => {
      const before = snapshot(FIXTURE_ROOT);
      append(jsonl(testRow));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.grown).toEqual([AUDIT]);
      expect(leaks.session_hook_appends).toEqual([]);
    });

    it('reports a mixed append (hook rows plus one test row) and names the file', () => {
      const before = snapshot(FIXTURE_ROOT);
      append(jsonl(hookRow(1), testRow, hookRow(2)));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.grown).toEqual([AUDIT]);
      expect(leaks.by_area).toEqual({ 'active/shared/logs/audit': 1 });
      // The first unattributed line and its row kind, never its payload.
      expect(leaks.grown_unattributed[AUDIT]).toEqual({
        reason: 'row is not an attributed row',
        line: 2,
        agentId: 'claude-code',
        action: 'claude_code_tool',
      });
      expect(JSON.stringify(leaks.grown_unattributed)).not.toContain('fixture');
    });

    it('reports a replaced file that regrew with stamped rows (inode changed)', () => {
      const before = snapshot(FIXTURE_ROOT);
      write(`${AUDIT}.next`, jsonl(existingRow, hookRow(1)));
      safeRmSync(path.join(FIXTURE_ROOT, AUDIT));
      safeMoveSync(path.join(FIXTURE_ROOT, `${AUDIT}.next`), path.join(FIXTURE_ROOT, AUDIT));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.grown).toEqual([AUDIT]);
      expect(leaks.grown_unattributed[AUDIT]?.reason).toContain('inode changed');
    });

    it('drops a created lock gone at report time, and reports one that still exists', () => {
      const before = snapshot(FIXTURE_ROOT);
      write('active/shared/runtime/locks/audit-chain-global.lock', '{"pid":1}');
      write('active/shared/runtime/locks/stale.lock', '{"pid":2}');
      const after = snapshot(FIXTURE_ROOT);
      safeRmSync(path.join(FIXTURE_ROOT, 'active/shared/runtime/locks/audit-chain-global.lock'));

      const leaks = summarizeLeaks(before, after, FIXTURE_ROOT);

      expect(leaks.transient_locks).toEqual([
        'active/shared/runtime/locks/audit-chain-global.lock',
      ]);
      expect(leaks.created).toEqual(['active/shared/runtime/locks/stale.lock']);
    });

    it('a created non-lock file gone at report time is still reported', () => {
      const before = snapshot(FIXTURE_ROOT);
      write('active/missions/gone.json');
      const after = snapshot(FIXTURE_ROOT);
      safeRmSync(path.join(FIXTURE_ROOT, 'active/missions/gone.json'));

      expect(summarizeLeaks(before, after, FIXTURE_ROOT).created).toEqual([
        'active/missions/gone.json',
      ]);
    });

    it('rejects a stamp on a row that is not a hook-recorded action', () => {
      const forged = { ...hookRow(1), agentId: 'mission_controller' };
      const wrongEvent = {
        ...hookRow(2),
        metadata: {
          ...hookRow(2).metadata,
          session_hook: { host: 'claude', event: 'Stop', session_id: 's' },
        },
      };
      expect(isSessionHookAuditRow(hookRow(1))).toBe(true);
      expect(isSessionHookAuditRow(forged)).toBe(false);
      expect(isSessionHookAuditRow(wrongEvent)).toBe(false);
    });

    it('still reports a created file even when all its rows are stamped', () => {
      const before = snapshot(FIXTURE_ROOT);
      write('active/shared/logs/audit/audit-2026-11-14.jsonl', jsonl(hookRow(1)));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.created).toEqual(['active/shared/logs/audit/audit-2026-11-14.jsonl']);
      expect(leaks.session_hook_appends).toEqual([]);
      // Named as the likely rollover cause, still listed as created — but a
      // proven-attributed file does not feed the unattributed count that the
      // headline total and strict mode use.
      expect(leaks.created_session_hook_only).toEqual([
        'active/shared/logs/audit/audit-2026-11-14.jsonl',
      ]);
      expect(leaks.created_unattributed).toEqual([]);
      expect(leaks.by_area).toEqual({});
    });

    it('names a created tenant audit-mirror file holding only stamped rows as a rollover too', () => {
      const MIRROR =
        'active/shared/runtime/audit-mirror/confidential/probe-co/audit-2026-11-14.jsonl';
      const before = snapshot(FIXTURE_ROOT);
      write('active/shared/logs/audit/audit-2026-11-14.jsonl', jsonl(hookRow(1)));
      write(MIRROR, jsonl(hookRow(1)));

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.created).toHaveLength(2);
      expect(leaks.created_session_hook_only).toEqual([
        'active/shared/logs/audit/audit-2026-11-14.jsonl',
        MIRROR,
      ]);
    });

    it('does not name a created audit file with an unstamped row as a rollover', () => {
      const before = snapshot(FIXTURE_ROOT);
      write('active/shared/logs/audit/audit-2026-11-14.jsonl', jsonl(hookRow(1), testRow));
      write('active/missions/new.jsonl', jsonl(hookRow(2))); // outside the audit log dir

      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);

      expect(leaks.created).toHaveLength(2);
      expect(leaks.created_session_hook_only).toEqual([]);
    });

    it('fails closed when the appended region cannot be parsed', () => {
      for (const bad of [
        `${JSON.stringify(hookRow(1))}\n{"truncated":`, // torn last row
        `${JSON.stringify(hookRow(1))}\nnot json\n`, // unparseable line
      ]) {
        write(AUDIT, jsonl(existingRow));
        const before = snapshot(FIXTURE_ROOT);
        append(bad);
        expect(summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT).grown).toEqual([AUDIT]);
      }
    });

    it('fails closed when the appended region continues a row it never saw whole', () => {
      write(AUDIT, `${JSON.stringify(existingRow)}\n{"partial":`);
      const before = snapshot(FIXTURE_ROOT);
      append(`1}\n${JSON.stringify(hookRow(1))}\n`);

      expect(summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT).grown).toEqual([AUDIT]);
    });

    it('fails closed when the grown file cannot be read', () => {
      expect(grewOnlyBySessionHooks(path.join(FIXTURE_ROOT, 'missing.jsonl'), 0, 10)).toBe(false);
    });
  });

  describe('live-runtime appends by hosted daemons', () => {
    const DELIVERIES = 'active/shared/runtime/trigger-deliveries.jsonl';
    const PROCLOG = 'active/shared/logs/process/chronos_daemon.log';
    const EVENTS = 'active/shared/logs/worker-events/worker-events-2026-11-30.jsonl';
    const SCHEDULES = 'active/shared/runtime/pipeline-schedules.json';
    // A pid that exists while the suite runs stands in for a live daemon.
    const LIVE_PID = process.pid;
    // Well above any platform pid ceiling: guaranteed dead for the liveness probe.
    const DEAD_PID = 0x7ffffffe;

    const deliveryRow = (n: number, pid: number | null = LIVE_PID) => ({
      idempotencyKey: `cron:daily-job:0 * * * *@2026-11-30T10:0${n}`,
      source: 'cron',
      status: 'delivered',
      createdBy: { authority_role: 'infrastructure_sentinel', level: 40 },
      recordedAt: '2026-11-30T01:00:00.000Z',
      deliveryId: 'dot-wake:delivered',
      claimId: `claim-${n}`,
      ...(typeof pid === 'number' ? { claimOwnerPid: pid } : {}),
      attempt: 1,
    });
    const logRow = (pid: number | undefined = LIVE_PID) => ({
      ts: '2026-11-30T01:00:52.005Z',
      level: 'info',
      name: 'chronos_daemon',
      msg: '[CHRONOS] ✓ daily-job: succeeded',
      ...(pid !== undefined ? { meta: { pid, emitter: 'core' } } : {}),
    });
    const eventRow = (deliveryId?: string) => ({
      type: 'step_end',
      ts: '2026-11-30T01:00:52.004Z',
      seq: 311,
      ...(deliveryId !== undefined ? { source: { trigger_delivery_id: deliveryId } } : {}),
      payload: { status: 'success' },
    });
    const schedulesJson = (ids: string[]) =>
      JSON.stringify({
        version: 1,
        schedules: ids.map((id) => ({ id, name: id, pipelinePath: `pipelines/${id}.json` })),
      });

    const jsonl = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    const append = (rel: string, content: string) =>
      safeAppendFileSync(path.join(FIXTURE_ROOT, rel), content);
    const grownAfter = (rel: string, content: string) => {
      const before = snapshot(FIXTURE_ROOT);
      append(rel, content);
      return summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
    };

    it('does not report delivery rows whose claimed writer pid is alive', () => {
      write(DELIVERIES, jsonl(deliveryRow(1)));
      const leaks = grownAfter(DELIVERIES, jsonl(deliveryRow(2), deliveryRow(3)));
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([DELIVERIES]);
    });

    it('reports a delivery row whose writer pid is dead or missing', () => {
      write(DELIVERIES, jsonl(deliveryRow(1)));
      expect(grownAfter(DELIVERIES, jsonl(deliveryRow(2, DEAD_PID))).grown).toEqual([DELIVERIES]);
      write(DELIVERIES, jsonl(deliveryRow(1)));
      expect(grownAfter(DELIVERIES, jsonl(deliveryRow(2, null))).grown).toEqual([DELIVERIES]);
    });

    it('reports a malformed delivery row even with a live pid', () => {
      write(DELIVERIES, jsonl(deliveryRow(1)));
      const bad = { claimOwnerPid: LIVE_PID, note: 'not a delivery' };
      expect(grownAfter(DELIVERIES, jsonl(bad)).grown).toEqual([DELIVERIES]);
    });

    it('does not report process-log rows stamped with a live writer pid', () => {
      write(PROCLOG, jsonl(logRow()));
      const leaks = grownAfter(PROCLOG, jsonl(logRow(), logRow()));
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([PROCLOG]);
    });

    it('reports a process-log row whose pid is dead', () => {
      write(PROCLOG, jsonl(logRow()));
      expect(grownAfter(PROCLOG, jsonl(logRow(DEAD_PID))).grown).toEqual([PROCLOG]);
    });

    it('attributes a worker event correlated to a recorded delivery', () => {
      const delivery = deliveryRow(7);
      write(DELIVERIES, jsonl(delivery));
      write(EVENTS, jsonl(eventRow('cron:older-job@2026-11-29T09:00')));
      const leaks = grownAfter(EVENTS, jsonl(eventRow(delivery.idempotencyKey)));
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([EVENTS]);
    });

    it('reports a worker event naming a delivery the journal does not know', () => {
      write(DELIVERIES, jsonl(deliveryRow(7)));
      write(EVENTS, jsonl(eventRow('cron:older-job@2026-11-29T09:00')));
      expect(grownAfter(EVENTS, jsonl(eventRow('cron:forged@2026-11-30T11:00'))).grown).toEqual([
        EVENTS,
      ]);
    });

    it('reports a worker event without a delivery correlation', () => {
      write(EVENTS, jsonl(eventRow('cron:older-job@2026-11-29T09:00')));
      expect(grownAfter(EVENTS, jsonl(eventRow())).grown).toEqual([EVENTS]);
    });

    it('does not report a re-saved schedule store with an unchanged id set', () => {
      write(SCHEDULES, schedulesJson(['a-daily', 'b-hourly']));
      const before = snapshot(FIXTURE_ROOT);
      // Replace the file (new inode) with the same schedule ids — bookkeeping churn.
      write(`${SCHEDULES}.next`, schedulesJson(['b-hourly', 'a-daily']));
      safeRmSync(path.join(FIXTURE_ROOT, SCHEDULES));
      safeMoveSync(
        path.join(FIXTURE_ROOT, `${SCHEDULES}.next`),
        path.join(FIXTURE_ROOT, SCHEDULES)
      );
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([SCHEDULES]);
    });

    it('reports a replaced schedule store whose id set changed', () => {
      write(SCHEDULES, schedulesJson(['a-daily']));
      const before = snapshot(FIXTURE_ROOT);
      write(`${SCHEDULES}.next`, schedulesJson(['a-daily', 'c-injected']));
      safeRmSync(path.join(FIXTURE_ROOT, SCHEDULES));
      safeMoveSync(
        path.join(FIXTURE_ROOT, `${SCHEDULES}.next`),
        path.join(FIXTURE_ROOT, SCHEDULES)
      );
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([SCHEDULES]);
    });

    it('attributes a heartbeat rewrite by the same live daemon only', () => {
      const HEARTBEAT = 'active/shared/runtime/heartbeats/supervisor-daemon.json';
      const beat = (pid: number, ts: string) =>
        JSON.stringify({ daemon_id: 'sup', pid, status: 'running', timestamp: ts });
      write(HEARTBEAT, beat(LIVE_PID, 't1'));
      const before = snapshot(FIXTURE_ROOT);
      write(`${HEARTBEAT}.next`, beat(LIVE_PID, 't2'));
      safeRmSync(path.join(FIXTURE_ROOT, HEARTBEAT));
      safeMoveSync(
        path.join(FIXTURE_ROOT, `${HEARTBEAT}.next`),
        path.join(FIXTURE_ROOT, HEARTBEAT)
      );
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([HEARTBEAT]);
    });

    it('reports a heartbeat rewrite claiming a dead pid', () => {
      const HEARTBEAT = 'active/shared/runtime/heartbeats/supervisor-daemon.json';
      const beat = (pid: number) =>
        JSON.stringify({ daemon_id: 'sup', pid, status: 'running', timestamp: 't' });
      write(HEARTBEAT, beat(DEAD_PID));
      const before = snapshot(FIXTURE_ROOT);
      write(`${HEARTBEAT}.next`, beat(DEAD_PID));
      safeRmSync(path.join(FIXTURE_ROOT, HEARTBEAT));
      safeMoveSync(
        path.join(FIXTURE_ROOT, `${HEARTBEAT}.next`),
        path.join(FIXTURE_ROOT, HEARTBEAT)
      );
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([HEARTBEAT]);
    });

    it('attributes a dot-autonomy rewrite with an unchanged identity projection', () => {
      const DOT = 'active/shared/runtime/dot/public/shared/autonomy/repo-guardian.json';
      const state = (checkDay: string) =>
        JSON.stringify({
          dot_id: 'repo-guardian',
          level: 'L3',
          since: 's',
          history: [{ level: 'L3', at: 'a' }],
          last_promotion_check_day: checkDay,
        });
      write(DOT, state('d1'));
      const before = snapshot(FIXTURE_ROOT);
      write(`${DOT}.next`, state('d1'));
      safeRmSync(path.join(FIXTURE_ROOT, DOT));
      safeMoveSync(path.join(FIXTURE_ROOT, `${DOT}.next`), path.join(FIXTURE_ROOT, DOT));
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([DOT]);
    });

    it('names a created ledger holding only live-runtime rows', () => {
      const before = snapshot(FIXTURE_ROOT);
      write('active/shared/logs/process/worker_daemon.log', jsonl(logRow(), logRow()));
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.created).toEqual(['active/shared/logs/process/worker_daemon.log']);
      expect(leaks.created_live_runtime_only).toEqual([
        'active/shared/logs/process/worker_daemon.log',
      ]);
    });

    const heartbeat = (daemonId: string, pid: number) =>
      JSON.stringify({ daemon_id: daemonId, pid, status: 'running', timestamp: 't' });

    it('names a created declared store only while its pinned pid is alive', () => {
      const NEW_BEAT = 'active/shared/runtime/heartbeats/new-daemon.json';
      let before = snapshot(FIXTURE_ROOT);
      write(NEW_BEAT, heartbeat('new-daemon', LIVE_PID));
      let leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.created).toEqual([NEW_BEAT]);
      expect(leaks.created_live_runtime_only).toEqual([NEW_BEAT]);
      // A heartbeat claiming a dead pid is not attributed.
      safeRmSync(path.join(FIXTURE_ROOT, NEW_BEAT));
      before = snapshot(FIXTURE_ROOT);
      write(NEW_BEAT, heartbeat('new-daemon', DEAD_PID));
      leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.created).toEqual([NEW_BEAT]);
      expect(leaks.created_live_runtime_only).toEqual([]);
    });

    it('attributes supervisor decision rows while the supervisor heartbeat is live', () => {
      const EVENTS_LEDGER =
        'active/shared/observability/mission-control/agent-runtime-supervisor-events-2026-11-30.jsonl';
      const row = (n: number) => ({ ts: `t${n}`, decision: 'a2a_inflight_metric' });
      write(
        'active/shared/runtime/heartbeats/agent-runtime-supervisor-daemon.json',
        heartbeat('agent-runtime-supervisor-daemon', LIVE_PID)
      );
      write(EVENTS_LEDGER, jsonl(row(1)));
      const leaks = grownAfter(EVENTS_LEDGER, jsonl(row(2)));
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([EVENTS_LEDGER]);
    });

    it('reports supervisor decision rows when the supervisor heartbeat is dead', () => {
      const EVENTS_LEDGER =
        'active/shared/observability/mission-control/agent-runtime-supervisor-events-2026-11-30.jsonl';
      const row = (n: number) => ({ ts: `t${n}`, decision: 'a2a_inflight_metric' });
      write(
        'active/shared/runtime/heartbeats/agent-runtime-supervisor-daemon.json',
        heartbeat('agent-runtime-supervisor-daemon', DEAD_PID)
      );
      write(EVENTS_LEDGER, jsonl(row(1)));
      expect(grownAfter(EVENTS_LEDGER, jsonl(row(2))).grown).toEqual([EVENTS_LEDGER]);
    });

    it('attributes key-result rows to the dot heartbeat the row names', () => {
      const KR = 'active/shared/runtime/dot/public/shared/kr-ledger.jsonl';
      const row = (n: number) => ({
        scope: 'dot',
        dot_id: 'repo-guardian',
        kr_id: `kr-${n}`,
        measured_at: `t${n}`,
      });
      write(
        'active/shared/runtime/heartbeats/dot-repo-guardian.json',
        heartbeat('dot-repo-guardian', LIVE_PID)
      );
      write(KR, jsonl(row(1)));
      const leaks = grownAfter(KR, jsonl(row(2)));
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([KR]);
    });

    it('reports key-result rows naming a dot with no live heartbeat', () => {
      const KR = 'active/shared/runtime/dot/public/shared/kr-ledger.jsonl';
      const row = (n: number) => ({
        scope: 'dot',
        dot_id: 'ghost-dot',
        kr_id: `kr-${n}`,
        measured_at: `t${n}`,
      });
      write(KR, jsonl(row(1)));
      expect(grownAfter(KR, jsonl(row(2))).grown).toEqual([KR]);
    });

    it('attributes a watchdog last-run rewrite whose anomaly sets are unchanged', () => {
      const WATCHDOG = 'active/shared/runtime/heartbeats/watchdog-runs/last-run.json';
      const run = (ts: string) =>
        JSON.stringify({ timestamp: ts, unhealthy: {}, confirmed: [], alerted: [] });
      write(WATCHDOG, run('t1'));
      const before = snapshot(FIXTURE_ROOT);
      write(`${WATCHDOG}.next`, run('t2'));
      safeRmSync(path.join(FIXTURE_ROOT, WATCHDOG));
      safeMoveSync(path.join(FIXTURE_ROOT, `${WATCHDOG}.next`), path.join(FIXTURE_ROOT, WATCHDOG));
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([WATCHDOG]);
    });

    it('reports a live file deleted mid-run, and names a released lock transient', () => {
      const VICTIM = 'active/shared/runtime/reports/weekly-digest.json';
      const HELD_LOCK = 'active/shared/runtime/locks/report.lock';
      write(VICTIM, '{}');
      write(HELD_LOCK, String(LIVE_PID));
      const before = snapshot(FIXTURE_ROOT);
      safeRmSync(path.join(FIXTURE_ROOT, VICTIM));
      safeRmSync(path.join(FIXTURE_ROOT, HELD_LOCK));
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.removed).toEqual([VICTIM]);
      expect(leaks.transient_locks).toEqual([HELD_LOCK]);
    });

    it('attributes a byte-identical rewrite of a knowledge-tier profile file only', () => {
      const PROFILE = 'knowledge/personal/my-vision.md';
      write(PROFILE, '# Vision\n\nStable content.\n');
      const replace = (content: string) => {
        write(`${PROFILE}.next`, content);
        safeRmSync(path.join(FIXTURE_ROOT, PROFILE));
        safeMoveSync(path.join(FIXTURE_ROOT, `${PROFILE}.next`), path.join(FIXTURE_ROOT, PROFILE));
      };
      let before = snapshot(FIXTURE_ROOT);
      replace('# Vision\n\nStable content.\n');
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([PROFILE]);
      // A rewrite that changed content is reported.
      before = snapshot(FIXTURE_ROOT);
      replace('# Vision\n\nEdited content.\n');
      expect(summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT).grown).toEqual([PROFILE]);
    });

    it('attributes a session-length rewrite for the same session id only', () => {
      const LENGTH = 'active/shared/runtime/session-length/devin-example.json';
      const counters = (prompts: number, sessionId = 'example') =>
        JSON.stringify({
          version: 1,
          session_id: sessionId,
          prompts,
          tool_events: prompts * 20,
          updated_at: `t${prompts}`,
        });
      const replace = (content: string) => {
        write(`${LENGTH}.next`, content);
        safeRmSync(path.join(FIXTURE_ROOT, LENGTH));
        safeMoveSync(path.join(FIXTURE_ROOT, `${LENGTH}.next`), path.join(FIXTURE_ROOT, LENGTH));
      };
      write(LENGTH, counters(5));
      let before = snapshot(FIXTURE_ROOT);
      replace(counters(6));
      const leaks = summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
      expect(leaks.grown).toEqual([]);
      expect(leaks.live_runtime_writes).toEqual([LENGTH]);
      // A rewrite that changes the session id is a real change, not churn.
      before = snapshot(FIXTURE_ROOT);
      replace(counters(6, 'other'));
      expect(summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT).grown).toEqual([LENGTH]);
    });
  });

  describe('Stop-hook CLI usage rows in the execution-metrics ledger', () => {
    const LEDGER = 'work/metrics/execution-metrics.jsonl';
    // The row metrics.record('claude-code-cli', …) persists from recordCliUsage.
    const usageRow = (stamp: unknown = sessionHookProvenance('claude', 'Stop', 's-1', {})) => ({
      component: 'claude-code-cli',
      duration_ms: 0,
      status: 'success',
      timestamp: '2026-11-13T00:00:00.000Z',
      memory: { heapUsedMB: 1, heapTotalMB: 2, rssMB: 3 },
      model: 'claude-opus-4-8',
      agent: 'claude-code-cli',
      turns: 1,
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      cause: 'unattributed',
      ...(stamp ? { session_hook: stamp } : {}),
    });
    const otherRow = { ...usageRow(), component: 'wisdom-actuator', agent: 'wisdom-actuator' };
    const jsonl = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

    beforeEach(() => {
      write(LEDGER, jsonl(otherRow));
    });

    const grownAfter = (content: string) => {
      const before = snapshot(FIXTURE_ROOT);
      safeAppendFileSync(path.join(FIXTURE_ROOT, LEDGER), content);
      return summarizeLeaks(before, snapshot(FIXTURE_ROOT), FIXTURE_ROOT);
    };

    it('does not report growth made only of stamped Stop usage rows', () => {
      const leaks = grownAfter(jsonl(usageRow(), usageRow()));
      expect(leaks.grown).toEqual([]);
      expect(leaks.session_hook_appends).toEqual([LEDGER]);
    });

    it('reports a mixed append (stamped usage row plus an unstamped metrics row)', () => {
      expect(grownAfter(jsonl(usageRow(), usageRow(null))).grown).toEqual([LEDGER]);
    });

    it('reports a stamp on a row kind the Stop hook does not write', () => {
      const wrongComponent = { ...otherRow, session_hook: usageRow().session_hook };
      const wrongEvent = usageRow({ host: 'claude', event: 'PostToolUse', session_id: 's-1' });
      // An audit-shaped stamp location (metadata) is not the metrics row's.
      const nested = { ...usageRow(null), metadata: { session_hook: usageRow().session_hook } };
      for (const row of [wrongComponent, wrongEvent, nested]) {
        expect(isSessionHookMetricsRow(row)).toBe(false);
        write(LEDGER, jsonl(otherRow));
        expect(grownAfter(jsonl(row)).grown).toEqual([LEDGER]);
      }
      expect(isSessionHookMetricsRow(usageRow())).toBe(true);
    });
  });
});
