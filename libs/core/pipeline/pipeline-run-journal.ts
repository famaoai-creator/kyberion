/**
 * Durable, append-only journal for pipeline graph runs (GE-04).
 *
 * The journal is deliberately narrower than a trace: it contains only the
 * information needed to resume a graph without replaying completed side
 * effects. Output snapshots are limited to declared channels.
 */
import { randomUUID } from 'node:crypto';
import type { ScopeContext } from '../foundation/scope-context-validation.js';
import { resolveScopeContext } from '../scope-context.js';
import { currentScopeEnvelope, type ScopePolicy } from '../scope-envelope.js';
import { capturePipelineResumePolicyEnvironment } from './pipeline-resume-policy-env.js';
export { capturePipelineResumePolicyEnvironment } from './pipeline-resume-policy-env.js';
import * as path from 'node:path';
import {
  PARTITIONED_RUNTIME_STATE_ROOTS,
  storagePartitionSegments,
  type StorageDataTier,
} from '../storage-layout.js';
import { readJsonLines } from '../foundation/json.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { defineCatalog, type GovernedCatalog } from '../foundation/governed-catalog.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
} from '../secure-io.js';
import { findMissionPath, knowledge, rootDir, shared } from '../path-resolver.js';
import { assertStoreGrantIssuanceAllowed, resolveIdentityContext } from '../authority.js';
import { currentExecutionScope, runInExecutionScope } from '../foundation/execution-scope.js';
import { validateWritePermission } from '../tier-guard.js';
import {
  pipelineJournalCapability,
  PIPELINE_JOURNAL_GRANT_ISSUANCE_RIGHT,
  withPipelineJournalCapability,
} from '../foundation/pipeline-journal-capability.js';
import { missionTierScanDirs } from '../governance/owner-scope.js';
import {
  appendValidatedJournalEvent,
  EventSourcingKernel,
  runInRestoreMode,
} from '../workforce/worker-state-journal.js';
import { z } from 'zod';
import { KNOWLEDGE_TIERS } from '../foundation/knowledge-tier.js';
import { sha256Hex } from '../foundation/hash.js';

export const PIPELINE_RUN_JOURNAL_VERSION = 3;

export type PipelineRunEventType =
  | 'run_started'
  | 'run_resumed'
  | 'run_suspended'
  | 'node_completed'
  | 'node_failed'
  | 'run_finished';

