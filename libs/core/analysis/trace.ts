import { appendJsonLine } from '../foundation/json.js';
import { nowIso } from '../foundation/time.js';
/**
 * Kyberion Trace Model
 * OpenTelemetry-inspired tracing with artifact and knowledge references.
 */

import { randomUUID } from 'crypto';
import * as path from 'node:path';
import { getRegisteredEnvText, isCiProcess, isVitestProcess } from '../foundation/env.js';
import * as pathResolver from '../path-resolver.js';
import { stanceLogDir, stanceIsConfigured } from '../authn/stance-resolver.js';
import { assertSafeRepositoryPath, safeExistsSync, safeLstat, safeMkdir } from '../secure-io.js';
import { assertReasoningEgressAllowedAtEndpoint } from '../reasoning/reasoning-egress-scope.js';
import {
  currentTriggerCorrelation,
  type TriggerCorrelationScope,
} from '../event/trigger-correlation.js';
import {
  sanitizeTraceForPersistence,
  validateTraceReplay,
  type ExactTelemetryAttributes,
  type TraceSpanKind,
} from './trace-schema.js';
import {
  OTLP_HTTP_TRACE_EXPORTER_ID,
  exportTraceToBackends,
  getTraceExporter,
  registerTraceExporter,
} from './trace-exporter.js';
import { sha256Hex } from '../foundation/hash.js';

export interface TraceEvent {
  name: string;
  timestamp: string;
  attributes?: Record<string, string | number | boolean>;
}

export interface TraceArtifact {
  type: 'screenshot' | 'file' | 'document' | 'log';
  path: string;
  description?: string;
  timestamp: string;
}

/**
 * WI-13: who/what started the run this trace belongs to, derived
 * deterministically at `TraceContext` construction time (never self-reported
 * later) so downstream consumers — work-inventory harvest chief among them —
 * can tell real usage apart from test/CI noise without inspecting free text.
 * Priority: `VITEST` -> test; `CI` -> ci; an explicit, valid
 * `KYBERION_RUN_ORIGIN` (scheduled | interactive | agent — set by launchers
 * such as the baseline-check janitor spawn) -> that value; a `cron:`-prefixed
 * correlationId (`cron:<schedule_id>:<minute>`) or an ambient cron trigger
 * delivery scope (`withTriggerCorrelation`, which the trigger runner opens
 * around every Chronos firing — async-scoped, so overlapping runs never see
 * each other's origin) -> scheduled; an agent-runtime identity env
 * (`KYBERION_NHI_ID` / `KYBERION_AGENT_ID`) set -> agent; otherwise
 * interactive. `MISSION_ROLE` alone is NOT an agent signal: `pnpm pipeline`
 * and every `withExecutionContext` set it for human-started runs too.
 */
export type TraceOrigin = 'test' | 'ci' | 'scheduled' | 'agent' | 'interactive';

const EXPLICIT_RUN_ORIGINS = new Set<TraceOrigin>(['scheduled', 'interactive', 'agent']);

/** Reads `KYBERION_RUN_ORIGIN`; an unknown value is ignored (never trusted). */
export function explicitRunOrigin(
  env: Record<string, string | undefined> = process.env
): TraceOrigin | undefined {
  const raw = getRegisteredEnvText('KYBERION_RUN_ORIGIN', { env })?.trim().toLowerCase();
  return raw && EXPLICIT_RUN_ORIGINS.has(raw as TraceOrigin) ? (raw as TraceOrigin) : undefined;
}

/**
 * Exported (rather than a private constructor helper) so the priority table
 * is directly unit-testable against an injected `env` map, without mutating
 * `process.env.VITEST` mid-test-run. `env` defaults to `process.env`, the
 * same convention `isVitestProcess`/`isCiProcess` use.
 */
