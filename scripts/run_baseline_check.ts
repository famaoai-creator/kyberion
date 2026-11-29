import * as path from 'node:path';
import { SovereignSentinel } from '@agent/core/pfc/SovereignSentinel';
import { validateService } from '@agent/core/service/service-validator';
import { pathResolver } from '@agent/core/path-resolver';
import { inspectInstalledIdentity } from './lib/installed-identity.js';
import {
  getRegisteredEnvText,
  isVitestProcess,
  parseSafeJsonInput,
  readJsonLines,
  setRegisteredEnv,
} from '@agent/core/foundation';
import {
  assertSafeRepositoryPath,
  safeAppendFileSync,
  safeExecResultAsync,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
} from '@agent/core/secure-io';
import { logger } from '@agent/core/core';
import { scratchPromotionCandidatesWarning } from '@agent/core/scratch-promotion-grace';
import { formatDiagnostic } from '@agent/core/logger';
import { withExecutionContext } from '@agent/core/authority';
import { loadServiceEndpointsCatalog } from '@agent/core/service/service-endpoint-registry';
import { killSwitch } from '@agent/core/governance/kill-switch';
import {
  readJanitorLastRunMs,
  readJanitorLastSubmissionMs as readJanitorLastSubmissionMarkerMs,
  writeJanitorSubmissionMarker,
  readSchedulerOpsAlertDays,
  writeSchedulerOpsAlertDay,
} from '@agent/core/storage-janitor';
import { listOrphanNhiIdentities } from '@agent/core/nhi-lifecycle-governance';
import { readReasoningDegraded } from '@agent/core/reasoning/reasoning-degradation';
import {
  readReasoningFailover,
  type ReasoningFailoverMarker,
} from '@agent/core/reasoning/reasoning-failover';
import { validateEnv } from '@agent/core/env-validator';
import { secretGuard } from '@agent/core/secret/secret-guard';
import {
  peekProviderCapabilityRegistry,
  loadProviderCapabilityRegistryAsync,
  DEFAULT_PROVIDER_CAPABILITY_TTL_MS,
  type ProviderCapability,
} from '@agent/core/provider/provider-capability-registry';
import { readDaemonHeartbeat, type DaemonHeartbeatStatus } from '@agent/core/daemon-heartbeat';
import {
  loadScheduleRegistry,
  type ScheduledPipeline,
} from '@agent/core/pipeline/pipeline-scheduler';
import { matchesCron } from '@agent/core/pipeline/cron-utils';
import {
  sendOpsAlert,
  resolveOpsAlertChannelStatus,
  type OpsAlertReceipt,
} from '@agent/core/ops-alert';
import {
  collectFailedSchedules,
  sweepFailedSchedules,
  type FailedScheduleFinding,
} from '@agent/core/knowledge/feedback-loop';
import { enqueueOperationalLearningSignal } from '@agent/core/operational-learning';
import {
  loadNotificationPreferences,
  resolveOperatorNotificationRoute,
} from '@agent/core/surface/operator-notifications';
import {
  hasRequiredServiceConnectionValue,
  loadServiceConnectionReadinessConfig,
} from '@agent/core/service/service-connection-readiness';
import { buildDesktopObservationReport } from '@agent/core/virtual/desktop-recording';
import { macosAutomationBridge } from '@agent/core/macos-automation-bridge';
import { isUIAutomationAvailable } from '@agent/core/virtual/os-automation';
import { listKnownAppCapabilities } from '@agent/core/virtual/os-app-adapters';
import { createScreenCaptureBridge } from '@agent/core/virtual/screen-capture-bridge';
import { probeDesktopObservationReadiness } from '@agent/core/virtual/desktop-observation-readiness';
import { spawnManagedProcess } from '@agent/core/managed-process';
import { runCoworkHealthCheck } from '@agent/shared-network/cowork-health-check';
import {
  loadBaselineCache,
  storeBaselineCache,
  type BaselineCacheSnapshot,
} from '@agent/core/baseline-check-cache';
import {
  evaluateOpsHealth,
  isSchedulerOpsFinding,
  formatOpsHealthFinding,
  type OpsHealthFinding,
  type OpsHealthReport,
} from '@agent/core/ops-health';
import { writeJanitorFailureMarker } from '@agent/core/ops-health-state';
import { collectOpsHealthInput } from './lib/ops-health-input.js';
import {
  readDaemonWatchdogRunState,
  watchdogConfirmsOutage,
} from './daemon/daemon_watchdog_state.js';
import { scanTenantDrift } from './watch/watch_tenant_drift.js';
import { defineScript, isDirectScript, ScriptExitError } from './lib/harness.js';
import { inspectBaselineBuildReadiness, type BuildReadiness } from './baseline_build_readiness.js';

type ReadinessRule = {
  required_keys_any?: string[];
  required?: boolean;
};

const BASELINE_CACHE_TTL_MS = 60 * 60 * 1000;
const JANITOR_MAINTENANCE_TTL_MS = 24 * 60 * 60 * 1000;

// AL-01: janitor liveness observation. The maintenance fallback above only
// re-submits the janitor job — it cannot see a submission machinery that is
// itself broken (job spawned but never completes). This freshness window is
// intentionally 2x the maintenance TTL: one missed daily run is absorbed by
// re-submission; a marker missing or older than 48h means the janitor is not
// actually running and the baseline must degrade to needs_attention (L8).
export const JANITOR_FRESHNESS_MAX_AGE_MS = 48 * 60 * 60 * 1000;

// EG-03: an active system with a silent audit ledger is not healthy.
export const AUDIT_LEDGER_FRESHNESS_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export interface AuditLedgerFreshness {
  fresh: boolean;
  last_entry_ms: number | null;
  age_ms: number | null;
  reason: string;
}