export interface PipelineRunJournalEvent {
  version: number;
  sequence: number;
  run_id: string;
  event: PipelineRunEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface PipelineRunStartedPayload {
  pipeline_id: string;
  input_path: string;
  pipeline_sha256?: string;
  /** Engine-created trace correlation, not accepted from pipeline context. */
  trace_id?: string;
  mission_id?: string;
  step_ids: string[];
  /** Captured by the journal writer, never accepted from a pipeline payload. */
  execution_authority?: {
    system_role: string;
    mission_role: string;
    /** Base role the run started under (`''` when none). Stored as `persona` before S4. */
    base_role: string;
    scope: ScopeContext;
    nhi_id: string;
    agent_id: string;
    task_grants_path: string;
    scope_policy?: ScopePolicy;
    policy_env: Record<string, string>;
    unsupported_policy_env: string[];
  };
  /** Collector runs are owned by the Continuous Operations recovery flow. */
  collector_execution?: { dot_id: string; attempt_id: string };
  library_execution?: {
    resume_owner?: 'task';
    /** Absent on legacy delegated journals. */
    execution_mode?: 'ordinary';
    journal_scope?: PipelineJournalScope;
    source_sha256: string;
    initial_context: Record<string, unknown>;
    payload_scope: { tier: StorageDataTier; tenant_slug?: string; purpose?: string };
    /** `base_role` was stored as `persona` before S4. */
    identity: { role: string; base_role?: string; tenant_slug?: string; organization_id?: string };
    scope_identity?: ScopeContext;
    work_item?: { id: string; tenantSlug: string; agentId: string; attemptId?: string };
    trust_resolved: boolean;
    project_trust_approval_id?: string;
  };
}

export interface PipelineJournalScope {
  tier: StorageDataTier;
  tenantSlug?: string;
}

export interface PipelineRunNodeCompletedPayload {
  step_id: string;
  output_channels_snapshot: Record<string, unknown>;
  /** Durable control markers required to resume a declarative route safely. */
  control_state_snapshot?: Record<string, unknown>;
  /**
   * Channels recorded only as a hash/length marker (step `produces.sensitive`).
   * A node with redacted channels is not resumable from the journal: resume
   * re-executes it instead of restoring a placeholder.
   */
  redacted_channels?: string[];
  output_hash: string;
  duration_ms?: number;
}

export interface PipelineRunSuspendedPayload {
  execution_binding_hash?: string;
  step_id: string;
  approval_request_id: string;
  storage_channel: string;
  /** Exact external admission correlation; absent for legacy await_decision. */
  approval_correlation_id?: string;
  on_timeout: 'abort' | 'deny' | 'escalate';
  timeout_at?: string;
  reason?: string;
  /**
   * What the run is waiting on. Absent/'approval' is the original
   * await_decision suspend; 'state' is a `core:await_state` suspend whose
   * condition lives in {@link state_probe} and is re-evaluated by the
   * await-state resume scanner.
   */
  await_kind?: 'approval' | 'state';
  /** StateProbeSpec captured at suspend time (await_kind === 'state'). */
  state_probe?: Record<string, unknown>;
}

export interface PipelineRunJournalState {
  run_id: string;
  path: string;
  events: PipelineRunJournalEvent[];
  started?: PipelineRunStartedPayload;
  completed_nodes: Map<string, PipelineRunNodeCompletedPayload>;
  suspended?: PipelineRunSuspendedPayload;
  finished?: { status: string; error?: string };
}

export interface PipelineRunJournalHandle {
  readonly runId: string;
  readonly path: string;
  append(event: PipelineRunEventType, payload: Record<string, unknown>): PipelineRunJournalEvent;
  state(): PipelineRunJournalState;
}

const PIPELINE_JOURNAL_SCHEMA_PATH = knowledge(
  'product/schemas/pipeline-run-journal-event.schema.json'
);

function pipelineJournalCatalog(filePath: string): GovernedCatalog<PipelineRunJournalEvent> {
  return defineCatalog<PipelineRunJournalEvent>({
    id: 'pipeline-run-journal-event',
    path: filePath,
    schema: PIPELINE_JOURNAL_SCHEMA_PATH,
  });
}

type JournalStoreAccess = <R>(run: () => R) => R;

/**
 * A caller bound to tenant T writes T's confidential library journal inside the
 * exact journal grant, which is the authority for this one run's files (G2: no
 * store role): the journal is engine bookkeeping, and the caller's own grants are
 * never widened (its effects still run under its own role and persona). Any other
 * journal — another tenant's, an unbound caller's, mission or unscoped — keeps the
 * caller's identity. Who may issue the grant is unchanged: the rule that bounded
 * assuming the former shared core role (RA-02) applies to the issuance right
 * `pipeline_journal_store`; the I/O stays bound to T (no organization), and a
 * caller bound to another tenant is refused.
 */
function journalStoreAccess(
  filePath: string,
  access: 'read' | 'write' = 'write'
): JournalStoreAccess | undefined {
  const relative = path.relative(rootDir(), filePath).split(path.sep).join('/');
  const tenant = relative.split('/').at(-2);
  if (!tenant || resolveIdentityContext().tenantSlug !== tenant) return undefined;
  try {
    // Only a journal of the bound tenant's own confidential partition has a store grant.
    pipelineJournalCapability(tenant, relative, access === 'write');
  } catch {
    return undefined;
  }
  return <R>(run: () => R): R => {
    assertStoreGrantIssuanceAllowed(PIPELINE_JOURNAL_GRANT_ISSUANCE_RIGHT);
    return withPipelineJournalCapability(tenant, relative, access === 'write', () => {
      const active = resolveIdentityContext().tenantSlug;
      if (active && active !== tenant)
        throw new Error(
          `[ROLE_TENANT_SCOPE_MISMATCH] pipeline journal grant for tenant '${tenant}' used by a caller bound to '${active}'`
        );
      const {
        tenantCleared: _cleared,
        organizationId: _organization,
        ...current
      } = currentExecutionScope() ?? { tenantBound: false };
      return runInExecutionScope({ ...current, tenantBound: true, tenantSlug: tenant }, run);
    });
  };
}

function withJournalStore<R>(
  filePath: string,
  run: () => R,
  access: 'read' | 'write' = 'write'
): R {
  const store = journalStoreAccess(filePath, access);
  return store ? store(run) : run();
}

/**
 * Permission-only preflight for a scoped library run journal: throws when the
 * current identity could not create it. Pure policy evaluation over the
 * partition directories and the file — nothing is written or recorded — so a
 * denial here is provably before any pipeline effect.
 */
export function assertPipelineRunJournalCreatable(
  runId: string,
  scope: PipelineJournalScope
): void {
  const filePath = pipelineRunJournalPath(normalizedSegment(runId), undefined, scope);
  const depth = storagePartitionSegments({
    kind: 'tier',
    tier: scope.tier,
    tenant: scope.tenantSlug,
  }).length;
  const dirs: string[] = [];
  for (let dir = path.dirname(filePath), i = 0; i <= depth; dir = path.dirname(dir), i++)
    dirs.unshift(dir);
  withJournalStore(filePath, () => {
    for (const [target, operation] of [
      ...dirs.map((dir) => [dir, 'mkdir'] as const),
      [filePath, 'write'] as const,
    ]) {
      const decision = validateWritePermission(target, operation);
      if (!decision.allowed)
        throw new Error(
          `[PIPELINE_JOURNAL] run journal cannot be created: ${decision.reason ?? 'denied'}`
        );
    }
  });
}

function ensureRegularPipelineJournalFile(filePath: string): void {
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(`[PIPELINE_JOURNAL] journal must be a regular file: ${filePath}`);
  }
}

