import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import { safeWriteFile, safeExistsSync, safeReadFile } from '../secure-io.js';
import { logger } from '../core.js';
import { pathResolver } from '../path-resolver.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { runtimeStatePath } from '../foundation/runtime-state-roots.js';
import { matchesCron, hasMissedCronOccurrence, sameZonedMinute } from './cron-utils.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ScheduledPipeline {
  id: string;
  name: string;
  pipelinePath: string; // path to pipeline ADF JSON
  actuator: string; // 'browser' | 'media' | 'system' | etc
  trigger: {
    type: 'cron' | 'interval';
    cron?: string; // 5-field cron expression
    intervalMs?: number;
    timezone?: string;
  };
  enabled: boolean;
  /** Owning synchronizer for declarative registry reconciliation. */
  managedBy?: string;
  /**
   * The schedule ships disabled (`schedule.enabled: false` in its pipeline)
   * and runs only on hosts whose KYBERION_CHRONOS_SCHEDULES names its id.
   * A schedule disabled any other way stays disabled regardless of the env.
   */
  optIn?: boolean;
  lastRun?: string;
  lastStatus?: 'succeeded' | 'failed' | 'suspended' | 'delivery_failed';
  lastRunId?: string;
  lastRunOwnerHash?: string;
  lastRunDeliveryHash?: string;
  lastRunRequiresDelivery?: boolean;
  consecutiveFailures?: number;
  /** First failure of the current failing streak; cleared on success. */
  failingSince?: string;
  /** Failure reason of the last failed run (failing step + error), bounded. */
  lastError?: string;
  disabledReason?: string;
  disabledAt?: string;
  context?: Record<string, any>; // additional context to inject
  deliver_to?: {
    surface: string;
    channel: string;
    thread_ts?: string;
    template?: string;
  };
  runLock?: ScheduledPipelineRunLock;
}