export function deriveTraceOrigin(
  correlationId: string | undefined,
  env: Record<string, string | undefined> = process.env,
  trigger: TriggerCorrelationScope | undefined = currentTriggerCorrelation()
): TraceOrigin {
  if (isVitestProcess(env)) return 'test';
  if (isCiProcess(env)) return 'ci';
  const explicit = explicitRunOrigin(env);
  if (explicit) return explicit;
  if (correlationId?.startsWith('cron:')) return 'scheduled';
  if (trigger?.source === 'cron') return 'scheduled';
  if (
    getRegisteredEnvText('KYBERION_NHI_ID', { env })?.trim() ||
    getRegisteredEnvText('KYBERION_AGENT_ID', { env })?.trim()
  ) {
    return 'agent';
  }
  return 'interactive';
}

export interface TraceSpan {
  spanId: string;
  name: string;
  startTime: string;
  endTime?: string;
  status: 'ok' | 'error' | 'in_progress';
  attributes?: Record<string, string | number | boolean>;
  events: TraceEvent[];
  artifacts: TraceArtifact[];
  knowledgeRefs: string[]; // paths to related knowledge files
  children: TraceSpan[];
  error?: string;
}

export interface Trace {
  traceId: string;
  rootSpan: TraceSpan;
  metadata: {
    missionId?: string;
    correlationId?: string;
    actuator?: string;
    pipelineId?: string;
    startedAt: string;
    completedAt?: string;
    customerId?: string;
    tenantSlug?: string;
    /**
     * NI-02 actor attribution: canonical NHI id
     * (`kyberion://agent/<org>/<slug>`, see agent-identity.ts) of the agent
     * this trace's work is attributed to. Optional and purely additive.
     */
    actorNhiId?: string;
    /**
     * NI-02 actor attribution: who the actor is acting for — an nhi_id or a
     * `user:<id>` principal (delegation-chain vocabulary; full chains are
     * NI-03's scope).
     */
    onBehalfOf?: string;
    /**
     * WI-13: deterministic run-origin classification (see `TraceOrigin`).
     * Set once at `TraceContext` construction; a caller-supplied value in the
     * constructor's `metadata` always wins over the derived default.
     */
    origin?: TraceOrigin;
  };
}

/**
 * Mutable context for building traces during pipeline execution.
 */
export class TraceContext {
  private trace: Trace;
  private spanStack: TraceSpan[];

  constructor(name: string, metadata?: Partial<Trace['metadata']>) {
    const correlationId =
      typeof metadata?.correlationId === 'string' && metadata.correlationId.trim().length > 0
        ? metadata.correlationId.trim()
        : undefined;
    const rootSpan: TraceSpan = {
      spanId: randomUUID(),
      name,
      startTime: nowIso(),
      status: 'in_progress',
      events: [],
      artifacts: [],
      knowledgeRefs: [],
      children: [],
    };
    const customer = getRegisteredEnvText('KYBERION_STANCE')?.trim() || undefined;
    const tenant = getRegisteredEnvText('KYBERION_TENANT')?.trim() || undefined;
    this.trace = {
      traceId: randomUUID(),
      rootSpan,
      metadata: {
        startedAt: rootSpan.startTime,
        origin: deriveTraceOrigin(correlationId),
        ...(customer ? { customerId: customer } : {}),
        ...(tenant ? { tenantSlug: tenant } : {}),
        ...metadata,
        ...(correlationId ? { correlationId } : {}),
      },
    };
    this.spanStack = [rootSpan];
  }

  /** Get the trace ID for correlation */
  get traceId(): string {
    return this.trace.traceId;
  }

  /** Get the current active span */
  private get currentSpan(): TraceSpan {
    return this.spanStack[this.spanStack.length - 1];
  }

  /** Start a new child span */
  startSpan<Name extends string>(
    name: Name,
    attributes?: Name extends TraceSpanKind
      ? ExactTelemetryAttributes<Extract<Name, TraceSpanKind>>
      : Record<string, string | number | boolean>
  ): string {
    const correlationId = this.trace.metadata.correlationId;
    const span: TraceSpan = {
      spanId: randomUUID(),
      name,
      startTime: nowIso(),
      status: 'in_progress',
      attributes: {
        ...(attributes || {}),
        ...(correlationId ? { correlationId } : {}),
      },
      events: [],
      artifacts: [],
      knowledgeRefs: [],
      children: [],
    };
    this.currentSpan.children.push(span);
    this.spanStack.push(span);
    return span.spanId;
  }