interface PipelineJournalProjection {
  started?: PipelineRunStartedPayload;
  completed_nodes: Record<string, PipelineRunNodeCompletedPayload>;
  suspended?: PipelineRunSuspendedPayload;
  finished?: { status: string; error?: string };
}

const pipelineJournalKernel = new EventSourcingKernel();
const pipelineJournalModel = pipelineJournalKernel.defineModel<PipelineJournalProjection>(
  'pipeline-run',
  () => ({ completed_nodes: {} })
);
const pipelineStartedFieldsSchema = z.object({
  pipeline_id: z.string(),
  input_path: z.string(),
  pipeline_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  trace_id: z.string().min(1).optional(),
  mission_id: z.string().optional(),
  step_ids: z.array(z.string()),
  execution_authority: z
    .object({
      system_role: z.string(),
      mission_role: z.string(),
      base_role: z.string(),
      scope: z.object({
        tier: z.enum(KNOWLEDGE_TIERS),
        tenant_slug: z.string().optional(),
        organization_id: z.string().optional(),
        project_id: z.string().optional(),
        mission_id: z.string().optional(),
        task_id: z.string().optional(),
        session_id: z.string().optional(),
        work_shape: z.string().optional(),
        customer_stance: z.string().optional(),
        viewer_principal: z.string().optional(),
        nhi_id: z.string().optional(),
      }),
      nhi_id: z.string(),
      agent_id: z.string(),
      task_grants_path: z.string(),
      scope_policy: z
        .object({
          read_tiers: z.array(z.enum(KNOWLEDGE_TIERS)),
          write_tier: z.enum(KNOWLEDGE_TIERS),
          purpose: z.string(),
          external_egress: z.enum(['allow', 'deny']).optional(),
          allowed_reasoning_backends: z.array(z.string()).optional(),
          execution: z
            .object({
              mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
              networkAccess: z.boolean(),
              writableRoots: z.array(z.string()).optional(),
              networkAllowlist: z.array(z.string()).optional(),
            })
            .optional(),
        })
        .optional(),
      policy_env: z.record(z.string(), z.string()),
      unsupported_policy_env: z.array(z.string()),
    })
    .optional(),
  collector_execution: z
    .object({ dot_id: z.string().min(1), attempt_id: z.string().uuid() })
    .optional(),
  library_execution: z
    .object({
      resume_owner: z.literal('task').optional(),
      execution_mode: z.literal('ordinary').optional(),
      journal_scope: z
        .object({ tier: z.enum(KNOWLEDGE_TIERS), tenantSlug: z.string().optional() })
        .optional(),
      source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      initial_context: z.record(z.string(), z.unknown()),
      payload_scope: z.object({
        tier: z.enum(KNOWLEDGE_TIERS),
        tenant_slug: z.string().optional(),
        purpose: z.string().optional(),
        training_use: z
          .enum(['local_only', 'training_eligible', 'no_training', 'zero_retention'])
          .optional(),
        external_egress: z.enum(['allow', 'deny']).optional(),
        allowed_reasoning_backends: z.array(z.string()).optional(),
      }),
      identity: z.object({
        role: z.string().min(1),
        base_role: z.string().optional(),
        tenant_slug: z.string().optional(),
        organization_id: z.string().optional(),
      }),
      scope_identity: z
        .object({
          tier: z.enum(KNOWLEDGE_TIERS),
          tenant_slug: z.string().optional(),
          organization_id: z.string().optional(),
          project_id: z.string().optional(),
          mission_id: z.string().optional(),
          task_id: z.string().optional(),
          session_id: z.string().optional(),
          work_shape: z.string().optional(),
          customer_stance: z.string().optional(),
          viewer_principal: z.string().optional(),
          nhi_id: z.string().optional(),
        })
        .optional(),
      work_item: z
        .object({
          id: z.string(),
          tenantSlug: z.string(),
          agentId: z.string(),
          attemptId: z.string().optional(),
        })
        .optional(),
      trust_resolved: z.boolean(),
      project_trust_approval_id: z.string().optional(),
    })
    .optional(),
});