export interface ScheduledPipelineRunLock {
  token: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface PipelineScheduleRegistry {
  version: string;
  schedules: ScheduledPipeline[];
}

export interface PipelineSchedulerOptions {
  rootDir?: string;
  now?: Date;
  runLockTtlMs?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const REGISTRY_PATH = runtimeStatePath('pipeline.scheduleRegistry').physicalPath;
const REGISTRY_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/pipeline-schedule-registry.schema.json'
);
const DEFAULT_RUN_LOCK_TTL_MS = 15 * 60 * 1000;

function registryPath(options: PipelineSchedulerOptions = {}): string {
  return options.rootDir
    ? path.join(options.rootDir, REGISTRY_PATH)
    : pathResolver.rootResolve(REGISTRY_PATH);
}

const registryCatalogs = new Map<string, GovernedCatalog<PipelineScheduleRegistry>>();

function registryCatalog(
  options: PipelineSchedulerOptions = {}
): GovernedCatalog<PipelineScheduleRegistry> {
  const filePath = registryPath(options);
  const cached = registryCatalogs.get(filePath);
  if (cached) return cached;
  const catalog = defineCatalog<PipelineScheduleRegistry>({
    id: 'pipeline-schedule-registry',
    path: filePath,
    schema: REGISTRY_SCHEMA_PATH,
  });
  registryCatalogs.set(filePath, catalog);
  return catalog;
}

function nowValue(options: PipelineSchedulerOptions = {}): Date {
  return options.now ?? new Date();
}

function runLockTtlMs(options: PipelineSchedulerOptions = {}): number {
  return options.runLockTtlMs ?? DEFAULT_RUN_LOCK_TTL_MS;
}

function runLockActive(
  lock: ScheduledPipelineRunLock | undefined,
  now: Date,
  ttlMs: number
): boolean {
  if (!lock) return false;
  const acquiredAt = new Date(lock.acquiredAt).getTime();
  const expiresAt = new Date(lock.expiresAt).getTime();
  if (!Number.isFinite(acquiredAt) || !Number.isFinite(expiresAt)) return false;
  return expiresAt > now.getTime() && now.getTime() - acquiredAt < ttlMs;
}

// ---------------------------------------------------------------------------
// Registry CRUD
// ---------------------------------------------------------------------------

function ensureRegistryDir(options: PipelineSchedulerOptions = {}): void {
  const dir = path.dirname(registryPath(options));
  if (!safeExistsSync(dir)) {
    // Use dynamic import-free approach: write will create intermediates via secure-io
    // The registry file write itself handles existence
  }
}

export function loadScheduleRegistry(
  options: PipelineSchedulerOptions = {}
): PipelineScheduleRegistry {
  const filePath = registryPath(options);
  if (!safeExistsSync(filePath)) {
    return { version: '1.0', schedules: [] };
  }
  const parsed = registryCatalog(options).load();
  const schedules = (parsed.schedules || []).map((schedule) => ({
    ...schedule,
    pipelinePath: normalizeScheduledPipelinePath(schedule.pipelinePath, options.rootDir),
  }));
  return { ...parsed, schedules };
}

export function saveScheduleRegistry(
  registry: PipelineScheduleRegistry,
  options: PipelineSchedulerOptions = {}
): void {
  ensureRegistryDir(options);
  const normalizedRegistry: PipelineScheduleRegistry = {
    ...registry,
    schedules: registry.schedules.map((schedule) => ({
      ...schedule,
      pipelinePath: normalizeScheduledPipelinePath(schedule.pipelinePath, options.rootDir),
    })),
  };
  const validated = registryCatalog(options).validate(normalizedRegistry, registryPath(options));
  const serialized = JSON.stringify(validated, null, 2);
  if (safeExistsSync(registryPath(options))) {
    const existingText = safeReadFile(registryPath(options), { encoding: 'utf8' }) as string;
    if (existingText === serialized) return;
  }
  safeWriteFile(registryPath(options), serialized);
  logger.info(
    `[PIPELINE-SCHEDULER] Registry saved with ${normalizedRegistry.schedules.length} schedule(s)`
  );
}

/**
 * QM-02: the registry must stay host-portable — a schedule registered on one
 * machine (or repo checkout path) has to keep firing after the repo moves.
 * Absolute paths inside the repo root are stored repo-relative; legacy
 * absolute paths from another checkout are migrated via their `pipelines/`
 * segment; anything else is rejected rather than silently frozen to one host.
 */
export function normalizeScheduledPipelinePath(pipelinePath: string, rootDir?: string): string {
  const root = rootDir ?? pathResolver.rootDir();
  const trimmed = String(pipelinePath || '').trim();
  if (!trimmed) throw new Error('pipelinePath must be a non-empty path');
  const normalized = trimmed.replace(/\\/g, '/');
  const assertRepoRelative = (candidate: string): string => {
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, candidate);
    if (!pathResolver.isPathInside(resolvedRoot, resolved)) {
      throw new Error(
        `pipelinePath must be repo-relative or inside the repo root (got path outside the repo: ${trimmed})`
      );
    }
    return candidate;
  };
  if (!path.isAbsolute(trimmed)) return assertRepoRelative(normalized);
  const relative = path.relative(root, trimmed);
  if (pathResolver.isPathInsideOrEqual(root, trimmed)) {
    return assertRepoRelative(relative.replace(/\\/g, '/'));
  }
  const marker = `${path.sep}pipelines${path.sep}`;
  const markerIndex = trimmed.indexOf(marker);
  if (markerIndex >= 0) {
    const migrated = trimmed.slice(markerIndex + 1).replace(/\\/g, '/');
    assertRepoRelative(migrated);
    logger.warn(
      `[PIPELINE-SCHEDULER] migrated legacy absolute pipelinePath to repo-relative: ${trimmed} -> ${migrated}`
    );
    return migrated;
  }
  throw new Error(
    `pipelinePath must be repo-relative or inside the repo root (got absolute path outside the repo: ${trimmed})`
  );
}

export function resolveScheduledPipelinePath(
  schedule: Pick<ScheduledPipeline, 'pipelinePath'>,
  options: PipelineSchedulerOptions = {}
): string {
  const root = options.rootDir ?? pathResolver.rootDir();
  const stored = normalizeScheduledPipelinePath(schedule.pipelinePath, root);
  return path.join(root, stored);
}