export function readAuditLedgerFreshness(
  auditDir = pathResolver.sharedLogsAudit(),
  nowMs = Date.now()
): AuditLedgerFreshness {
  try {
    const safeAuditDir = assertSafeRepositoryPath(auditDir, {
      allowMissingLeaf: true,
    });
    if (!safeExistsSync(safeAuditDir) || !safeLstat(safeAuditDir).isDirectory()) {
      return {
        fresh: false,
        last_entry_ms: null,
        age_ms: null,
        reason: 'missing',
      };
    }
    const files = safeReaddir(safeAuditDir)
      .filter((entry) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(entry))
      .sort();
    let lastEntryMs: number | null = null;
    for (const file of files) {
      let safeFile: string;
      try {
        safeFile = assertSafeRepositoryPath(path.join(safeAuditDir, file), {
          allowMissingLeaf: true,
        });
      } catch {
        continue;
      }
      if (!safeExistsSync(safeFile) || !safeLstat(safeFile).isFile()) continue;
      for (const entry of readJsonLines<{ timestamp?: unknown }>(safeFile, {
        onMalformed: 'skip',
      }).reverse()) {
        const timestamp = Date.parse(String(entry.timestamp || ''));
        if (Number.isFinite(timestamp)) {
          lastEntryMs = Math.max(lastEntryMs ?? 0, timestamp);
          break;
        }
      }
    }
    const ageMs = lastEntryMs === null ? null : Math.max(0, nowMs - lastEntryMs);
    return {
      fresh: ageMs !== null && ageMs <= AUDIT_LEDGER_FRESHNESS_MAX_AGE_MS,
      last_entry_ms: lastEntryMs,
      age_ms: ageMs,
      reason:
        lastEntryMs === null
          ? 'missing'
          : ageMs! <= AUDIT_LEDGER_FRESHNESS_MAX_AGE_MS
            ? 'fresh'
            : 'stale',
    };
  } catch (error) {
    return {
      fresh: false,
      last_entry_ms: null,
      age_ms: null,
      reason: `audit freshness check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Pure freshness predicate for the janitor last-run marker
 * (`active/shared/runtime/state/janitor-last-run.json`). A missing marker
 * (null) is stale by definition — "never ran" must not look healthy.
 */
export function isJanitorMarkerFresh(lastRunMs: number | null, nowMs = Date.now()): boolean {
  return lastRunMs !== null && nowMs - lastRunMs <= JANITOR_FRESHNESS_MAX_AGE_MS;
}

// ---------------------------------------------------------------------------
// LC-01a: scheduler liveness (L10). The chronos daemon is the only scheduler;
// when it dies, 25 declared schedules silently stop firing and nothing else
// in the system notices (checkScheduleHealth only runs from
// recordPipelineResult, i.e. only when a schedule actually fires). The
// baseline check is the one thing that reliably runs at session start, so
// scheduler liveness degrades it to needs_attention — never fatal.
// ---------------------------------------------------------------------------

export const CHRONOS_DAEMON_ID = 'chronos-daemon';
// The daemon ticks every 60s; 10 minutes is deliberately generous (10x tick)
// so a slow tick or a single missed write never flaps the baseline.
export const SCHEDULER_HEARTBEAT_MAX_AGE_MS = 10 * 60 * 1000;
export const SCHEDULES_FIRING_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SchedulerHealthCheck {
  ok: boolean;
  reason: string | null;
}

export interface SchedulerHealthReport {
  enabled_schedule_count: number;
  scheduler_alive: SchedulerHealthCheck;
  schedules_firing: SchedulerHealthCheck & {
    due_in_window: number;
    last_run_in_window: number;
  };
  healthy: boolean;
}

export function schedulerHealthEvaluationFailure(reason: string): SchedulerHealthReport {
  const detail = `scheduler health evaluation failed: ${reason}`;
  return {
    enabled_schedule_count: 0,
    scheduler_alive: { ok: false, reason: detail },
    schedules_firing: {
      ok: false,
      reason: detail,
      due_in_window: 0,
      last_run_in_window: 0,
    },
    healthy: false,
  };
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user — still alive.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Pure: would this cron expression have matched at least one minute within
 * the trailing window ending at `now`? Minute-resolution scan (a 24h window
 * is 1440 matchesCron calls — negligible for a health check).
 */
export function cronFiredWithinWindow(
  cron: string,
  timezone: string | undefined,
  now: Date,
  windowMs: number,
  matcher: (cron: string, date: Date, timezone?: string) => boolean = matchesCron
): boolean {
  const cursor = new Date(now.getTime());
  cursor.setSeconds(0, 0);
  const floorMs = now.getTime() - windowMs;
  while (cursor.getTime() >= floorMs) {
    if (matcher(cron, cursor, timezone)) return true;
    cursor.setMinutes(cursor.getMinutes() - 1);
  }
  return false;
}

/**
 * Pure evaluation of the two L10 checks. Semantics:
 * - A fresh environment with zero enabled schedules is HEALTHY regardless of
 *   daemon state (nothing was promised, nothing is broken).
 * - With >=1 enabled schedule, `scheduler_alive` requires a fresh heartbeat
 *   whose pid is actually alive.
 * - `schedules_firing` requires, when at least one enabled schedule was due
 *   within the trailing 24h window, that at least one lastRun landed in that
 *   window.
 */
export function evaluateSchedulerHealth(input: {
  schedules: ScheduledPipeline[];
  heartbeat: DaemonHeartbeatStatus;
  pidAlive?: (pid: number) => boolean;
  now: Date;
  windowMs?: number;
  cronFired?: (cron: string, timezone: string | undefined, now: Date, windowMs: number) => boolean;
}): SchedulerHealthReport {
  const windowMs = input.windowMs ?? SCHEDULES_FIRING_WINDOW_MS;
  const pidAlive = input.pidAlive ?? isPidAlive;
  const cronFired = input.cronFired ?? cronFiredWithinWindow;
  const enabled = input.schedules.filter((schedule) => schedule.enabled);

  if (enabled.length === 0) {
    const reason = 'no enabled schedules registered';
    return {
      enabled_schedule_count: 0,
      scheduler_alive: { ok: true, reason },
      schedules_firing: {
        ok: true,
        reason,
        due_in_window: 0,
        last_run_in_window: 0,
      },
      healthy: true,
    };
  }

  let schedulerAlive: SchedulerHealthCheck = { ok: true, reason: null };
  const heartbeat = input.heartbeat;
  if (heartbeat.status !== 'healthy') {
    schedulerAlive = {
      ok: false,
      reason: `heartbeat ${heartbeat.status}${heartbeat.reason ? `: ${heartbeat.reason}` : ''}`,
    };
  } else if (!heartbeat.heartbeat || !pidAlive(heartbeat.heartbeat.pid)) {
    schedulerAlive = {
      ok: false,
      reason: `heartbeat pid ${heartbeat.heartbeat?.pid ?? 'unknown'} is not alive`,
    };
  } else if (heartbeat.heartbeat.status === 'error') {
    // A fresh heartbeat whose own status is `error` is the daemon reporting a
    // failed tick / fatal crash — fresh is not alive.
    schedulerAlive = {
      ok: false,
      reason: `heartbeat reports status error${
        typeof heartbeat.heartbeat.details?.last_tick_error === 'string'
          ? `: ${heartbeat.heartbeat.details.last_tick_error}`
          : ''
      }`,
    };
  }

  const dueInWindow = enabled.filter((schedule) => {
    if (schedule.trigger.type === 'cron') {
      return schedule.trigger.cron
        ? cronFired(schedule.trigger.cron, schedule.trigger.timezone, input.now, windowMs)
        : false;
    }
    if (schedule.trigger.type === 'interval') {
      const intervalMs = Number(schedule.trigger.intervalMs || 0);
      return intervalMs > 0 && intervalMs <= windowMs;
    }
    return false;
  }).length;
  const lastRunInWindow = enabled.filter((schedule) => {
    if (!schedule.lastRun) return false;
    const lastRunMs = Date.parse(schedule.lastRun);
    return Number.isFinite(lastRunMs) && input.now.getTime() - lastRunMs <= windowMs;
  }).length;
  const schedulesFiring =
    dueInWindow === 0 || lastRunInWindow > 0
      ? { ok: true, reason: null }
      : {
          ok: false,
          reason: `${dueInWindow} enabled schedule(s) were due within the last 24h but none recorded a lastRun in that window`,
        };

  return {
    enabled_schedule_count: enabled.length,
    scheduler_alive: schedulerAlive,
    schedules_firing: {
      ...schedulesFiring,
      due_in_window: dueInWindow,
      last_run_in_window: lastRunInWindow,
    },
    healthy: schedulerAlive.ok && schedulesFiring.ok,
  };
}

// ---------------------------------------------------------------------------
// Resident ops (ops-health.ts). Scheduler findings (per-schedule overdue /
// failing, crash loop, tick failing, empty registry) fail L10; everything else
// (backup + restore drill, janitor, installed units, trigger store) fails L12.
// Both degrade only to needs_attention — never needs_recovery.
// ---------------------------------------------------------------------------

/** Structural subset of PfcController's LayerObservation (kept local: TS2742). */
export interface OpsLayerObservation {
  passed: boolean;
  reason?: string;
  evidence?: string[];
}

export function splitOpsHealthFindings(findings: readonly OpsHealthFinding[]): {
  scheduler: OpsHealthFinding[];
  resident: OpsHealthFinding[];
} {
  return {
    scheduler: findings.filter(isSchedulerOpsFinding),
    resident: findings.filter((finding) => !isSchedulerOpsFinding(finding)),
  };
}

export function schedulerLayerObservation(
  health: SchedulerHealthReport,
  schedulerFindings: readonly OpsHealthFinding[]
): OpsLayerObservation {
  const reasons = [
    ...(health.scheduler_alive.ok ? [] : [`scheduler_alive: ${health.scheduler_alive.reason}`]),
    ...(health.schedules_firing.ok ? [] : [`schedules_firing: ${health.schedules_firing.reason}`]),
    ...(schedulerFindings.length > 0 ? [`${schedulerFindings.length} scheduler finding(s)`] : []),
  ];
  return {
    passed: health.healthy && schedulerFindings.length === 0,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
    ...(schedulerFindings.length > 0
      ? { evidence: schedulerFindings.map(formatOpsHealthFinding) }
      : {}),
  };
}

export function residentOpsLayerObservation(
  residentFindings: readonly OpsHealthFinding[]
): OpsLayerObservation {
  return residentFindings.length === 0
    ? { passed: true }
    : {
        passed: false,
        reason: `${residentFindings.length} resident ops finding(s): ${residentFindings
          .map((finding) => finding.id)
          .join(', ')}`,
        evidence: residentFindings.map(formatOpsHealthFinding),
      };
}

/**
 * LC-01b (pure): day-level dedup gate for scheduler ops alerts. The baseline
 * check runs hourly; without this gate a dead daemon would append 24 critical
 * alerts a day. Marker maps alert key -> last emitted UTC day (YYYY-MM-DD).
 */
export function shouldEmitDailyOpsAlert(
  marker: Record<string, string> | null,
  key: string,
  now: Date
): boolean {
  const today = now.toISOString().slice(0, 10);
  return marker?.[key] !== today;
}

let baselineConfigDegraded = false;

export type BaselineMaintenanceState = {
  submitted: boolean;
  pending: boolean;
  reason: string | null;
};

function loadConnectionReadinessConfig(): {
  requiredServices: Record<string, ReadinessRule>;
  tenantGuard: { requireZeroDrift: boolean };
  configDegraded: boolean;
} {
  const configPath = pathResolver.rootResolve(
    'knowledge/product/governance/service-connection-readiness.json'
  );
  if (!safeExistsSync(configPath)) {
    baselineConfigDegraded = false;
    return {
      requiredServices: {},
      tenantGuard: { requireZeroDrift: true },
      configDegraded: false,
    };
  }
  const config = loadServiceConnectionReadinessConfig();
  if (!config) {
    baselineConfigDegraded = true;
    logger.warn(
      `[baseline-check] service-connection-readiness config parse failed, falling back to defaults: ${configPath}`
    );
    return {
      requiredServices: {},
      tenantGuard: { requireZeroDrift: true },
      configDegraded: true,
    };
  }
  baselineConfigDegraded = false;
  return {
    requiredServices: config.required_services || {},
    tenantGuard: {
      requireZeroDrift: config.tenant_guard?.require_zero_drift !== false,
    },
    configDegraded: false,
  };
}

export function parseConnectionReadinessConfig(
  raw: string,
  configPath = 'service-connection-readiness.json'
): {
  requiredServices: Record<string, ReadinessRule>;
  tenantGuard: { requireZeroDrift: boolean };
  configDegraded: boolean;
} {
  try {
    const parsed = parseSafeJsonInput(raw, 'baseline configuration') as {
      required_services?: Record<string, ReadinessRule>;
      tenant_guard?: { require_zero_drift?: unknown };
    };
    baselineConfigDegraded = false;
    return {
      requiredServices:
        parsed?.required_services && typeof parsed.required_services === 'object'
          ? parsed.required_services
          : {},
      tenantGuard: {
        requireZeroDrift: parsed?.tenant_guard?.require_zero_drift !== false,
      },
      configDegraded: false,
    };
  } catch (_) {
    baselineConfigDegraded = true;
    logger.warn(
      `[baseline-check] service-connection-readiness config parse failed, falling back to defaults: ${configPath}`
    );
    return {
      requiredServices: {},
      tenantGuard: { requireZeroDrift: true },
      configDegraded: true,
    };
  }
}

function checkServiceConnectionReadiness(
  tenantDriftReport?: ReturnType<typeof scanTenantDrift>
): boolean {
  return withExecutionContext(
    'mission_controller',
    () => {
      const endpoints = loadServiceEndpointsCatalog();
      const services = endpoints?.services || {};

      const readinessConfig = loadConnectionReadinessConfig();
      if (readinessConfig.configDegraded) return false;
      const readinessRules = readinessConfig.requiredServices;
      if (Object.keys(readinessRules).length === 0) return false;

      for (const [serviceId, rule] of Object.entries(readinessRules)) {
        // Explicit opt-out (`required: false`) = intentionally unused, skip.
        if (rule?.required === false) continue;
        const service = services[serviceId];
        if (!service?.preset_path) return false;
        const presetPath = pathResolver.rootResolve(String(service.preset_path));
        if (!safeExistsSync(presetPath)) return false;

        const connection = secretGuard.loadConnectionDocument(serviceId);
        if (Object.keys(connection).length === 0) return false;

        const requiredAny = Array.isArray(rule?.required_keys_any) ? rule.required_keys_any : [];
        if (requiredAny.length > 0 && !hasRequiredServiceConnectionValue(connection, requiredAny)) {
          return false;
        }
      }

      if (readinessConfig.tenantGuard.requireZeroDrift) {
        const drift = tenantDriftReport ?? scanTenantDrift();
        if (drift.findings.length > 0) return false;
      }

      return true;
    },
    'ecosystem_architect'
  );
}

function getCachedTenantDrift() {
  const cached = loadBaselineCache<ReturnType<typeof scanTenantDrift>>('tenant-drift');
  if (cached) return cached;
  const value = scanTenantDrift();
  storeBaselineCache('tenant-drift', value, BASELINE_CACHE_TTL_MS);
  return { value, cached: false } satisfies BaselineCacheSnapshot<
    ReturnType<typeof scanTenantDrift>
  >;
}

function getCachedCoworkHealth() {
  const cached = loadBaselineCache<ReturnType<typeof runCoworkHealthCheck>>('cowork-health');
  if (cached) return cached;
  const value = runCoworkHealthCheck();
  storeBaselineCache('cowork-health', value, BASELINE_CACHE_TTL_MS);
  return { value, cached: false } satisfies BaselineCacheSnapshot<
    ReturnType<typeof runCoworkHealthCheck>
  >;
}

function readJanitorLastSubmissionMs(): number | null {
  return readJanitorLastSubmissionMarkerMs();
}

function markJanitorSubmission(): void {
  writeJanitorSubmissionMarker();
}

/**
 * Environment for the baseline-check-spawned storage janitor. The janitor is
 * system-cadence maintenance, not a person's work, so its traces are tagged
 * origin `scheduled` (WI-13) and never become work-inventory demand.
 */
export function janitorSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  setRegisteredEnv('KYBERION_RUN_ORIGIN', 'scheduled', env);
  // The maintenance child captures output and terminates on overflow.
  if (getRegisteredEnvText('LOG_LEVEL', { env }) === 'debug') {
    setRegisteredEnv('LOG_LEVEL', 'info', env);
  }
  return env;
}

export const JANITOR_MAINTENANCE_JOB_FLAG = '--janitor-maintenance-job';
export const JANITOR_MAINTENANCE_LOG_NAME = 'baseline-janitor-maintenance.log';
const JANITOR_MAINTENANCE_TIMEOUT_MS = 30 * 60 * 1000;

export function janitorMaintenancePipelineArgs(): string[] {
  return [
    'dist/scripts/run_pipeline.js',
    '--input',
    'pipelines/storage-janitor.json',
    '--context',
    JSON.stringify({ dry_run: false }),
  ];
}

/**
 * Job mode of the baseline-submitted janitor run (detached child). Runs the
 * storage-janitor pipeline, appends its output to
 * active/shared/logs/process/baseline-janitor-maintenance.log, and records
 * active/shared/runtime/state/janitor-last-failure.json when it exits non-zero
 * — the ops-health janitor finding cites that marker and log.
 */
export async function runJanitorMaintenanceJob(
  deps: {
    run?: typeof safeExecResultAsync;
    appendLog?: (filePath: string, content: string) => void;
    writeFailure?: typeof writeJanitorFailureMarker;
    now?: () => Date;
  } = {}
): Promise<{ status: number | null; logPath: string }> {
  const run = deps.run ?? safeExecResultAsync;
  const now = deps.now ?? (() => new Date());
  const logPath = pathResolver.sharedLogsProcess(JANITOR_MAINTENANCE_LOG_NAME);
  const appendLog =
    deps.appendLog ??
    ((filePath: string, content: string) => {
      safeMkdir(path.dirname(filePath), { recursive: true });
      safeAppendFileSync(filePath, content);
    });
  const startedAt = now().toISOString();
  let status: number | null = null;
  let error: string | undefined;
  let output = '';
  try {
    const result = await run(process.execPath, janitorMaintenancePipelineArgs(), {
      cwd: pathResolver.rootDir(),
      env: janitorSpawnEnv(),
      timeoutMs: JANITOR_MAINTENANCE_TIMEOUT_MS,
    });
    status = result.status;
    output = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.error) error = result.error.message;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const relativeLog = path.relative(pathResolver.rootDir(), logPath);
  try {
    appendLog(
      logPath,
      `--- ${startedAt} storage-janitor (baseline maintenance) exit=${status ?? 'none'}${error ? ` error=${error}` : ''}\n${output.slice(-64 * 1024)}\n`
    );
  } catch (err) {
    logger.warn(
      `[BASELINE] janitor maintenance log not written — ${err instanceof Error ? err.message : String(err)} | next: check write access to active/shared/logs/process | evidence: ${relativeLog}`
    );
  }
  if (status !== 0) {
    try {
      (deps.writeFailure ?? writeJanitorFailureMarker)({
        failed_at: now().toISOString(),
        exit_code: status,
        log_path: relativeLog,
        ...(error ? { error: error.slice(0, 2048) } : {}),
      });
    } catch (err) {
      logger.warn(
        `[BASELINE] janitor failure marker not written — ${err instanceof Error ? err.message : String(err)} | next: run \`pnpm pipeline --input pipelines/storage-janitor.json\` in the foreground | evidence: ${relativeLog}`
      );
    }
  }
  return { status, logPath };
}