/**
 * One-release read of the pre-S4 field name (concept model v2 D6): a stored
 * `persona` is read as `base_role`. When both are present the new name wins.
 * The legacy key is dropped, so the reader and every re-validated append
 * expose `base_role` only.
 */
function readLegacyPersonaAsBaseRole(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('persona' in value))
    return value;
  const { persona, ...rest } = value as Record<string, unknown>;
  return 'base_role' in rest ? rest : { ...rest, base_role: persona };
}

/** `execution_authority.persona` and `library_execution.identity.persona` (pre-S4 records). */
function readLegacyStartedFieldNames(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const started = value as Record<string, unknown>;
  const library = started.library_execution;
  return {
    ...started,
    ...('execution_authority' in started
      ? { execution_authority: readLegacyPersonaAsBaseRole(started.execution_authority) }
      : {}),
    ...(library && typeof library === 'object' && !Array.isArray(library)
      ? {
          library_execution: {
            ...(library as Record<string, unknown>),
            identity: readLegacyPersonaAsBaseRole((library as Record<string, unknown>).identity),
          },
        }
      : {}),
  };
}

const pipelineStartedSchema = z.preprocess(
  readLegacyStartedFieldNames,
  pipelineStartedFieldsSchema
);
const pipelineNodeCompletedSchema = z.object({
  step_id: z.string(),
  output_channels_snapshot: z.record(z.string(), z.unknown()),
  control_state_snapshot: z.record(z.string(), z.unknown()).optional(),
  redacted_channels: z.array(z.string()).optional(),
  output_hash: z.string(),
  duration_ms: z.number().optional(),
});
const pipelineFinishedSchema = z.object({ status: z.string(), error: z.string().optional() });
pipelineJournalKernel.defineOp('pipeline.run_started', {
  model: pipelineJournalModel,
  schema: pipelineStartedSchema,
  apply: (state, payload) => ({ ...state, started: payload }),
});
pipelineJournalKernel.defineOp('pipeline.run_resumed', {
  model: pipelineJournalModel,
  schema: z.record(z.string(), z.unknown()),
  apply: (state) => ({ ...state, suspended: undefined }),
});
pipelineJournalKernel.defineOp('pipeline.run_suspended', {
  model: pipelineJournalModel,
  schema: z.object({
    step_id: z.string(),
    execution_binding_hash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    approval_request_id: z.string(),
    storage_channel: z.string(),
    approval_correlation_id: z.string().optional(),
    on_timeout: z.enum(['abort', 'deny', 'escalate']),
    timeout_at: z.string().optional(),
    reason: z.string().optional(),
    await_kind: z.enum(['approval', 'state']).optional(),
    state_probe: z.record(z.string(), z.unknown()).optional(),
  }),
  apply: (state, payload) => ({ ...state, suspended: payload }),
});
pipelineJournalKernel.defineOp('pipeline.node_completed', {
  model: pipelineJournalModel,
  schema: pipelineNodeCompletedSchema,
  // A node whose output was redacted cannot be restored from the journal, so
  // it is left out of completed_nodes and re-executes on resume.
  apply: (state, payload) =>
    payload.redacted_channels?.length
      ? state
      : {
          ...state,
          completed_nodes: { ...state.completed_nodes, [payload.step_id]: payload },
        },
});
pipelineJournalKernel.defineOp('pipeline.node_failed', {
  model: pipelineJournalModel,
  schema: z.object({ step_id: z.string(), error: z.string(), duration_ms: z.number().optional() }),
  apply: (state) => state,
});
pipelineJournalKernel.defineOp('pipeline.run_finished', {
  model: pipelineJournalModel,
  schema: pipelineFinishedSchema,
  apply: (state, payload) => ({ ...state, finished: payload }),
});