export function registerScheduledPipeline(
  pipeline: ScheduledPipeline,
  options: PipelineSchedulerOptions = {}
): void {
  pipeline = {
    ...pipeline,
    pipelinePath: normalizeScheduledPipelinePath(pipeline.pipelinePath, options.rootDir),
  };
  const registry = loadScheduleRegistry(options);
  const existingIndex = registry.schedules.findIndex((s) => s.id === pipeline.id);
  if (existingIndex >= 0) {
    const existing = registry.schedules[existingIndex];
    registry.schedules[existingIndex] = {
      ...existing,
      ...pipeline,
      lastRun: pipeline.lastRun ?? existing.lastRun,
      lastStatus: pipeline.lastStatus ?? existing.lastStatus,
      lastRunId: pipeline.lastRunId ?? existing.lastRunId,
      lastRunOwnerHash: pipeline.lastRunOwnerHash ?? existing.lastRunOwnerHash,
      lastRunDeliveryHash: pipeline.lastRunDeliveryHash ?? existing.lastRunDeliveryHash,
      lastRunRequiresDelivery: pipeline.lastRunRequiresDelivery ?? existing.lastRunRequiresDelivery,
      runLock: pipeline.runLock ?? existing.runLock,
    };
    logger.info(`[PIPELINE-SCHEDULER] Updated schedule: ${pipeline.id}`);
  } else {
    registry.schedules.push(pipeline);
    logger.info(`[PIPELINE-SCHEDULER] Registered new schedule: ${pipeline.id}`);
  }
  saveScheduleRegistry(registry, options);
}

/**
 * Reconcile one declarative schedule source with a single registry read/write.
 * Runtime execution state is retained for matching ids; unrelated schedules
 * registered by other surfaces are left untouched.
 */
export function reconcileScheduledPipelines(
  source: string,
  pipelines: ScheduledPipeline[],
  options: PipelineSchedulerOptions & {
    /** Compute the counts without saving the registry. */
    dryRun?: boolean;
  } = {}
): { added: number; updated: number; removed: number; unchanged: number } {
  if (!source.trim()) throw new Error('schedule reconciliation source is required');

  const desired = new Map<string, ScheduledPipeline>();
  for (const pipeline of pipelines) {
    const normalized = {
      ...pipeline,
      pipelinePath: normalizeScheduledPipelinePath(pipeline.pipelinePath, options.rootDir),
      managedBy: source,
    };
    if (desired.has(normalized.id)) {
      throw new Error(
        `duplicate schedule id in reconciliation source '${source}': ${normalized.id}`
      );
    }
    desired.set(normalized.id, normalized);
  }

  const registry = loadScheduleRegistry(options);
  const currentIds = new Set<string>();
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  const schedules: ScheduledPipeline[] = [];

  for (const existing of registry.schedules) {
    const wanted = desired.get(existing.id);
    if (!wanted) {
      if (existing.managedBy === source) {
        continue;
      }
      schedules.push(existing);
      continue;
    }

    currentIds.add(existing.id);
    const reconciled = {
      ...existing,
      ...wanted,
      lastRun: wanted.lastRun ?? existing.lastRun,
      lastStatus: wanted.lastStatus ?? existing.lastStatus,
      lastRunId: wanted.lastRunId ?? existing.lastRunId,
      lastRunOwnerHash: wanted.lastRunOwnerHash ?? existing.lastRunOwnerHash,
      lastRunDeliveryHash: wanted.lastRunDeliveryHash ?? existing.lastRunDeliveryHash,
      lastRunRequiresDelivery: wanted.lastRunRequiresDelivery ?? existing.lastRunRequiresDelivery,
      runLock: wanted.runLock ?? existing.runLock,
    };
    schedules.push(reconciled);
    if (JSON.stringify(existing) === JSON.stringify(reconciled)) unchanged += 1;
    else updated += 1;
  }

  for (const [id, pipeline] of desired) {
    if (currentIds.has(id)) continue;
    schedules.push(pipeline);
    added += 1;
  }

  const retainedManagedCount = registry.schedules.filter(
    (schedule) => schedule.managedBy === source && desired.has(schedule.id)
  ).length;
  const removed =
    registry.schedules.filter((schedule) => schedule.managedBy === source).length -
    retainedManagedCount;
  const changed = added > 0 || updated > 0 || removed > 0;
  if (changed && !options.dryRun) saveScheduleRegistry({ ...registry, schedules }, options);

  return { added, updated, removed, unchanged };
}