export function maybeSubmitJanitorMaintenanceJob(): {
  submitted: boolean;
  pending: boolean;
  reason: string | null;
} {
  const lastCompletedMs = readJanitorLastRunMs();
  if (lastCompletedMs !== null && Date.now() - lastCompletedMs < JANITOR_MAINTENANCE_TTL_MS) {
    return { submitted: false, pending: false, reason: null };
  }

  const lastSubmittedMs = readJanitorLastSubmissionMs();
  if (lastSubmittedMs !== null && Date.now() - lastSubmittedMs < JANITOR_MAINTENANCE_TTL_MS) {
    return {
      submitted: false,
      pending: true,
      reason: 'storage janitor job is already pending',
    };
  }

  // Real run (not dry_run): the janitor only writes its completion marker on a
  // real run, so a dry-run submission can never satisfy readJanitorLastRunMs()
  // and would leave the baseline stuck at needs_attention for every TTL window.
  // The detached child is this script in job mode: it runs the pipeline, keeps
  // its output in a process log and records a failure marker on non-zero exit
  // (a bare detached run with stdio 'ignore' failed without a trace).
  const maintenance = spawnManagedProcess({
    resourceId: `baseline-check:storage-janitor:${Date.now().toString(36)}`,
    kind: 'service',
    ownerId: 'baseline-check',
    ownerType: 'baseline-check-maintenance',
    command: process.execPath,
    args: ['dist/scripts/run_baseline_check.js', JANITOR_MAINTENANCE_JOB_FLAG],
    spawnOptions: {
      cwd: pathResolver.rootDir(),
      env: janitorSpawnEnv(),
      detached: true,
      stdio: 'ignore',
    },
    shutdownPolicy: 'detached',
    metadata: {
      pipelineId: 'storage-janitor',
      dryRun: false,
      source: 'baseline-check',
    },
  });
  // Registration keeps this detached job observable, but its background
  // lifetime must not keep a completed baseline (or golden check) alive.
  maintenance.child.unref();

  markJanitorSubmission();
  return {
    submitted: true,
    pending: true,
    reason: 'storage janitor job submitted',
  };
}