function normalizedSegment(value: string): string {
  const normalized = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error('[PIPELINE_JOURNAL] invalid run id');
  }
  return normalized;
}

function appendPipelineJournalEvent(
  filePath: string,
  runId: string,
  sequence: number,
  event: PipelineRunEventType,
  payload: Record<string, unknown>
): PipelineRunJournalEvent {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  const storeAccess = journalStoreAccess(safeFilePath);
  withJournalStore(safeFilePath, () => ensureRegularPipelineJournalFile(safeFilePath));
  return appendValidatedJournalEvent({
    kernel: pipelineJournalKernel,
    ...(storeAccess ? { storeAccess } : {}),
    opName: `pipeline.${event}`,
    payload,
    journalPath: safeFilePath,
    seq: sequence,
    buildEnvelope: ({ seq, ts, payload: validated }) =>
      pipelineJournalCatalog(safeFilePath).validate(
        {
          version: PIPELINE_RUN_JOURNAL_VERSION,
          sequence: seq,
          run_id: runId,
          event,
          timestamp: ts,
          payload: validated as Record<string, unknown>,
        },
        safeFilePath
      ),
  });
}

function journalDir(missionId?: string): string {
  const mission = missionId ? findMissionPath(missionId) : null;
  return mission
    ? path.join(mission, 'coordination', 'pipeline-runs')
    : shared('runtime/pipeline-runs');
}

export function pipelineRunJournalPath(
  runId: string,
  missionId?: string,
  scope?: PipelineJournalScope
): string {
  return assertSafeRepositoryPath(
    path.join(
      scope
        ? path.join(
            shared(
              path.relative('active/shared', PARTITIONED_RUNTIME_STATE_ROOTS.pipeline_library_runs)
            ),
            ...storagePartitionSegments({
              kind: 'tier',
              tier: scope.tier,
              tenant: scope.tenantSlug,
            })
          )
        : journalDir(missionId),
      `${normalizedSegment(runId)}.jsonl`
    ),
    { allowMissingLeaf: true }
  );
}