export function unregisterScheduledPipeline(
  id: string,
  options: PipelineSchedulerOptions = {}
): void {
  const registry = loadScheduleRegistry(options);
  const before = registry.schedules.length;
  registry.schedules = registry.schedules.filter((s) => s.id !== id);
  if (registry.schedules.length < before) {
    saveScheduleRegistry(registry, options);
    logger.info(`[PIPELINE-SCHEDULER] Unregistered schedule: ${id}`);
  } else {
    logger.warn(`[PIPELINE-SCHEDULER] Schedule not found for unregister: ${id}`);
  }
}

export function listScheduledPipelines(
  options: PipelineSchedulerOptions = {}
): ScheduledPipeline[] {
  return loadScheduleRegistry(options).schedules;
}

/**
 * Returns all pipelines whose trigger matches the current time.
 * For cron triggers, matches the cron expression against `now`.
 * For interval triggers, checks elapsed time since lastRun.
 */
/**
 * Operator allowlist for this host: when KYBERION_CHRONOS_SCHEDULES lists
 * schedule ids (comma-separated), only those run. Registration still mirrors
 * every pipeline's `schedule`, so enabling another job is an env change, not
 * an edit to the pipeline files. Unset means every enabled schedule runs; a
 * set value that names no id (e.g. "," or blanks) fails closed and runs none.
 *
 * An id prefixed with `+` is an additive opt-in: it turns on a schedule that
 * ships disabled without restricting the others. A value made only of `+ids`
 * (e.g. "+organization-standup,+organization-retro") keeps every enabled
 * schedule running, so new schedules are not silently dropped by a host that
 * only wanted to opt into a few.
 */
export function scheduleAllowedByOperator(
  scheduleId: string,
  allowlist = getRegisteredEnvText('KYBERION_CHRONOS_SCHEDULES')
): boolean {
  if (allowlist === undefined || allowlist === '') return true;
  const { restrict, additive } = parseScheduleAllowlist(allowlist);
  if (restrict.length === 0 && additive.length > 0) return true;
  return restrict.includes(scheduleId) || additive.includes(scheduleId);
}

/**
 * Opt-in for schedules that ship disabled: only an explicit mention of the id
 * in KYBERION_CHRONOS_SCHEDULES (plain or `+`-prefixed) turns them on (an
 * unset env never does).
 */
export function scheduleExplicitlyOptedIn(
  scheduleId: string,
  allowlist = getRegisteredEnvText('KYBERION_CHRONOS_SCHEDULES')
): boolean {
  if (!allowlist) return false;
  const { restrict, additive } = parseScheduleAllowlist(allowlist);
  return restrict.includes(scheduleId) || additive.includes(scheduleId);
}

/**
 * Enabled schedules the operator allowlist keeps from running. A plain id in
 * KYBERION_CHRONOS_SCHEDULES restricts the host to the listed ids, so an
 * operator who only meant to opt one schedule in silently stops every other
 * one; the daemon reports this list at startup so that is never invisible.
 */
export function listOperatorExcludedSchedules(
  schedules: readonly Pick<ScheduledPipeline, 'id' | 'enabled'>[],
  allowlist = getRegisteredEnvText('KYBERION_CHRONOS_SCHEDULES')
): string[] {
  return schedules
    .filter((schedule) => schedule.enabled && !scheduleAllowedByOperator(schedule.id, allowlist))
    .map((schedule) => schedule.id);
}

function parseScheduleAllowlist(allowlist: string): { restrict: string[]; additive: string[] } {
  const entries = allowlist
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    restrict: entries.filter((entry) => !entry.startsWith('+')),
    additive: entries
      .filter((entry) => entry.startsWith('+'))
      .map((entry) => entry.slice(1).trim())
      .filter(Boolean),
  };
}

export function isScheduledPipelineDue(
  schedule: ScheduledPipeline,
  timezone?: string,
  now = new Date(),
  options: PipelineSchedulerOptions = {}
): boolean {
  if (!schedule.enabled && !(schedule.optIn && scheduleExplicitlyOptedIn(schedule.id)))
    return false;
  if (!scheduleAllowedByOperator(schedule.id)) return false;
  return isScheduleTimingDue(schedule, timezone, now, options);
}