export function baselineNextAction(
  status: ReturnType<typeof deriveBaselineStatus> | 'fatal_error',
  result: { deferred?: boolean; circuitBroken?: boolean }
) {
  if (status === 'fatal_error') return 'request_operator';
  if (result.deferred) return 'wait';
  switch (status) {
    case 'all_clear':
      return 'proceed';
    case 'needs_recovery':
      return result.circuitBroken ? 'request_operator' : 'recover';
    case 'needs_onboarding':
      return 'onboard';
    case 'needs_attention':
      return 'inspect_attention';
  }
}

export function baselineOperatorStep(
  action: ReturnType<typeof baselineNextAction>,
  failedLayer?: string | null,
  schedulerFindings: readonly OpsHealthFinding[] = []
): string {
  switch (action) {
    case 'proceed':
      return 'Run pnpm kyberion setup report --persona first-time-user for the next onboarding step.';
    case 'onboard':
      return 'Run pnpm kyberion onboarding --json to get the reviewed identity input instructions.';
    case 'wait':
      return 'Wait for the current operation to finish, then rerun Baseline.';
    case 'request_operator':
      return 'Ask the operator to inspect the detailed Baseline report before retrying.';
    case 'recover':
      if (failedLayer === 'L1') return 'Run pnpm install, then rerun Baseline.';
      if (failedLayer === 'L2') return 'Run pnpm build, then rerun Baseline.';
      return 'Inspect the failed layer and follow the recovery runbook before retrying.';
    case 'inspect_attention':
      if (failedLayer === 'L10') {
        const shown = schedulerFindings.slice(0, 5);
        const remaining = schedulerFindings.length - shown.length;
        return [
          'Inspect schedule status with pnpm kyberion schedule list and daemon health with pnpm kyberion scheduler status.',
          ...shown.map((finding) => `- ${formatOpsHealthFinding(finding)}`),
          ...(remaining ? [`+${remaining} more scheduler finding(s) in the detailed report.`] : []),
          'Review each pipeline before rerunning a scheduled job.',
        ].join('\n');
      }
      return 'Inspect the detailed Baseline report for the failed layer and its remediation.';
  }
}

export function deriveBaselineStatus(
  result: { success: boolean; failedLayer?: string | null; deferred?: boolean },
  janitorMaintenance: BaselineMaintenanceState,
  reasoningDegraded = false
): 'all_clear' | 'needs_onboarding' | 'needs_recovery' | 'needs_attention' {
  if (!result.success) {
    if (result.deferred) return 'needs_attention';
    // L10 scheduler / L12 resident ops are operational findings for a human:
    // they never trigger automated recovery, even with a broken circuit.
    if (result.failedLayer === 'L10' || result.failedLayer === 'L12') return 'needs_attention';
    if (result.failedLayer === 'L3') return 'needs_onboarding';
    if (['L0', 'L1', 'L2'].includes(result.failedLayer || '')) return 'needs_recovery';
    return 'needs_attention';
  }
  if (janitorMaintenance.pending) return 'needs_attention';
  // LC-08: a healthy report while the reasoning chain silently degraded to
  // stub would invite real work on a fabricated brain — surface it.
  if (reasoningDegraded) return 'needs_attention';
  return 'all_clear';
}