  /** End the current span */
  endSpan(status: 'ok' | 'error' = 'ok', error?: string): void {
    if (this.spanStack.length <= 1) return; // don't pop root
    const span = this.spanStack.pop()!;
    span.endTime = nowIso();
    span.status = status;
    if (error) span.error = error;
  }

  /** Add an event to the current span */
  addEvent(name: string, attributes?: Record<string, string | number | boolean>): void {
    const correlationId = this.trace.metadata.correlationId;
    this.currentSpan.events.push({
      name,
      timestamp: nowIso(),
      attributes: {
        ...(attributes || {}),
        ...(correlationId ? { correlationId } : {}),
      },
    });
  }

  /** Add an artifact reference to the current span */
  addArtifact(type: TraceArtifact['type'], path: string, description?: string): void {
    this.currentSpan.artifacts.push({
      type,
      path,
      description,
      timestamp: nowIso(),
    });
  }

  /** Add a knowledge reference to the current span */
  addKnowledgeRef(knowledgePath: string): void {
    this.currentSpan.knowledgeRefs.push(knowledgePath);
  }

  /**
   * Merge attributes onto the current span. Unlike `startSpan`'s
   * `attributes` argument (set once, at creation), this lets a caller record
   * outcome/result attributes discovered only after the span already exists
   * — e.g. a dispatch span whose `dispatched`/`result_schema_ok` flags are
   * only known once the work it wraps has resolved. Purely additive: merges
   * into any existing `attributes`, never removes keys.
   */
  setAttributes(attributes: Record<string, string | number | boolean>): void {
    this.currentSpan.attributes = { ...(this.currentSpan.attributes || {}), ...attributes };
  }

  /** Finalize the trace and return the immutable result */
  finalize(): Trace {
    // Close any open spans
    while (this.spanStack.length > 1) {
      this.endSpan('error', 'span not explicitly closed');
    }
    this.trace.rootSpan.endTime = nowIso();
    this.trace.rootSpan.status = this.trace.rootSpan.children.some((c) => c.status === 'error')
      ? 'error'
      : 'ok';
    this.trace.metadata.completedAt = this.trace.rootSpan.endTime;
    return this.trace;
  }

  /** Get a summary for logging */
  summary(): { traceId: string; spans: number; events: number; artifacts: number; errors: number } {
    const countSpans = (s: TraceSpan): number =>
      1 + s.children.reduce((sum, c) => sum + countSpans(c), 0);
    const countEvents = (s: TraceSpan): number =>
      s.events.length + s.children.reduce((sum, c) => sum + countEvents(c), 0);
    const countArtifacts = (s: TraceSpan): number =>
      s.artifacts.length + s.children.reduce((sum, c) => sum + countArtifacts(c), 0);
    const countErrors = (s: TraceSpan): number =>
      (s.status === 'error' ? 1 : 0) + s.children.reduce((sum, c) => sum + countErrors(c), 0);
    return {
      traceId: this.trace.traceId,
      spans: countSpans(this.trace.rootSpan),
      events: countEvents(this.trace.rootSpan),
      artifacts: countArtifacts(this.trace.rootSpan),
      errors: countErrors(this.trace.rootSpan),
    };
  }
}

/**
 * Pure (no filesystem mutation) resolution of the directory traces persist
 * to: `active/shared/logs/stances/{slug}/traces/` when a stance is active, else
 * `active/shared/logs/traces/`. Shared by `traceLogDir()` (which additionally
 * creates the directory) and `persistTrace`'s vitest skip-write path (which
 * must compute the same path without touching disk).
 */
function resolveTraceLogDirPath(): string {
  const baseDir = stanceIsConfigured()
    ? stanceLogDir('traces')!
    : path.join(pathResolver.shared('logs/traces'));
  return assertSafeRepositoryPath(baseDir, { allowMissingLeaf: true });
}

/**
 * Resolve the directory where traces should be persisted as JSONL.
 * - When a stance is active: active/shared/logs/stances/{slug}/traces/
 * - Otherwise: active/shared/logs/traces/
 *
 * Creates the directory if it does not exist.
 */