/** Registry timing only. Host allowlists are applied by isScheduledPipelineDue. */
export function isScheduleTimingDue(
  schedule: ScheduledPipeline,
  timezone?: string,
  now = new Date(),
  options: PipelineSchedulerOptions = {}
): boolean {
  if (runLockActive(schedule.runLock, now, runLockTtlMs(options))) return false;

  if (schedule.trigger.type === 'interval') {
    const intervalMs = Number(schedule.trigger.intervalMs || 0);
    if (!intervalMs) return false;
    if (!schedule.lastRun) return true;
    const lastRunDate = new Date(schedule.lastRun);
    return now.getTime() - lastRunDate.getTime() >= intervalMs;
  }

  if (schedule.trigger.type === 'cron') {
    const cron = schedule.trigger.cron;
    if (!cron) return false;
    const tz = timezone || schedule.trigger.timezone;
    if (matchesCron(cron, now, tz)) {
      if (!schedule.lastRun) return true;
      return !sameZonedMinute(new Date(schedule.lastRun), now, tz);
    }
    if (!schedule.lastRun) return false;
    return hasMissedCronOccurrence(cron, new Date(schedule.lastRun), now, tz);
  }

  return false;
}

export function getSchedulesDueNow(
  timezone?: string,
  now = new Date(),
  options: PipelineSchedulerOptions = {}
): ScheduledPipeline[] {
  const registry = loadScheduleRegistry(options);
  return registry.schedules.filter((schedule) =>
    isScheduledPipelineDue(schedule, timezone, now, options)
  );
}