// XP-05: failover chain switches (an earlier reasoning candidate failed, a
// later one served the call) are healthy behavior, not a degradation — so,
// unlike reasoning_degraded above, this never changes `status`. It is
// surfaced as a plain warning string so an operator sees "provider failover
// active" at session start instead of only discovering it via logs.
export function reasoningFailoverWarning(marker: ReasoningFailoverMarker | null): string | null {
  if (!marker) return null;
  return (
    `provider failover active: ${marker.from_mode} -> ${marker.to_mode}` +
    (marker.method ? ` (${marker.method})` : '') +
    `; last switch at ${marker.at}`
  );
}

// XP-01: the provider-capability-registry population job. Session start is
// the only place in the repo that reliably runs on a schedule (pipelines/
// baseline-check.json's hourly cron — see the cron-decision note near
// pipelines/baseline-check.json in docs), so baseline-check both consumes
// and refreshes the registry: `loadProviderCapabilityRegistry` returns the
// cached snapshot when it is fresh and probes-then-persists when it is
// stale/absent — mirroring `getCachedTenantDrift`/`getCachedCoworkHealth`
// above, except the TTL cache lives in the registry module itself rather
// than under `runtime/baseline-check-cache/`.
export const PROVIDER_CAPABILITY_PROBE_ENV = 'KYBERION_PROVIDER_CAPABILITY_PROBE';

export interface ProviderCapabilitiesSummary {
  probed_at: string | null;
  available: string[];
  excluded: { provider: string; reason: string }[];
}

/**
 * Pure projection from the full probe result to the compact shape surfaced
 * in the baseline report. A provider counts as "available" when its binary
 * was found and it is not known to be unauthenticated (`authenticated:
 * 'unknown'` — no cheap auth probe exists — still counts as available,
 * matching `filterChainByProviderCapability`'s routing semantics in
 * reasoning-bootstrap.ts). Everything else is excluded with a reason.
 */
export function summarizeProviderCapabilities(
  capabilities: ProviderCapability[]
): ProviderCapabilitiesSummary {
  if (capabilities.length === 0) {
    return { probed_at: null, available: [], excluded: [] };
  }
  const available: string[] = [];
  const excluded: { provider: string; reason: string }[] = [];
  for (const cap of capabilities) {
    if (cap.binary_found && cap.authenticated !== false) {
      available.push(cap.provider_id);
    } else {
      excluded.push({
        provider: cap.provider_id,
        reason: cap.probe_error || (!cap.binary_found ? 'binary not found' : 'not authenticated'),
      });
    }
  }
  return { probed_at: capabilities[0]!.probed_at, available, excluded };
}

export interface ProviderCapabilitiesSnapshot {
  summary: ProviderCapabilitiesSummary;
  cached: boolean;
  age_ms: number | null;
  probing_enabled: boolean;
}

const EMPTY_PROVIDER_CAPABILITIES_SUMMARY: ProviderCapabilitiesSummary = {
  probed_at: null,
  available: [],
  excluded: [],
};

/**
 * Dependency-injected core of the population job, kept separate from the
 * module-level `peekProviderCapabilityRegistry`/`loadProviderCapabilityRegistry`
 * imports so tests can exercise every branch (stale/absent/fresh/failing/
 * disabled) without ever reaching the real exec seam. Never throws — a
 * failure while reading or refreshing the registry degrades to an empty
 * summary rather than affecting `deriveBaselineStatus`, which does not
 * receive this value at all.
 */
export function resolveProviderCapabilitiesSnapshot(deps: {
  probingEnabled: boolean;
  peek: () => ProviderCapability[] | null;
  load: () => ProviderCapability[];
  now?: () => number;
}): ProviderCapabilitiesSnapshot {
  if (!deps.probingEnabled) {
    return {
      summary: EMPTY_PROVIDER_CAPABILITIES_SUMMARY,
      cached: false,
      age_ms: null,
      probing_enabled: false,
    };
  }

  try {
    const wasCached = deps.peek() !== null;
    const summary = summarizeProviderCapabilities(deps.load());
    const now = deps.now ?? (() => Date.now());
    const age_ms =
      summary.probed_at !== null ? now() - new Date(summary.probed_at).getTime() : null;
    return { summary, cached: wasCached, age_ms, probing_enabled: true };
  } catch (err) {
    logger.warn(
      `[baseline-check] provider capability probe failed (non-fatal, fail-open): ${err instanceof Error ? err.message : String(err)}`
    );
    return {
      summary: EMPTY_PROVIDER_CAPABILITIES_SUMMARY,
      cached: false,
      age_ms: null,
      probing_enabled: true,
    };
  }
}

async function getProviderCapabilitiesSnapshot(): Promise<ProviderCapabilitiesSnapshot> {
  const probingEnabled = getRegisteredEnvText(PROVIDER_CAPABILITY_PROBE_ENV) !== '0';
  // Probe concurrently up front on a cache miss; the shared resolver then
  // summarizes that one result. `cached` still reports the pre-probe state.
  const cached = probingEnabled ? peekProviderCapabilityRegistry() : null;
  const loaded =
    probingEnabled && cached === null
      ? await loadProviderCapabilityRegistryAsync({ maxAgeMs: DEFAULT_PROVIDER_CAPABILITY_TTL_MS })
      : cached;
  return resolveProviderCapabilitiesSnapshot({
    probingEnabled,
    peek: () => cached,
    load: () => loaded ?? [],
  });
}