function candidateJournalPaths(runId: string): string[] {
  const id = normalizedSegment(runId);
  const candidates = [pipelineRunJournalPath(id)];
  for (const tier of ['confidential', 'public'] as const) {
    const base = path.join(rootDir(), 'active', 'missions', tier);
    const missionDirs: string[] = [];
    // missionTierScanDirs: bound processes scan only their own partition
    // (they may not enumerate the protected tier root); unbound scan all.
    for (const root of missionTierScanDirs(base)) {
      try {
        if (!safeExistsSync(root)) continue;
        for (const entry of safeReaddir(root)) {
          const dir = path.join(root, entry);
          // Flat layout: <tier>/<id>. Partitioned: <tier>/<tenant|shared>/<id>.
          missionDirs.push(dir);
          try {
            for (const nested of safeReaddir(dir)) {
              missionDirs.push(path.join(dir, nested));
            }
          } catch {
            // Flat mission dir, or an unreadable partition — the flat probe
            // above already covered the mission-dir case.
          }
        }
      } catch {
        continue;
      }
    }
    for (const missionDir of missionDirs) {
      let candidate: string;
      try {
        candidate = assertSafeRepositoryPath(
          path.join(missionDir, 'coordination', 'pipeline-runs', `${id}.jsonl`),
          { allowMissingLeaf: true }
        );
      } catch {
        // A stale or hostile mission entry must not widen discovery to an
        // external target, but it also must not hide valid journals in the
        // remaining governed mission directories.
        continue;
      }
      if (safeExistsSync(candidate)) candidates.push(candidate);
    }
  }
  const missionId = getRegisteredEnvText('MISSION_ID')?.trim();
  if (missionId) candidates.push(pipelineRunJournalPath(id, missionId));
  return [...new Set(candidates)];
}

// Byte-frozen: hashPipelineOutput writes the persisted `sha256` of run outputs —
// the literal-"undefined" nested-value quirk is part of recorded bytes.
function stableValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`)
    .join(',')}}`;
}

export function hashPipelineOutput(value: unknown): string {
  return sha256Hex(stableValue(value));
}

/** What a node_completed event records for a step's declared output channel. */
export interface PipelineJournalChannelSnapshot {
  output_channels_snapshot: Record<string, unknown>;
  redacted_channels?: string[];
}

/**
 * Snapshot a step's declared output channel for the run journal. The journal
 * lands in the shared tier (`active/shared/runtime/pipeline-runs/`) unless a
 * mission owns the run, so a channel marked sensitive (e.g. a cross-tenant
 * confidential digest) is recorded only as `{ redacted, sha256, length }` —
 * enough to correlate runs, never the content.
 */
export function pipelineJournalChannelSnapshot(
  channel: string | undefined,
  context: Record<string, unknown>,
  options: { sensitive?: boolean } = {}
): PipelineJournalChannelSnapshot {
  if (!channel || !Object.prototype.hasOwnProperty.call(context, channel)) {
    return { output_channels_snapshot: {} };
  }
  const value = context[channel];
  if (!options.sensitive) return { output_channels_snapshot: { [channel]: value } };
  return {
    output_channels_snapshot: {
      [channel]: {
        redacted: true,
        sha256: hashPipelineOutput(value),
        length: stableValue(value).length,
      },
    },
    redacted_channels: [channel],
  };
}