export function traceLogDir(): string {
  const safeDir = resolveTraceLogDirPath();
  if (safeExistsSync(safeDir) && !safeLstat(safeDir).isDirectory()) {
    throw new Error(`[TRACE_PATH] trace log root must be a directory: ${safeDir}`);
  }
  if (!safeExistsSync(safeDir)) safeMkdir(safeDir, { recursive: true });
  return safeDir;
}

/**
 * WI-13: `persistTrace` writes into the shared, repo-wide traces store by
 * default (`traceLogDir()`), so every vitest run that exercises tracing
 * without an explicit `opts.dir` was leaking JSONL lines into the real
 * checkout. Under vitest with no explicit `dir`, persistence is skipped
 * unless a test deliberately opts in via `KYBERION_TRACE_TEST_PERSIST=1`
 * (same pattern as `KYBERION_SPEND_GUARD_TEST` / `KYBERION_ALLOW_TEST_NOTIFICATIONS`).
 */
function shouldSkipPersistUnderTest(explicitDir: string | undefined): boolean {
  if (explicitDir) return false;
  if (!isVitestProcess()) return false;
  return getRegisteredEnvText('KYBERION_TRACE_TEST_PERSIST') !== '1';
}

/**
 * Persist a finalized Trace as a single JSONL line for the calendar day.
 * Returns the path of the file the trace was appended to.
 *
 * Format: one JSON object per line ({...trace, _persistedAt}).
 * The day-rotated file makes it cheap for downstream tools (e.g. Chronos viewer)
 * to scan recent activity without parsing the whole history.
 */
export function persistTrace(trace: Trace, opts?: { dir?: string; localOnly?: boolean }): string {
  const replayIssues = validateTraceReplay(trace);
  if (replayIssues.length > 0) {
    throw new Error(
      `[TRACE_SCHEMA_INVALID] ${replayIssues
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join('; ')}`
    );
  }
  if (shouldSkipPersistUnderTest(opts?.dir)) {
    // Same value shape as a real write (a day-rotated JSONL path under the
    // resolved trace log dir) — callers keep working unmodified — but no
    // directory or file is created: the write is skipped entirely.
    const day = nowIso().slice(0, 10);
    return path.join(resolveTraceLogDirPath(), `traces-${day}.jsonl`);
  }
  const dir = assertSafeRepositoryPath(opts?.dir ?? traceLogDir(), { allowMissingLeaf: true });
  if (safeExistsSync(dir) && !safeLstat(dir).isDirectory()) {
    throw new Error(`[TRACE_PATH] trace log root must be a directory: ${dir}`);
  }
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  const day = nowIso().slice(0, 10); // YYYY-MM-DD
  const file = assertSafeRepositoryPath(path.join(dir, `traces-${day}.jsonl`), {
    allowMissingLeaf: true,
  });
  if (safeExistsSync(file) && !safeLstat(file).isFile()) {
    throw new Error(`[TRACE_PATH] trace log must be a regular file: ${file}`);
  }
  const safeTrace = sanitizeTraceForPersistence(trace);
  const record = {
    ...safeTrace,
    rootSpan: stripEmptySpanFields(safeTrace.rootSpan),
    _persistedAt: nowIso(),
  };
  appendJsonLine(file, record);
  // Exporters (OTLP and any registered trace-exporter provider) are opt-in.
  // Local JSONL persistence remains synchronous and authoritative; exporter
  // failure must never change pipeline outcome.
  if (!opts?.localOnly) void exportTraceToBackends(safeTrace).catch(() => undefined);
  return file;
}

/**
 * Persisted span projection: empty arrays/objects carry no signal and bloat
 * the jsonl record, so events/artifacts/knowledgeRefs/children (and empty
 * attributes) are omitted at write time. Readers already treat these as
 * optional (`Array.isArray(x) ? x : []`); in-memory shapes are unchanged.
 */