export async function runBaselineCheck() {
  killSwitch.startMonitor();

  // KM-01 fallback: without a resident chronos daemon the scheduled janitor
  // never fires, so session start submits a detached maintenance job
  // when the last completed run is stale. Failure-tolerant — maintenance must
  // never block the baseline check.
  let janitorMaintenance = {
    submitted: false,
    pending: false,
    reason: null as string | null,
  };
  try {
    janitorMaintenance = maybeSubmitJanitorMaintenanceJob();
    if (janitorMaintenance.submitted) {
      logger.debug(
        `[BASELINE] storage janitor maintenance job submitted${janitorMaintenance.reason ? `: ${janitorMaintenance.reason}` : ''}`
      );
    } else if (janitorMaintenance.pending) {
      logger.debug(
        `[BASELINE] storage janitor maintenance pending${janitorMaintenance.reason ? `: ${janitorMaintenance.reason}` : ''}`
      );
    }
  } catch (err: any) {
    logger.warn(`[BASELINE] storage janitor fallback failed: ${err?.message ?? String(err)}`);
  }
  const statePath = pathResolver.rootResolve('active/shared/runtime/state/pfc-state.json');
  const sentinel = new SovereignSentinel(statePath);
  const tenantDriftSnapshot = getCachedTenantDrift();
  const coworkHealthSnapshot = getCachedCoworkHealth();

  // XP-01 population job: failure-tolerant, like the janitor fallback above
  // — a broken probe must never block or influence the baseline status.
  let providerCapabilities: ProviderCapabilitiesSnapshot = {
    summary: EMPTY_PROVIDER_CAPABILITIES_SUMMARY,
    cached: false,
    age_ms: null,
    probing_enabled: getRegisteredEnvText(PROVIDER_CAPABILITY_PROBE_ENV) !== '0',
  };
  try {
    providerCapabilities = await getProviderCapabilitiesSnapshot();
  } catch (err: any) {
    logger.warn(
      `[BASELINE] provider capability probe failed (non-fatal): ${err?.message ?? String(err)}`
    );
  }

  // LC-01a: scheduler liveness snapshot (feeds L10 below). Evaluation failure
  // fails open with a warning — the read helpers themselves never throw, so
  // this catch is belt-and-braces only, but it must fail closed: a scheduler
  // state that cannot be evaluated is not evidence that the scheduler is
  // healthy.
  const schedulerNow = new Date();
  let schedulerHeartbeat: DaemonHeartbeatStatus = {
    daemon_id: CHRONOS_DAEMON_ID,
    status: 'missing',
    reason: 'not evaluated',
  };
  let schedulerHealth: SchedulerHealthReport = {
    enabled_schedule_count: 0,
    scheduler_alive: { ok: true, reason: 'not evaluated' },
    schedules_firing: {
      ok: true,
      reason: 'not evaluated',
      due_in_window: 0,
      last_run_in_window: 0,
    },
    healthy: true,
  };
  let failedSchedules: FailedScheduleFinding[] = [];
  let registrySchedules: ScheduledPipeline[] | null = null;
  try {
    const scheduleRegistry = loadScheduleRegistry();
    registrySchedules = scheduleRegistry.schedules;
    schedulerHeartbeat = readDaemonHeartbeat(CHRONOS_DAEMON_ID, {
      staleAfterMs: SCHEDULER_HEARTBEAT_MAX_AGE_MS,
      now: schedulerNow,
    });
    schedulerHealth = evaluateSchedulerHealth({
      schedules: scheduleRegistry.schedules,
      heartbeat: schedulerHeartbeat,
      now: schedulerNow,
    });
    failedSchedules = collectFailedSchedules(scheduleRegistry);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    schedulerHeartbeat = {
      daemon_id: CHRONOS_DAEMON_ID,
      status: 'malformed',
      reason: `scheduler health evaluation failed: ${reason}`,
    };
    schedulerHealth = schedulerHealthEvaluationFailure(reason);
    logger.warn(`[BASELINE] scheduler health evaluation failed (non-fatal): ${reason}`);
  }
  // Resident ops verdicts (ops-health.ts): per-schedule overdue/failing, crash
  // loop, backup + restore drill, janitor, installed units, trigger store.
  // Evaluation failure surfaces as a finding (fail closed to needs_attention).
  let opsHealth: OpsHealthReport = { findings: [] };
  let opsHealthError: string | null = null;
  try {
    const opsInput = await collectOpsHealthInput({
      now: schedulerNow,
      schedules: registrySchedules,
      heartbeat: schedulerHeartbeat,
      inspectUnits: !isVitestProcess(),
    });
    opsHealth = evaluateOpsHealth(opsInput, schedulerNow);
  } catch (err: unknown) {
    opsHealthError = err instanceof Error ? err.message : String(err);
    opsHealth = {
      findings: [
        {
          id: 'ops-health-unevaluated',
          severity: 'warn',
          reason: `resident ops health could not be evaluated: ${opsHealthError}`,
          next: 'pnpm kyberion doctor',
        },
      ],
    };
    logger.warn(
      formatDiagnostic({
        component: 'baseline',
        what: 'ops health evaluation failed (non-fatal)',
        why: opsHealthError,
        next: 'run `pnpm kyberion doctor` to see which source fails',
      })
    );
  }
  const opsHealthSplit = splitOpsHealthFindings(opsHealth.findings);
  const auditLedger = readAuditLedgerFreshness(
    pathResolver.sharedLogsAudit(),
    schedulerNow.getTime()
  );
  // DR-04: observation permissions/costs are surfaced at session start. This
  // is observational and intentionally does not change baseline health: a
  // non-macOS host can still use the permission-free clipboard source while
  // reporting the unavailable accessibility/frame sources explicitly.
  const desktopObservationReadiness = await probeDesktopObservationReadiness();
  let desktopObservationProbe: Omit<ReturnType<typeof macosAutomationBridge.probe>, 'bridge_id'> & {
    bridge_id: string;
  } = macosAutomationBridge.probe();
  let desktopObservationAvailability:
    | Partial<Record<'active_window' | 'browser_tabs' | 'focused_input' | 'screen_frame', boolean>>
    | undefined = desktopObservationProbe.sourceAvailability;
  if (process.platform === 'win32') {
    // Windows has native UI Automation, Chrome UIA tab enumeration, and a
    // platform screen-capture seam. Probe each source separately so an empty
    // current focused control or missing capture backend is not confused with
    // adapter availability. These readiness values describe source access,
    // not whether each source currently has data to return.
    const screen = await createScreenCaptureBridge().probe();
    const applications = listKnownAppCapabilities();
    const uiAutomationAvailable = isUIAutomationAvailable();
    const chromeTabAdapterAvailable = applications.some(
      (application) =>
        application.application === 'Google Chrome' &&
        application.capabilities.includes('list_tabs')
    );
    desktopObservationProbe = {
      bridge_id: 'windows-os-automation-bridge',
      platform: 'win32',
      available: uiAutomationAvailable,
      permissions: {
        automation: uiAutomationAvailable ? 'granted' : 'denied',
        accessibility: uiAutomationAvailable ? 'granted' : 'denied',
        screen_recording: screen.available && screen.backend !== 'stub' ? 'granted' : 'denied',
      },
      known_applications: applications,
      ...(uiAutomationAvailable ? {} : { reason: 'windows_ui_automation_unavailable' }),
    };
    desktopObservationAvailability = {
      active_window: uiAutomationAvailable,
      browser_tabs: uiAutomationAvailable && chromeTabAdapterAvailable,
      // UIA access is available when the desktop tree is queryable; whether
      // a particular control currently has focus is a separate runtime state.
      focused_input: uiAutomationAvailable,
      screen_frame: screen.available && screen.backend !== 'stub',
    };
  }
  const desktopObservation = buildDesktopObservationReport(
    {
      ...desktopObservationProbe,
      ...(desktopObservationAvailability
        ? { sourceAvailability: desktopObservationAvailability }
        : {}),
    },
    Object.fromEntries(
      desktopObservationReadiness.map(({ source_id, available, reason }) => [
        source_id,
        { available, reason },
      ])
    )
  );

  // LC-01b/LC-01c: escalate via ops alerts with day-level dedup (the baseline
  // runs hourly; one alert per class per UTC day). Hard-gated under vitest so
  // test imports of this module never touch the real observability log.
  const schedulerAlerts: {
    scheduler_alive: OpsAlertReceipt | null;
    failed_schedules: OpsAlertReceipt | null;
  } = { scheduler_alive: null, failed_schedules: null };
  if (!isVitestProcess()) {
    try {
      const marker = readSchedulerOpsAlertDays();
      // Sleep awareness: page only when the watchdog's own recent run also saw
      // chronos unhealthy (or no watchdog state exists at all). Right after the
      // host wakes the heartbeat is stale for one tick; the watchdog — which
      // watches chronos as a required daemon — pages if it persists, and the
      // day marker stays unspent for a real outage.
      if (
        !schedulerHealth.scheduler_alive.ok &&
        watchdogConfirmsOutage('chronos-daemon', readDaemonWatchdogRunState(), schedulerNow) &&
        shouldEmitDailyOpsAlert(marker, 'scheduler_alive', schedulerNow)
      ) {
        schedulerAlerts.scheduler_alive = sendOpsAlert({
          severity: 'critical',
          category: 'scheduler',
          title: 'chronos scheduler daemon is not running — no schedules are firing',
          context: {
            reason: schedulerHealth.scheduler_alive.reason,
            heartbeat: schedulerHeartbeat,
            enabled_schedule_count: schedulerHealth.enabled_schedule_count,
          },
          recommendation:
            'Restart the scheduler (`pnpm scheduler`) or install the LaunchAgent so it survives reboots (`pnpm kyberion scheduler install`, then apply the printed launchctl steps).',
          options: [
            'pnpm scheduler  # foreground restart',
            'pnpm kyberion scheduler install  # print LaunchAgent install steps',
            'pnpm daemon:watchdog -- --json  # confirm recovery',
          ],
          dedupe_key: 'scheduler:chronos-daemon-dead',
        });
        enqueueOperationalLearningSignal({
          signalId: 'scheduler-daemon-dead',
          sourceType: 'routine_exception',
          sourceRef: `baseline:scheduler:${schedulerNow.toISOString().slice(0, 10)}`,
          title: 'Chronos scheduler availability requires operational review',
          summary:
            'Baseline detected a stale or malformed Chronos heartbeat. Review the LaunchAgent/runtime path and confirm schedules resume before promoting a permanent runbook change.',
          evidenceRefs: ['baseline-check:scheduler_alive'],
          metadata: { heartbeat: schedulerHeartbeat },
        });
        writeSchedulerOpsAlertDay('scheduler_alive', schedulerNow);
      }
      if (
        failedSchedules.length > 0 &&
        shouldEmitDailyOpsAlert(marker, 'failed_schedules', schedulerNow)
      ) {
        schedulerAlerts.failed_schedules = sweepFailedSchedules().alert;
        enqueueOperationalLearningSignal({
          signalId: 'scheduler-failed-schedules',
          sourceType: 'routine_exception',
          sourceRef: `baseline:failed-schedules:${schedulerNow.toISOString().slice(0, 10)}`,
          title: 'Scheduled pipelines require failure review',
          summary:
            'Baseline found scheduled pipelines with failed or accumulating failure state. Inspect root causes and decide whether a governed runbook or schedule policy change is needed.',
          evidenceRefs: failedSchedules.map((schedule) => `schedule:${schedule.id}`),
          metadata: { failed_schedules: failedSchedules },
        });
        writeSchedulerOpsAlertDay('failed_schedules', schedulerNow);
      }
    } catch (err: any) {
      logger.warn(
        `[BASELINE] scheduler ops-alert escalation failed (non-fatal): ${err?.message ?? String(err)}`
      );
    }
  }

  // LS-04: propose recurring failures from every runtime log the improvement
  // loop used to miss (conversation, approvals, audit, traces, ...). Never
  // blocks the baseline; the cursor makes repeated runs cheap and idempotent.
  if (!isVitestProcess()) {
    try {
      // Loaded lazily: the sources pull in many stores the rest of baseline never needs.
      const { harvestLearningSignals } =
        await import('@agent/core/knowledge/learning-signal-adapter');
      const { builtinLearningSignalSources } =
        await import('@agent/core/knowledge/learning-signal-sources');
      const harvest = harvestLearningSignals({
        sources: builtinLearningSignalSources(),
      });
      const failed = harvest.sources
        .filter((source) => source.error)
        .map((source) => source.source);
      logger.debug(
        `[BASELINE] learning-signal harvest: ${harvest.signals} signal(s), ${harvest.hints} hint(s)` +
          (failed.length > 0 ? `, unreadable: ${failed.join(', ')}` : '')
      );
    } catch (err: any) {
      logger.warn(
        formatDiagnostic({
          component: 'baseline',
          what: 'learning-signal harvest failed (non-fatal)',
          why: err?.message ?? String(err),
          next: 'run `pnpm kyberion learning harvest --dry-run` to see which source fails',
        })
      );
    }
  }

  // LC-01a (iii): warn-level (never blocks): is any ops-alert delivery
  // channel configured? Without one, alerts land in the JSONL and nobody sees
  // them (553 undelivered records taught us this).
  const notificationPrefs = loadNotificationPreferences();
  const opsAlertRoute = resolveOperatorNotificationRoute('ops_alert', notificationPrefs);
  const opsAlertChannel = resolveOpsAlertChannelStatus({
    operatorRouteConfigured: Boolean(opsAlertRoute && opsAlertRoute !== 'mute'),
  });

  // L0: Physical Layer (CLI Tools)
  sentinel.registerLayer('L0', async () => {
    const res = await validateService({
      serviceName: 'Core Physical',
      cliBins: ['node', 'git', 'pnpm'],
    });
    return res.valid;
  });

  // L1: Neural Layer (SDK & Core Deps)
  sentinel.registerLayer('L1', async () => {
    const res = await validateService({
      serviceName: 'Core Neural',
      sdkModules: ['@agent/core'],
    });
    return res.valid;
  });

  // L2: Skeletal Layer (Directories & Build) — also fails when dist artifacts
  // import workspace subpaths the current manifests don't export (a stale dist
  // from a different branch). That used to surface as a fatal_error inside a
  // pipeline step, far from the actual cause; here it lands in needs_recovery
  // with `pnpm run build` as the fix.
  let distImportViolations: string[] = [];
  let staleDistTargets: string[] = [];
  let buildReadiness: BuildReadiness | null = null;
  sentinel.registerLayer(
    'L2',
    async () => {
      buildReadiness = await inspectBaselineBuildReadiness();
      distImportViolations = buildReadiness.import_violations;
      staleDistTargets = buildReadiness.stale_targets.map(
        (entry) => `${entry.target}: ${entry.reason}`
      );
      const { passed, deferred, reason, fingerprint, evidence } = buildReadiness;
      return { passed, ...(deferred ? { deferred } : {}), reason, fingerprint, evidence };
    },
    { countFailure: false }
  );

  // Same-repository worktrees share installed identity; never copy personal state.
  let identityReadiness: ReturnType<typeof inspectInstalledIdentity> | null = null;
  // L3: Identity Layer (Soul)
  sentinel.registerLayer('L3', async () => {
    identityReadiness = inspectInstalledIdentity();
    return identityReadiness.ready;
  });

  // L4: Surface Layer (Background Daemons)
  sentinel.registerLayer('L4', async () => {
    const surfacesDir = pathResolver.rootResolve('knowledge/product/governance/surfaces');
    const surfacesSnapshot = pathResolver.rootResolve(
      'knowledge/product/governance/active-surfaces.json'
    );
    return safeExistsSync(surfacesDir) && safeExistsSync(surfacesSnapshot);
  });

  // L5: Trust/API Layer (Vault/Credentials)
  sentinel.registerLayer('L5', async () => {
    return checkServiceConnectionReadiness(tenantDriftSnapshot.value);
  });

  // L6: Cowork Integration Layer
  sentinel.registerLayer('L6', async () => {
    const coworkHealth = coworkHealthSnapshot.value;
    if (coworkHealth.warnings.length > 0) {
      coworkHealth.warnings.forEach((w) => process.stderr.write(`[COWORK WARN] ${w}\n`));
    }
    return coworkHealth.healthy;
  });

  // L7: Configuration Layer (OP-05) — warn-only for unknown/malformed
  // KYBERION_* vars (surfaced via envReport below, never blocking); only a
  // missing `required: true` registry entry fails this layer.
  const envReport = validateEnv();
  sentinel.registerLayer('L7', async () => envReport.errors.length === 0);

  // L8: Storage Hygiene Layer (AL-01) — janitor last-run freshness. Fails
  // (→ needs_attention via deriveBaselineStatus) when the janitor completion
  // marker is missing or older than 48h, i.e. TTL GC is not actually running.
  const janitorLastRunMs = readJanitorLastRunMs();
  sentinel.registerLayer('L8', async () => isJanitorMarkerFresh(janitorLastRunMs));

  // L9: NHI Lifecycle Layer (NI-05) — orphan identities. A non-retired agent
  // identity whose affiliation scope no longer exists is a missed offboarding
  // (OWASP NHI #1); it must degrade the baseline to needs_attention rather
  // than stay silently permanent. Read-only, never blocking L0-L2 recovery.
  const nhiOrphans = listOrphanNhiIdentities();
  sentinel.registerLayer('L9', async () => nhiOrphans.length === 0);

  // L10: Scheduler Layer (LC-01a) — chronos daemon liveness + schedules
  // actually firing. Fails (→ needs_attention via deriveBaselineStatus) when
  // enabled schedules exist but the daemon heartbeat is dead/stale/error or
  // due schedules recorded no lastRun in 24h, and — per schedule — when any
  // schedule is overdue or failing, chronos is crash-looping, or pipelines
  // declare schedules the registry never synced.
  sentinel.registerLayer('L10', async () =>
    schedulerLayerObservation(schedulerHealth, opsHealthSplit.scheduler)
  );

  // EG-03: audit continuity is a first-class health layer.
  sentinel.registerLayer('L11', async () => auditLedger.fresh);

  // L12: Resident ops — backup + restore drill, janitor, installed OS units,
  // trigger delivery store. Findings degrade to needs_attention only.
  sentinel.registerLayer('L12', async () => residentOpsLayerObservation(opsHealthSplit.resident));

  const result = await sentinel.run();
  const state = sentinel.getState();

  // LC-08: bootstrap writes this marker when a non-stub mode kept stubs.
  const reasoningDegraded = readReasoningDegraded();
  // XP-05: the failover layer writes this marker when a later reasoning
  // candidate served a call the primary failed. Non-blocking — read-only,
  // never fed into deriveBaselineStatus.
  const reasoningFailover = readReasoningFailover();

  // Determine High-Level Status
  const status =
    result.failedLayer === 'L3' &&
    (identityReadiness as ReturnType<typeof inspectInstalledIdentity> | null)?.source ===
      'unavailable'
      ? 'needs_attention'
      : deriveBaselineStatus(result, janitorMaintenance, reasoningDegraded !== null);

  // Format Output
  const nextAction = baselineNextAction(status, result);
  const report = {
    status,
    next_action: nextAction,
    next_step: baselineOperatorStep(nextAction, result.failedLayer, opsHealthSplit.scheduler),
    circuit_broken: result.circuitBroken,
    failed_layer: result.failedLayer || null,
    details: state.layers,
    build_readiness: buildReadiness,
    identity_readiness: identityReadiness,
    config_degraded: baselineConfigDegraded,
    reasoning_degraded: reasoningDegraded,
    warnings: {
      reasoning_failover: reasoningFailoverWarning(reasoningFailover),
      // LC-01a (iii): warn-only, never a status input.
      ops_alert_channel_configured: opsAlertChannel.configured
        ? null
        : `no ops-alert push channel configured — alerts are delivered to the local inbox (pnpm kyberion inbox) and recorded to active/shared/observability/ops-alerts.jsonl; for an external channel set ${opsAlertChannel.env_var}=<webhook url> or configure knowledge/personal/notification-preferences.json (then run \`pnpm ops:alerts -- --redeliver\`)`,
      dist_import_violations: distImportViolations.length
        ? `${distImportViolations.length} dist file(s) import workspace subpaths that don't resolve — run \`pnpm run build\` to rebuild; first: ${distImportViolations[0]}`
        : null,
      // Warn-only, never a status input: tmp job dirs holding unpromoted code
      // inside the janitor's code grace window (scratch-tool-promotion-playbook).
      scratch_promotion_candidates: scratchPromotionCandidatesWarning(),
      stale_dist_targets: staleDistTargets.length
        ? `${staleDistTargets.length} dist target(s) are stale vs their TypeScript sources — run \`pnpm run build\` to rebuild; first: ${staleDistTargets[0]}`
        : null,
    },
    // LC-01: scheduler liveness observation surface (L10).
    scheduler: {
      ...schedulerHealth,
      heartbeat: {
        status: schedulerHeartbeat.status,
        age_ms: schedulerHeartbeat.age_ms ?? null,
        pid: schedulerHeartbeat.heartbeat?.pid ?? null,
        max_age_ms: SCHEDULER_HEARTBEAT_MAX_AGE_MS,
        process_status: schedulerHeartbeat.heartbeat?.status ?? null,
        started_at: schedulerHeartbeat.heartbeat?.details?.started_at ?? null,
        restarts_1h: schedulerHeartbeat.heartbeat?.details?.restarts_1h ?? null,
        restarts_24h: schedulerHeartbeat.heartbeat?.details?.restarts_24h ?? null,
      },
      failed_schedules: failedSchedules,
      alerts: {
        scheduler_alive: schedulerAlerts.scheduler_alive?.id ?? null,
        failed_schedules: schedulerAlerts.failed_schedules?.id ?? null,
      },
    },
    audit_ledger: {
      ...auditLedger,
      freshness_max_age_ms: AUDIT_LEDGER_FRESHNESS_MAX_AGE_MS,
    },
    // L10/L12: resident ops verdicts — the same findings `pnpm kyberion doctor` prints.
    ops_health: {
      evaluated_at: schedulerNow.toISOString(),
      error: opsHealthError,
      healthy: opsHealth.findings.length === 0,
      scheduler_findings: opsHealthSplit.scheduler.map((finding) => finding.id),
      findings: opsHealth.findings,
    },
    desktop_observation: desktopObservation,
    // XP-01: population job output — never consulted by deriveBaselineStatus,
    // purely observational (acceptance criterion 3: probe results surfaced
    // on the baseline-check observation surface).
    provider_capabilities: providerCapabilities.summary,
    cache: {
      tenant_drift: {
        cached: tenantDriftSnapshot.cached,
        age_ms: tenantDriftSnapshot.age_ms ?? null,
      },
      cowork_health: {
        cached: coworkHealthSnapshot.cached,
        age_ms: coworkHealthSnapshot.age_ms ?? null,
      },
      provider_capabilities: {
        cached: providerCapabilities.cached,
        age_ms: providerCapabilities.age_ms,
        probing_enabled: providerCapabilities.probing_enabled,
      },
    },
    maintenance: {
      janitor: {
        required: janitorMaintenance.pending || janitorMaintenance.submitted,
        submitted: janitorMaintenance.submitted,
        pending: janitorMaintenance.pending,
        reason: janitorMaintenance.reason,
        // AL-01 (L8): observed completion freshness of the janitor itself.
        last_completed_at:
          janitorLastRunMs !== null ? new Date(janitorLastRunMs).toISOString() : null,
        fresh: isJanitorMarkerFresh(janitorLastRunMs),
        freshness_max_age_ms: JANITOR_FRESHNESS_MAX_AGE_MS,
      },
    },
    env: {
      checked: envReport.checked,
      errors: envReport.errors,
      warnings: envReport.warnings,
      unknown: envReport.unknown,
      undocumented: envReport.undocumented,
    },
    // NI-05 (L9): orphan NHIs — an identity outliving its scope needs a
    // human retirement decision, so it is named here, not just counted.
    nhi: {
      orphans: nhiOrphans,
      orphan_count: nhiOrphans.length,
    },
  };
  return report;
}