export function claimScheduledPipelineRun(
  id: string,
  options: PipelineSchedulerOptions = {}
): ScheduledPipeline | null {
  const now = nowValue(options);
  const ttlMs = runLockTtlMs(options);
  const registry = loadScheduleRegistry(options);
  const schedule = registry.schedules.find((entry) => entry.id === id);
  if (!schedule || !isScheduledPipelineDue(schedule, schedule.trigger.timezone, now, options))
    return null;
  if (runLockActive(schedule.runLock, now, ttlMs)) return null;

  const token = randomUUID();
  schedule.runLock = {
    token,
    acquiredAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
  schedule.lastRun = now.toISOString();
  saveScheduleRegistry(registry, options);
  return schedule;
}

/** Bound on the persisted failure reason (the registry is not a log store). */
export const SCHEDULE_LAST_ERROR_MAX_CHARS = 500;

/**
 * Close a claimed run. Failures are tracked, never acted on here: each failed
 * run increments `consecutiveFailures`, `failingSince` anchors the streak and
 * `lastError` keeps the reason for the failed-schedule sweep; a success resets
 * all three. Auto-disable stays with the failure policy (feedback-loop).
 */
export function completeScheduledPipelineRun(
  id: string,
  token: string,
  status: NonNullable<ScheduledPipeline['lastStatus']>,
  options: PipelineSchedulerOptions & {
    error?: string;
    runId?: string;
    ownerHash?: string;
    deliveryHash?: string;
  } = {}
): ScheduledPipeline | null {
  const registry = loadScheduleRegistry(options);
  const schedule = registry.schedules.find((entry) => entry.id === id);
  if (!schedule || !schedule.runLock || schedule.runLock.token !== token) return null;

  schedule.runLock = undefined;
  schedule.lastRunId = options.runId;
  schedule.lastRunOwnerHash = options.ownerHash;
  schedule.lastRunDeliveryHash = options.deliveryHash;
  schedule.lastRunRequiresDelivery = status === 'suspended' && Boolean(schedule.deliver_to);
  applyScheduledRunResult(schedule, status, options);
  saveScheduleRegistry(registry, options);
  return schedule;
}

/** Settle the same recorded occurrence after a durable resume has finished. */
export function reconcileSuspendedScheduledRun(
  id: string,
  runId: string,
  status: 'succeeded' | 'failed',
  options: PipelineSchedulerOptions & {
    ownerHash?: string;
    deliveryReceipt?: { binding: string; messageId: string };
  } = {}
): boolean {
  const registry = loadScheduleRegistry(options);
  const schedule = registry.schedules.find((entry) => entry.id === id);
  if (
    schedule?.lastStatus !== 'suspended' ||
    schedule.lastRunId !== runId ||
    schedule.lastRunOwnerHash !== options.ownerHash ||
    schedule.runLock ||
    ((schedule.deliver_to || schedule.lastRunRequiresDelivery) &&
      status === 'succeeded' &&
      (!options.deliveryReceipt?.messageId ||
        schedule.lastRunDeliveryHash !== options.deliveryReceipt.binding))
  )
    return false;
  applyScheduledRunResult(schedule, status, options);
  saveScheduleRegistry(registry, options);
  return true;
}

function applyScheduledRunResult(
  schedule: ScheduledPipeline,
  status: NonNullable<ScheduledPipeline['lastStatus']>,
  options: PipelineSchedulerOptions & { error?: string }
) {
  schedule.lastStatus = status;
  if (status === 'failed' || status === 'delivery_failed') {
    schedule.consecutiveFailures = (Number(schedule.consecutiveFailures) || 0) + 1;
    schedule.failingSince ??= nowValue(options).toISOString();
    const error = options.error?.trim();
    if (error) schedule.lastError = error.slice(0, SCHEDULE_LAST_ERROR_MAX_CHARS);
  } else if (status === 'succeeded') {
    schedule.consecutiveFailures = 0;
    delete schedule.failingSince;
    delete schedule.lastError;
  }
}

/** "step <op>: <error>" for the first failed step of a run, if any. */
export function describeScheduledRunFailure(
  results: ReadonlyArray<{ op: string; status: string; error?: string }> | undefined
): string | undefined {
  const failed = results?.find((step) => step.status === 'failed');
  if (!failed) return undefined;
  return `step ${failed.op}: ${failed.error ?? 'failed'}`;
}

/**
 * Context keys the pipeline runner derives for itself: mission paths and tier,
 * knowledge scope, trust resolution and engine options. A caller that starts
 * a pipeline — an HTTP route, a stored schedule — supplies parameters only and
 * must not set them: the CLI runner merges `--context` over its derived
 * values, and the scheduler tick passes a schedule's context straight to the
 * steps. The list mirrors `ENGINE_INTERNAL_CONTEXT_KEYS` in
 * scripts/pipeline/pipeline-execution-part-control.ts plus the trust keys of
 * `executePipelineFile`; the `__` prefix is the engine's private namespace.
 * `mission_id` is user-level identity and stays allowed.
 */
export const RUNNER_DERIVED_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  '__pipeline_options',
  '_knowledge_scope',
  'repo_root',
  'platform_name',
  'node_options',
  'run_utc_now',
  'browser_session_id',
  'mission_dir',
  'mission_tier',
  'mission_evidence_dir',
  'trace_summary',
  'trace_persisted_path',
  'trust_resolved',
  'project_trust_approval_id',
]);

/**
 * The runner-derived keys a caller context sets, sorted. A key the pipeline
 * itself declares in `declared` (its own `context` block) is the author's
 * value, which wins over the caller's where the two are merged, so it is not
 * counted.
 */
export function runnerDerivedContextKeys(
  context: Record<string, unknown> | undefined | null,
  declared: Record<string, unknown> = {}
): string[] {
  return Object.keys(context ?? {})
    .filter((key) => key.startsWith('__') || RUNNER_DERIVED_CONTEXT_KEYS.has(key))
    .filter((key) => !Object.prototype.hasOwnProperty.call(declared, key))
    .sort();
}

/**
 * Refuse a stored schedule whose context sets runner-derived keys. Called by
 * the scheduler tick before the steps run.
 */
export function assertScheduledContextAdmissible(
  scheduleId: string,
  scheduledContext: Record<string, unknown> | undefined | null,
  pipelineContext: Record<string, unknown> = {}
): void {
  const reserved = runnerDerivedContextKeys(scheduledContext, pipelineContext);
  if (reserved.length === 0) return;
  throw new Error(
    `[SCHEDULE_CONTEXT_RESERVED] schedule '${scheduleId}' was not run — its stored context sets keys the pipeline runner derives itself` +
      ` | next: delete the schedule and register it again without those keys (Concierge › Automation), or remove them in active/shared/runtime/pipeline-schedules.json` +
      ` | evidence: keys=${reserved.join(',')}`
  );
}