function stripEmptySpanFields(span: TraceSpan): Record<string, unknown> {
  const out: Record<string, unknown> = { ...span };
  for (const key of ['events', 'artifacts', 'knowledgeRefs'] as const) {
    if (Array.isArray(out[key]) && (out[key] as unknown[]).length === 0) delete out[key];
  }
  if (span.attributes && Object.keys(span.attributes).length === 0) delete out.attributes;
  const children = Array.isArray(span.children) ? span.children : [];
  if (children.length > 0) {
    out.children = children.map(stripEmptySpanFields);
  } else {
    delete out.children;
  }
  return out;
}

function otlpId(value: string, length: number): string {
  return sha256Hex(value).slice(0, length);
}

function unixNano(iso: string | undefined): string {
  const ms = Date.parse(iso || nowIso());
  return (BigInt(Math.max(0, Math.floor(ms))) * 1_000_000n).toString();
}

function otlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const entry of String(raw || '').split(',')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    const key = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (key && value) headers[key] = value;
  }
  return headers;
}

/** Export the stable Kyberion trace projection as OTLP/HTTP JSON when enabled. */
export async function exportTraceOtlp(trace: Trace): Promise<boolean> {
  const configured = getRegisteredEnvText('OTEL_EXPORTER_OTLP_ENDPOINT')?.trim();
  if (!configured) return false;
  const base = configured.replace(/\/$/u, '');
  const endpoint = /\/v1\/traces$/u.test(base) ? base : `${base}/v1/traces`;
  assertReasoningEgressAllowedAtEndpoint('otel', endpoint);
  const spans: Array<Record<string, unknown>> = [];
  const visit = (span: TraceSpan, parentSpanId?: string): void => {
    const spanId = otlpId(span.spanId, 16);
    spans.push({
      traceId: otlpId(trace.traceId, 32),
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: span.name,
      startTimeUnixNano: unixNano(span.startTime),
      endTimeUnixNano: unixNano(span.endTime || span.startTime),
      attributes: Object.entries({
        ...(trace.metadata.pipelineId ? { pipeline_id: trace.metadata.pipelineId } : {}),
        ...(trace.metadata.missionId ? { mission_id: trace.metadata.missionId } : {}),
        ...(span.attributes || {}),
      }).map(([key, value]) => ({
        key,
        value:
          typeof value === 'boolean'
            ? { boolValue: value }
            : typeof value === 'number'
              ? { intValue: value }
              : { stringValue: String(value) },
      })),
      events: span.events.map((event) => ({
        name: event.name,
        timeUnixNano: unixNano(event.timestamp),
        attributes: Object.entries(event.attributes || {}).map(([key, value]) => ({
          key,
          value:
            typeof value === 'boolean'
              ? { boolValue: value }
              : typeof value === 'number'
                ? { intValue: value }
                : { stringValue: String(value) },
        })),
      })),
      status: span.status === 'error' ? { code: 2, message: span.error } : { code: 1 },
    });
    for (const child of span.children) visit(child, spanId);
  };
  visit(trace.rootSpan);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: otlpHeaders(getRegisteredEnvText('OTEL_EXPORTER_OTLP_HEADERS')),
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'kyberion' } }] },
          scopeSpans: [{ scope: { name: 'kyberion.trace' }, spans }],
        },
      ],
    }),
  });
  if (!response.ok) throw new Error(`OTLP export failed with HTTP ${response.status}`);
  return true;
}

// Builtin `otlp-http` provider on the trace-exporter seam. Guarded so a
// module re-evaluation (vi.resetModules) does not double-register.
if (!getTraceExporter(OTLP_HTTP_TRACE_EXPORTER_ID)) {
  registerTraceExporter(
    {
      id: OTLP_HTTP_TRACE_EXPORTER_ID,
      isEnabled: () => Boolean(getRegisteredEnvText('OTEL_EXPORTER_OTLP_ENDPOINT')?.trim()),
      export: exportTraceOtlp,
    },
    { provenance: 'builtin', source: 'analysis/trace' }
  );
}

/**
 * Convenience: finalize a TraceContext and persist it in one call.
 * Returns the finalized trace and the path it was written to.
 */
export function finalizeAndPersist(
  ctx: TraceContext,
  opts?: { dir?: string; localOnly?: boolean }
): { trace: Trace; path: string } {
  const trace = ctx.finalize();
  const p = persistTrace(trace, opts);
  return { trace, path: p };
}