function migrateEvent(raw: unknown): PipelineRunJournalEvent {
  if (!raw || typeof raw !== 'object') throw new Error('[PIPELINE_JOURNAL] invalid event envelope');
  const record = raw as Record<string, unknown>;
  const version = Number(record.version ?? record.v);
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error('[PIPELINE_JOURNAL] event has no valid version');
  }
  if (version > PIPELINE_RUN_JOURNAL_VERSION) {
    throw new Error(`[PIPELINE_JOURNAL] unsupported future journal version ${version}`);
  }
  const migrated: Record<string, unknown> = {
    ...record,
    version: PIPELINE_RUN_JOURNAL_VERSION,
    sequence: record.sequence ?? record.seq,
    timestamp: record.timestamp ?? record.ts,
  };
  if (version === 1 && migrated.event === 'node_completed') {
    const payload = (migrated.payload || {}) as Record<string, unknown>;
    migrated.payload = {
      ...payload,
      output_channels_snapshot: payload.output_channels_snapshot ?? payload.channels ?? {},
    };
  }
  if (
    typeof migrated.run_id !== 'string' ||
    typeof migrated.event !== 'string' ||
    typeof migrated.sequence !== 'number' ||
    !Number.isInteger(migrated.sequence) ||
    typeof migrated.timestamp !== 'string' ||
    !migrated.payload ||
    typeof migrated.payload !== 'object'
  ) {
    throw new Error('[PIPELINE_JOURNAL] malformed event envelope');
  }
  const validEvents: PipelineRunEventType[] = [
    'run_started',
    'run_resumed',
    'run_suspended',
    'node_completed',
    'node_failed',
    'run_finished',
  ];
  if (!validEvents.includes(migrated.event as PipelineRunEventType)) {
    throw new Error(`[PIPELINE_JOURNAL] unknown event ${String(migrated.event)}`);
  }
  return {
    version: PIPELINE_RUN_JOURNAL_VERSION,
    sequence: migrated.sequence as number,
    run_id: migrated.run_id as string,
    event: migrated.event as PipelineRunEventType,
    timestamp: migrated.timestamp as string,
    payload: migrated.payload as Record<string, unknown>,
  };
}

export function readPipelineRunJournal(filePath: string): PipelineRunJournalState {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  return withJournalStore(safeFilePath, () => readJournalFile(safeFilePath), 'read');
}

function readJournalFile(safeFilePath: string): PipelineRunJournalState {
  if (!safeExistsSync(safeFilePath))
    throw new Error(`[PIPELINE_JOURNAL] not found: ${safeFilePath}`);
  ensureRegularPipelineJournalFile(safeFilePath);
  let rows: Array<{ value: unknown; lineNumber: number }>;
  try {
    rows = readJsonLines(safeFilePath, {
      onMalformed: 'throw',
      map: (value, lineNumber) => ({ value, lineNumber }),
    });
  } catch {
    throw new Error('[PIPELINE_JOURNAL] corrupt JSONL journal; refusing to resume');
  }
  const events: PipelineRunJournalEvent[] = [];
  let previousSequence = 0;
  const catalog = pipelineJournalCatalog(safeFilePath);
  for (const { value: parsed, lineNumber } of rows) {
    const source = `${safeFilePath}:${lineNumber}`;
    const originalVersion =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Number(
            (parsed as Record<string, unknown>).version ?? (parsed as Record<string, unknown>).v
          )
        : Number.NaN;
    const migrated = migrateEvent(parsed);
    // Version 3 has a closed envelope. Validate the raw record before
    // migration so an unknown top-level key cannot be silently discarded by
    // the legacy normalizer.
    if (originalVersion === PIPELINE_RUN_JOURNAL_VERSION) {
      catalog.validate(parsed, source);
    }
    const event = catalog.validate(migrated, source);
    if (events.length > 0 && event.sequence <= previousSequence) {
      throw new Error('[PIPELINE_JOURNAL] non-monotonic event sequence; refusing to resume');
    }
    previousSequence = event.sequence;
    events.push(event);
  }
  if (events.length === 0) throw new Error('[PIPELINE_JOURNAL] empty journal; refusing to resume');
  // Only createPipelineRunJournal writes run_started, once, as the first event:
  // a duplicate or late one would silently replace the original run identity.
  if (events.some((event, index) => (event.event === 'run_started') !== (index === 0)))
    throw new Error(
      '[PIPELINE_JOURNAL] run_started must be the single first event; refusing to resume'
    );
  const runId = events[0].run_id;
  if (events.some((event) => event.run_id !== runId)) {
    throw new Error('[PIPELINE_JOURNAL] mixed run ids; refusing to resume');
  }
  for (const event of events) {
    // The kernel projector is intentionally tolerant for forward/unknown
    // worker events. Pipeline resume is stricter: a known lifecycle event with
    // a malformed payload must fail closed rather than silently dropping a
    // completed side effect.
    pipelineJournalKernel.validatePayload(`pipeline.${event.event}`, event.payload);
  }
  const projected = runInRestoreMode(() =>
    pipelineJournalKernel.project(
      events.map((event) => ({
        v: event.version,
        seq: event.sequence,
        ts: event.timestamp,
        op: `pipeline.${event.event}`,
        payload: event.payload,
      }))
    )
  );
  const projection = (projected.get('pipeline-run') || {
    completed_nodes: {},
  }) as PipelineJournalProjection;
  const state: PipelineRunJournalState = {
    run_id: runId,
    path: safeFilePath,
    events,
    completed_nodes: new Map(Object.entries(projection.completed_nodes)),
  };
  state.started = projection.started;
  state.suspended = projection.suspended;
  state.finished = projection.finished;
  if (!state.started) throw new Error('[PIPELINE_JOURNAL] missing run_started; refusing to resume');
  return state;
}