// Keep the CLI entrypoint thin so the same governed check can be called by a
// typed actuator operation without spawning a script from an ADF step.
export const runBaselineCheckCli = defineScript({
  name: 'baseline-check',
  flags: ['json'],
  async run(context) {
    if (context.argv.includes(JANITOR_MAINTENANCE_JOB_FLAG)) {
      const job = await runJanitorMaintenanceJob();
      if (job.status !== 0) throw new ScriptExitError(1, '', true, job);
      return job;
    }
    try {
      const report = await runBaselineCheck();
      context.print(report);
      if (report.status === 'needs_recovery' && report.circuit_broken) {
        throw new ScriptExitError(1, '', true, report);
      }
      return report;
    } catch (error) {
      // The needs_recovery ScriptExitError above is an intentional exit, not
      // a failure — rethrow it instead of swallowing it into fatal_error.
      if (error instanceof ScriptExitError) throw error;
      const fatalReport = {
        status: 'fatal_error' as const,
        next_action: baselineNextAction('fatal_error', {}),
        next_step: baselineOperatorStep('request_operator'),
        circuit_broken: true,
        failed_layer: null,
        details: {},
        error: error instanceof Error ? error.message : String(error),
      };
      context.print(fatalReport);
      throw new ScriptExitError(1, '', true, fatalReport);
    }
  },
});

if (
  isDirectScript(import.meta.url, 'run_baseline_check.ts') ||
  isDirectScript(import.meta.url, 'run_baseline_check.js')
)
  void runBaselineCheckCli();