export function loadPipelineRunJournal(
  runId: string,
  missionId?: string,
  scope?: PipelineJournalScope
): PipelineRunJournalState {
  const candidates = scope
    ? [pipelineRunJournalPath(runId, missionId, scope)]
    : missionId
      ? [pipelineRunJournalPath(runId, missionId)]
      : candidateJournalPaths(runId);
  const found = candidates.find((candidate) =>
    withJournalStore(candidate, () => safeExistsSync(candidate), 'read')
  );
  if (!found) throw new Error(`[PIPELINE_JOURNAL] run not found: ${runId}`);
  return readPipelineRunJournal(found);
}

export function createPipelineRunJournal(
  runId: string,
  started: PipelineRunStartedPayload,
  missionId?: string,
  scope?: PipelineJournalScope
): PipelineRunJournalHandle {
  const id = normalizedSegment(runId);
  const filePath = pipelineRunJournalPath(id, missionId, scope);
  const dir = path.dirname(filePath);
  withJournalStore(filePath, () => {
    if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
    if (safeExistsSync(filePath)) {
      throw new Error(`[PIPELINE_JOURNAL] run already exists: ${id}`);
    }
  });
  let sequence = 0;
  const append = (event: PipelineRunEventType, payload: Record<string, unknown>) => {
    const envelope = appendPipelineJournalEvent(filePath, id, sequence + 1, event, payload);
    sequence = envelope.sequence;
    return envelope;
  };
  const identity = resolveIdentityContext();
  append('run_started', {
    ...started,
    execution_authority: {
      system_role: getRegisteredEnvText('SYSTEM_ROLE') || '',
      mission_role: identity.role === 'unknown' ? '' : (identity.role ?? ''),
      base_role: identity.baseRole === 'unknown' ? '' : identity.baseRole || '',
      scope: currentScopeEnvelope()?.identity ?? resolveScopeContext(),
      nhi_id: getRegisteredEnvText('KYBERION_NHI_ID') || '',
      agent_id: getRegisteredEnvText('KYBERION_AGENT_ID') || '',
      task_grants_path: getRegisteredEnvText('KYBERION_TASK_GRANTS_PATH') || '',
      ...(currentScopeEnvelope()
        ? { scope_policy: structuredClone(currentScopeEnvelope()!.policy) }
        : {}),
      ...capturePipelineResumePolicyEnvironment(),
    },
    input_path: path.relative(rootDir(), started.input_path) || started.input_path,
  });
  return {
    runId: id,
    path: filePath,
    append,
    state: () => readPipelineRunJournal(filePath),
  };
}

/** Open an existing journal for lifecycle appends after a process restart. */
export function openPipelineRunJournal(state: PipelineRunJournalState): PipelineRunJournalHandle {
  let sequence = state.events.reduce((max, event) => Math.max(max, event.sequence), 0);
  const append = (event: PipelineRunEventType, payload: Record<string, unknown>) => {
    const envelope = appendPipelineJournalEvent(
      state.path,
      state.run_id,
      sequence + 1,
      event,
      payload
    );
    sequence = envelope.sequence;
    return envelope;
  };
  return {
    runId: state.run_id,
    path: state.path,
    append,
    state: () => readPipelineRunJournal(state.path),
  };
}

export function newPipelineRunId(): string {
  return randomUUID();
}
