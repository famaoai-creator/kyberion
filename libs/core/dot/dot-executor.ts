import { inspectDotExecution } from './dot-executor-diagnostics.js';
import { dotItemWorkBindingMismatch } from './dot-executor-reports.js';
import { restoreDotWorkItemBody } from './dot-work-item.js';
import { dotAutonomyLevel } from './dot-autonomy.js';
import { assertOperationBinding } from './dot-lifecycle.js';
import { orderExecutorCharters, recordExecutorTurn } from './dot-executor-scheduling.js';
import { hasFirstJobDiagnosticProvenance } from '../surface/first-job-approval-proof.js';
import { loadApprovalRequest } from '../governance/approval-store-reader.js';
import { AUTONOMY_APPROVAL_CHANNEL } from '../governance/approval-decision-card.js';
import { assertBuiltinOnlyWorkerEventStream } from '../workforce/worker-event-stream.js';
import {
  findDotCharter,
  isFrontDeskDiagnosticDot,
  requireCurrentFrontDeskDiagnosticDot,
} from './dot-charter.js';
/**
 * Dot executor (DL-01) — closes the WorkItems a resident dot delegated.
 *
 * Dispatch turns an allowed proposal into a `ready` WorkItem; before this
 * module nothing ever picked those up, so `max_concurrent_delegations` filled
 * and the dot stalled. Per sweep, for each active dot whose budget scope is
 * not at the hard limit, the executor takes at most one item:
 *
 *   1. claim the oldest ready item addressed to the dot (`claimWorkItem`,
 *      actor `dot:<id>`, idempotency key = the action_ref, lease = the
 *      charter's wall-clock budget + 60 s, renewed during long turns);
 *   2. snapshot the dot's latest key-result values (`kr_snapshot`) and signal
 *      health (`signal_snapshot`) — the "before" of the DL-04 outcome check;
 *   3. route by `requested_execution_shape` (legacy `requested_work_shape` read for one release):
 *      - `pipeline` → runs only a `pipeline_ref` listed in
 *        `charter.authority.allowed_pipelines`, otherwise blocked;
 *      - `direct_reply` → one bounded goal or advisory delegated turn;
 *        advisory restrictions are requested, not uniformly enforced by providers;
 *      - `task_session` → only a configured work port; the live adapter currently
 *        blocks it because governed task tools are not available;
 *      - `mission` → blocked with guidance: the executor never starts missions;
 *   4. persist the result, then release the item (done; uncertain failures
 *      and other escalations are released `archived` so they stop holding a
 *      delegation slot, with the real status in `metadata.dot_executor`),
 *      append a {@link DotWorkResultRow}, record an audit-chain entry and wake
 *      the dot with a report-back inbox row (`payload.report_from = 'dot-executor'`).
 *
 * Bounds: every item races the charter wall-clock budget (an AbortSignal is
 * handed to the ports; a timeout quarantines the item and lease renewal stops), a
 * sweep stops starting new items after {@link DOT_EXECUTOR_SWEEP_BUDGET_MS},
 * a dot at its own daily token cap or its scope's hard budget limit is skipped,
 * and items whose context tenant differs from the executing charter's are
 * denied (audited) without a claim. Before each sweep the executor reaps dot
 * items stranded `in_progress` by a crashed executor (expired / absent lease).
 *
 * Tenant dots: result prose lives only in the tenant-scoped
 * `dotStatePath(...)/work-results.jsonl`; the shared WorkItem store, audit
 * chain and inbox get status and ids only.
 *
 * Domain module: the goal driver, delegated turn and pipeline engine arrive
 * as {@link DotExecutorPorts} (wired in `scripts/dot/dot_executor_step.ts`).
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { mintDotResultOutcomePermit } from './dot-result-origin.js';
import { dotResultCanonicalJson, dotResultScopeSchema } from './dot-result-records.js';
import {
  FRONT_DESK_RECEIPT_PIPELINE,
  prepareFrontDeskExecution,
  verifyFrontDeskExecution,
} from '../surface/front-desk-execution.js';
import type { FrontDeskArtifactVerification } from './dot-state-paths.js';
import { withExecutionContextAsync } from '../authority.js';
import {
  dotStandingLineage,
  isDotStandingBindingRefusal,
  isDotStandingItem,
} from './dot-standing-binding.js';
import { createLogger } from '../logger.js';
import { withUsageAttribution } from '../finance/usage-accounting.js';
import {
  claimWorkItem,
  getWorkItem,
  listActiveWorkLeases,
  listWorkItems,
  reapExpiredWorkLeases,
  releaseWorkItem,
  renewWorkItemLease,
  updateWorkItem,
  WorkCoordinationError,
  type ReapWorkLeasesResult,
} from '../workforce/work-coordination.js';
import type { WorkItem, WorkItemStatus } from '../workforce/work-coordination-types.js';
import { assertProjectWorkCapacity } from '../workforce/project-work-capacity.js';
import { assertVerifiedWorkDependenciesReady } from '../workforce/work-dependency-evidence.js';
import { dotBudgetThrottle } from './dot-budget.js';
import { assertDotAccountabilityCharter } from './dot-authority.js';
export { assertDotAccountabilityCharter } from './dot-authority.js';
import { recordAutonomyExecution } from '../governance/autonomy-action-state.js';
import type { DotCharter, LoadedDotCharter } from './dot-charter.js';
import type { DotTaskSessionToolSummary } from './dot-task-session-tools.js';
import type { DotStatusSection } from './dot-extensions.js';
import { DOT_TASK_SESSION_UNAVAILABLE_GUIDANCE, type DotExecutionShape } from './dot-proposals.js';
import { requestedExecutionShape } from './dot-requested-shape.js';
import {
  dotRoutingDecision,
  dotRoutingRefusal,
  isDotExecutionShape,
} from './dot-routing-decision.js';
import {
  dotDailyTokenCapReached,
  recordDotTokenUsage,
  type DotWakeLoopOptions,
  type DotWakeLoopResult,
} from './dot-runtime.js';
import { DOT_WORK_RESULTS_FILE, dotStatePath, type DotWorkResultRow } from './dot-state-paths.js';
import {
  activeTerminalResult,
  executorObjective,
  actorOf,
  addressedTo,
  appendWorkResult,
  ordinaryResultPermission,
  attemptsSinceRelease,
  bounded,
  dotItemTenantMismatch,
  dotItemScopeMismatch,
  dotItemAuthorityMismatch,
  dotItemWithAdmissionProof,
  enqueueExecutorReport,
  hasUncertainAttempt,
  meta,
  nowOf,
  operatorVerification,
  readDotKrSnapshot,
  readDotSignalSnapshot,
  readDotWorkResults,
  reconcileExecutorReports,
  recordAudit,
  resultMatchesAttempt,
  terminalWorkResults,
  type DotExecutorDeps,
} from './dot-executor-reports.js';
import { applyApprovedDotReleases } from './dot-executor-release.js';

export {
  DOT_WORK_RESULT_SUMMARY_MAX,
  DOT_WORK_RESULTS_PROMPT_LIMIT,
  dotItemTenantMismatch,
  dotWorkResultsPromptLines,
  dotWorkResultsPromptSection,
  readDotKrSnapshot,
  readDotSignalSnapshot,
  isTerminalWorkResult,
  readDotWorkResults,
  type DotExecutorDeps,
  type DotOperatorVerification,
} from './dot-executor-reports.js';
export {
  applyApprovedDotReleases,
  DOT_OPERATOR_RELEASE_OPERATION,
  DOT_RELEASE_ACTION_ID,
  DOT_RELEASE_CORRELATION_PREFIX,
  DOT_RELEASE_EXPIRY_MINUTES,
  requestDotWorkItemRelease,
  type DotReleaseApprovalPorts,
  type DotReleaseRequestResult,
  type RequestDotWorkItemReleaseDeps,
  type RequestDotWorkItemReleaseInput,
} from './dot-executor-release.js';

/** The shape a dot WorkItem requests (non-empty string), from either metadata key. */
function requestedShape(item: WorkItem): string | undefined {
  const value = requestedExecutionShape(item.metadata);
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const logger = createLogger('dot-executor');

/** Wall-clock bound when the charter declares none (same as a delegated wake). */
export const DOT_EXECUTOR_DEFAULT_WALL_CLOCK_MS = 15 * 60 * 1000;
/** Lease slack beyond the wall-clock budget. */
export const DOT_EXECUTOR_LEASE_SLACK_MS = 60 * 1000;
/** Legacy stranded claims are parked by the coordination reaper at this limit. */
export const DOT_EXECUTOR_MAX_ATTEMPTS = 3;
/** A sweep starts no new item once this much wall-clock time has elapsed (wakes must not starve). */
export const DOT_EXECUTOR_SWEEP_BUDGET_MS = 2 * 60 * 1000;
/** WorkItem status an escalated item is released to: terminal, so it frees the delegation slot. */
export const DOT_EXECUTOR_ESCALATED_STATUS: WorkItemStatus = 'archived';
/** Legacy name denotes the requested behavior, not a provider-wide sandbox guarantee. */
export const DOT_EXECUTOR_READ_ONLY_PREFIX = 'advisory result, effects are unverified: ';
export const DOT_EXECUTOR_CROSS_TENANT_DENIAL =
  'denied: the WorkItem context tenant differs from the executing charter tenant — not claimed';
export const DOT_EXECUTOR_MISSION_GUIDANCE =
  'mission-shaped work needs `mission_controller start` by an operator — the dot executor never starts missions; re-propose as a pipeline from your allowed_pipelines or an advisory direct_reply, or ask the operator to start a mission';
export const DOT_EXECUTOR_TASK_SESSION_GUIDANCE = DOT_TASK_SESSION_UNAVAILABLE_GUIDANCE;
export const DOT_EXECUTOR_MISSING_SHAPE_GUIDANCE =
  'WorkItem has no requested_execution_shape — the dot re-proposes with a shape its charter allows';

export type DotGoalMode = 'tool' | 'delegated' | { unavailable: string };

/**
 * Thrown by a port when it failed before it could cause any effect (no backend
 * resolved, pipeline missing or invalid, goal driver threw before its first
 * model call). The executor treats it as a retryable failure, not a quarantine.
 */
export class DotExecutorPreEffectError extends Error {
  readonly preEffect = true;
  /** False for a deterministic refusal that a retry cannot change. */
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = 'DotExecutorPreEffectError';
    this.retryable = options.retryable ?? true;
  }
}

/** Duck-typed so a second module instance (src vs dist) still classifies it. */
export function isDotExecutorPreEffectError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { preEffect?: unknown }).preEffect === true
  );
}

/** Policy, capability and journal-creation refusals repeat identically on every attempt. */
const DETERMINISTIC_PRE_EFFECT =
  /\[POLICY_VIOLATION\]|\[RESOURCE_SCOPE_[A-Z_]+\]|\[PIPELINE_JOURNAL\] run journal cannot be created/u;

/** A pre-effect failure that must escalate on its first attempt instead of retrying. */
export function isDotExecutorPreEffectNonRetryable(error: unknown): boolean {
  if (!isDotExecutorPreEffectError(error)) return false;
  if ((error as { retryable?: unknown }).retryable === false) return true;
  return DETERMINISTIC_PRE_EFFECT.test(error instanceof Error ? error.message : String(error));
}

/**
 * Thrown when the executor's own attempt lost its claim (lease or attempt no
 * longer current). The executor no longer owns the item, so it writes no
 * result, receipt or release; the current owner and lease recovery decide.
 */
export class DotExecutorStaleAttemptError extends Error {
  readonly staleAttempt = true;
  constructor(message: string) {
    super(message);
    this.name = 'DotExecutorStaleAttemptError';
  }
}

export function isDotExecutorStaleAttemptError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    (error as { staleAttempt?: unknown }).staleAttempt === true
  );
}

/**
 * Execution ports. Each receives an AbortSignal that fires when the charter's
 * wall-clock budget runs out; the executor stops waiting at that moment either
 * way. A timeout is quarantined because signalling abort does not prove the
 * port stopped or that it produced no effects.
 */
export interface DotGoalTurnContext {
  item: WorkItem;
  executionShape: 'direct_reply' | 'task_session';
  assertCurrent: () => void;
}

export interface DotExecutorPorts {
  /** A production adapter without governed work tools must declare this limitation. */
  taskSessionUnavailable?: string;
  /** Bounded goal-driven loop under the charter role (live tool backend). */
  runGoalTurn(
    o: DotWakeLoopOptions,
    signal?: AbortSignal,
    context?: DotGoalTurnContext
  ): Promise<
    DotWakeLoopResult & {
      finalText?: string;
      taskToolSummary?: DotTaskSessionToolSummary;
    }
  >;
  /** One advisory delegated turn, bounded by `timeoutMs`; no uniform no-effect guarantee. */
  delegateText(prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<string>;
  /** Run an allowed pipeline in-process. */
  runPipeline(
    ref: string,
    ctx: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{
    status: 'succeeded' | 'failed' | 'suspended';
    summary: string;
    executedSteps?: number;
    runId?: string;
    approvalRequestId?: string;
    storageChannel?: string;
  }>;
  /**
   * How conversational work runs for this charter now; defaults to `tool`.
   * `unavailable` leaves the item unclaimed for a later sweep.
   */
  goalMode?(c: DotCharter): DotGoalMode;
}

export type DotExecutorPortsInput = DotExecutorPorts | ((c: DotCharter) => DotExecutorPorts);

function wallClockMs(c: DotCharter): number {
  return c.goal.budget?.wall_clock_ms_per_wake ?? DOT_EXECUTOR_DEFAULT_WALL_CLOCK_MS;
}

/** True when this charter's executor works the item (its own, or handed to it). */
export function listClaimableDotWorkItems(c: DotCharter, deps: DotExecutorDeps = {}): WorkItem[] {
  const items = deps.listItems ? deps.listItems() : listWorkItems({ status: ['ready'] });
  const terminal = terminalWorkResults(c, deps);
  return items
    .filter(
      (item) =>
        item.status === 'ready' &&
        !isDotStandingItem(item) &&
        !item.metadata?.continuous_work &&
        !(requestedShape(item) === 'mission' && item.metadata?.mandate_ref) &&
        !item.lease_id &&
        addressedTo(c, item) &&
        !activeTerminalResult(terminal, item) &&
        !hasUncertainAttempt(item)
    )
    .sort((a, b) =>
      a.created_at !== b.created_at
        ? a.created_at < b.created_at
          ? -1
          : 1
        : a.item_id < b.item_id
          ? -1
          : a.item_id > b.item_id
            ? 1
            : 0
    );
}

function executorSystemPrompt(c: DotCharter, readOnly: boolean): string {
  return [
    `You are the executor for resident dot "${c.dot_id}" (actor id ${actorOf(c)}), completing ONE delegated WorkItem under role ${c.authority.authority_role}.`,
    `Dot purpose: ${c.purpose}`,
    'Stay inside the role write scopes. Never start a mission, create WorkItems, edit dot charters, or touch another tenant.',
    readOnly
      ? 'You run read-only: investigate and answer; describe concrete changes instead of making them — the dot re-proposes any effect.'
      : 'Use your governed task tools (dot_read_scoped_file, dot_search_knowledge, dot_write_scoped_deliverable, dot_cite_knowledge_used) within scope to complete the work, write any deliverable, cite used knowledge, then mark the goal complete (or blocked with the reason).',
    'End with a short plain-text report: what you did, what changed, and anything left open.',
  ].join('\n');
}

interface Outcome {
  awaitingApproval?: { runId: string; approvalRequestId: string; storageChannel: string };
  executedSteps?: number;
  front_desk_verification?: FrontDeskArtifactVerification;
  mode: DotWorkResultRow['mode'];
  status: 'done' | 'blocked' | 'failed';
  summary: string;
  tokens?: number;
  reason_code?: DotWorkResultRow['reason_code'];
  /** Deterministic pre-effect refusal: escalate without retrying. */
  nonRetryable?: boolean;
  /** This executor no longer owns the attempt: persist nothing. */
  stale?: boolean;
}

async function routeItem(
  c: DotCharter,
  item: WorkItem,
  ports: DotExecutorPorts,
  goalMode: DotGoalMode,
  signal: AbortSignal,
  accountingId: string,
  deps: DotExecutorDeps
): Promise<Outcome> {
  const shape = requestedShape(item) as DotExecutionShape | undefined;
  if (!shape) {
    return { mode: 'escalated', status: 'blocked', summary: DOT_EXECUTOR_MISSING_SHAPE_GUIDANCE };
  }
  // Route on the dot's RoutingDecision for its charter-bounded shape, never the bare shape.
  if (isDotExecutionShape(shape)) {
    const refusal = dotRoutingRefusal(shape, dotRoutingDecision(shape));
    if (refusal) return { mode: 'escalated', status: 'blocked', summary: refusal };
  }
  if (shape === 'mission') {
    return { mode: 'escalated', status: 'blocked', summary: DOT_EXECUTOR_MISSION_GUIDANCE };
  }
  if (shape === 'pipeline') {
    const ref = meta(item, 'pipeline_ref');
    const allowed = c.authority.allowed_pipelines ?? [];
    if (!ref || !allowed.includes(ref)) {
      return {
        mode: 'escalated',
        status: 'blocked',
        summary: ref
          ? `pipeline '${ref}' is not in charter authority.allowed_pipelines — the operator must add it to the charter, or the dot re-proposes another shape`
          : 'pipeline-shaped work without pipeline_ref — the dot must re-propose with pipeline_ref',
      };
    }
    let prepared: ReturnType<typeof prepareFrontDeskExecution> | undefined;
    if (item.metadata?.front_desk_execution || ref === FRONT_DESK_RECEIPT_PIPELINE) {
      try {
        prepared = prepareFrontDeskExecution(
          c.runtime.execution_mode !== undefined
            ? requireCurrentFrontDeskDiagnosticDot(c, deps.rootDir)
            : c,
          item,
          deps
        );
      } catch (error) {
        return {
          mode: 'escalated',
          status: 'blocked',
          summary: `front-desk execution refused before effects: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const result = await ports.runPipeline(
      ref,
      {
        dot_id: c.dot_id,
        actor_id: actorOf(c),
        work_item_id: item.item_id,
        attempt_id: item.current_attempt_id,
        lease_id: item.lease_id,
        ...(prepared
          ? {
              front_desk_output_path: prepared.outputPath,
              front_desk_artifact_content: prepared.expectedContent,
            }
          : {}),
        action_ref: meta(item, 'action_ref'),
        ...(c.scope.tenant_slug ? { tenant_slug: c.scope.tenant_slug } : {}),
        ...(c.scope.organization_id ? { organization_id: c.scope.organization_id } : {}),
        ...(meta(item, 'target') ? { target: meta(item, 'target') } : {}),
        ...(meta(item, 'intent') ? { intent: meta(item, 'intent') } : {}),
      },
      signal
    );
    if (result.status === 'suspended') {
      if (!result.runId || !result.approvalRequestId || !result.storageChannel)
        throw new Error('Suspended pipeline has no durable approval/run binding');
      return {
        mode: 'pipeline',
        status: 'blocked',
        summary: result.summary,
        awaitingApproval: {
          runId: result.runId,
          approvalRequestId: result.approvalRequestId,
          storageChannel: result.storageChannel,
        },
      };
    }
    if (item.metadata?.information_asset_work) {
      const current = getWorkItem(item.item_id, { rootDir: deps.rootDir });
      const proof = current?.metadata?.information_asset_outcome as
        { status?: string; summary?: string; evidence_sha256?: string } | undefined;
      if (proof?.status !== 'completed' || !proof.evidence_sha256) {
        return {
          mode: 'pipeline',
          status: proof?.status === 'unknown_effect' || !proof ? 'failed' : 'blocked',
          summary: proof?.summary ?? 'Information work has no verified completion evidence',
        };
      }
    }
    // The pipeline may outlive the executor deadline. Never publish a new
    // deliverable after quarantine, or under a request revoked while it ran.
    if (prepared && result.status === 'succeeded') {
      if (signal.aborted)
        throw new Error('diagnostic execution deadline passed before publication');
      prepared = prepareFrontDeskExecution(
        c.runtime.execution_mode !== undefined
          ? requireCurrentFrontDeskDiagnosticDot(c, deps.rootDir)
          : c,
        item,
        deps
      );
    }
    const verified =
      prepared && result.status === 'succeeded' ? verifyFrontDeskExecution(prepared) : undefined;
    return {
      ...(verified ? { front_desk_verification: verified } : {}),
      executedSteps: result.executedSteps,
      mode: 'pipeline',
      status: result.status === 'succeeded' ? 'done' : 'failed',
      summary: `pipeline ${ref} ${result.status}: ${result.summary}`,
    };
  }
  if (shape !== 'task_session' && shape !== 'direct_reply') {
    return {
      mode: 'escalated',
      status: 'blocked',
      summary: `unknown requested_execution_shape '${shape}'`,
    };
  }
  if (shape === 'task_session' && (ports.taskSessionUnavailable || goalMode === 'delegated')) {
    return {
      mode: 'escalated',
      status: 'blocked',
      summary: ports.taskSessionUnavailable ?? DOT_EXECUTOR_TASK_SESSION_GUIDANCE,
      reason_code: 'capability_unavailable',
    };
  }
  const budget = c.goal.budget;
  // Only these branches return usage to the dot token ledger. Pipeline usage
  // remains provider-metered, so tagging it as dot-owned would hide its tokens.
  const withDotUsage = <T>(fn: () => Promise<T>): Promise<T> =>
    withUsageAttribution({ actor_id: actorOf(c), scope: c.scope, accounting_id: accountingId }, fn);
  if (goalMode === 'delegated') {
    const prompt = `${executorSystemPrompt(c, true)}\n\n${executorObjective(item)}`;
    const text = await withDotUsage(() => ports.delegateText(prompt, wallClockMs(c), signal));
    return {
      mode: 'delegated',
      status: 'done',
      summary: `${DOT_EXECUTOR_READ_ONLY_PREFIX}${text}`,
      tokens: Math.ceil((prompt.length + text.length) / 3),
    };
  }
  const assertTaskTurnCurrent = () => {
    signal.throwIfAborted();
    if (!deps.claim && !deps.listItems) {
      const current = getWorkItem(item.item_id);
      if (
        !current ||
        !item.current_attempt_id ||
        current.current_attempt_id !== item.current_attempt_id ||
        !item.lease_id ||
        current.lease_id !== item.lease_id ||
        current.status !== 'in_progress'
      ) {
        throw new DotExecutorStaleAttemptError(
          `dot task_session attempt for ${item.item_id} is no longer current`
        );
      }
      const leaseLive = listActiveWorkLeases().some(
        (lease) => lease.lease_id === item.lease_id && lease.item_id === item.item_id
      );
      if (!leaseLive) {
        throw new DotExecutorStaleAttemptError(
          `dot task_session lease for ${item.item_id} is expired or inactive`
        );
      }
    }
  };
  const result = await withDotUsage(() =>
    ports.runGoalTurn(
      {
        objective: executorObjective(item),
        goalId: `dot-exec-${item.item_id}`,
        systemPrompt: executorSystemPrompt(c, shape === 'direct_reply'),
        toolRole: c.authority.authority_role,
        ...(budget?.max_turns_per_wake !== undefined
          ? { maxTurns: budget.max_turns_per_wake }
          : {}),
        budget: {
          wallClockBudgetMs: wallClockMs(c),
          ...(budget?.max_turns_per_wake !== undefined
            ? { turnBudget: budget.max_turns_per_wake }
            : {}),
        },
      },
      signal,
      {
        item,
        executionShape: shape,
        assertCurrent: assertTaskTurnCurrent,
      }
    )
  );
  const report = result.finalText?.trim();
  const state = result.finalState ?? 'paused';
  const status: Outcome['status'] =
    state === 'complete' ? 'done' : state === 'blocked' ? 'blocked' : 'failed';
  const toolSummary = result.taskToolSummary;
  const toolSuffix =
    shape === 'task_session' &&
    toolSummary &&
    (toolSummary.deliverables.length > 0 || toolSummary.citedKnowledgePaths.length > 0)
      ? c.scope.tier === 'public' && toolSummary.deliverables.length > 0
        ? ` [deliverables: ${toolSummary.deliverables.map((d) => d.path).join(', ')}; cited: ${toolSummary.citedKnowledgePaths.length}]`
        : ` [deliverables: ${toolSummary.deliverables.length}; cited: ${toolSummary.citedKnowledgePaths.length}]`
      : '';
  return {
    mode: 'goal_turn',
    status,
    summary:
      (shape === 'direct_reply' ? DOT_EXECUTOR_READ_ONLY_PREFIX : '') +
      (report ||
        (status === 'done'
          ? `goal complete in ${result.turnsRun} turn(s)`
          : `goal ${state} after ${result.turnsRun} turn(s)`)) +
      toolSuffix,
    tokens: result.goal.budgetStats?.tokensUsed,
  };
}

function skippedRow(
  c: DotCharter,
  item: WorkItem,
  startedAt: string,
  reason: string,
  deps: DotExecutorDeps
): DotWorkResultRow {
  return {
    dot_id: c.dot_id,
    work_item_id: item.item_id,
    action_ref: meta(item, 'action_ref') ?? item.item_id,
    mode: 'escalated',
    status: 'skipped',
    summary: bounded(reason),
    started_at: startedAt,
    completed_at: nowOf(deps).toISOString(),
  };
}

/** Items already audited as cross-tenant denials in this process (audit once, not every sweep). */
const deniedAudited = new Set<string>();

/**
 * Tenant re-check before any claim (handed-off items included): deny and
 * audit once when the item belongs to another tenant scope. The audit carries
 * only whether the item was tenant-bound — never the other tenant's slug.
 */
function denyCrossTenantItem(c: DotCharter, item: WorkItem, deps: DotExecutorDeps): boolean {
  if (!dotItemTenantMismatch(c, item)) return false;
  const key = `${c.dot_id}\u0000${item.item_id}`;
  if (!deniedAudited.has(key)) {
    deniedAudited.add(key);
    recordAudit(
      c,
      'denied',
      {
        work_item_id: item.item_id,
        action_ref: meta(item, 'action_ref') ?? item.item_id,
        reason: 'cross_tenant_work_item',
        item_tenant_bound: Boolean(item.context?.tenant_slug),
      },
      deps
    );
    logger.warn(
      `cross-tenant WorkItem refused for ${c.dot_id} — ${item.item_id} is scoped to a different tenant than the charter | next: the item stays unclaimed; an operator re-addresses or cancels it | evidence: ${item.item_id}`
    );
  }
  return true;
}

/** Test hook: forget which cross-tenant denials were already audited. */
export function resetDotExecutorDenialAuditForTests(): void {
  deniedAudited.clear();
}

/**
 * Claim, run and close one WorkItem for this dot. Returns a `skipped` row
 * (not persisted) when the item could not be claimed or no backend can run it.
 */
function hasDiagnosticWorkProvenance(item: WorkItem): boolean {
  const binding = item.metadata?.front_desk_execution;
  if (hasFirstJobDiagnosticProvenance(binding)) return true;
  const approvalId = meta(item, 'approval_request_id');
  return Boolean(
    approvalId &&
    hasFirstJobDiagnosticProvenance(
      binding,
      loadApprovalRequest(AUTONOMY_APPROVAL_CHANNEL, approvalId)
    )
  );
}

/** Diagnostic-only preflight; a mode marker never authorizes queued generic work. */
function diagnosticWorkRefusal(
  c: DotCharter,
  item: WorkItem,
  deps: DotExecutorDeps
): string | undefined {
  if (
    c.runtime.execution_mode === undefined &&
    findDotCharter(c.dot_id, deps.rootDir)?.charter.runtime.execution_mode === undefined &&
    !hasDiagnosticWorkProvenance(item)
  )
    return undefined;
  try {
    isFrontDeskDiagnosticDot(c);
    if (
      requestedShape(item) !== 'pipeline' ||
      meta(item, 'pipeline_ref') !== FRONT_DESK_RECEIPT_PIPELINE ||
      !item.metadata?.front_desk_execution
    )
      throw new Error('only a bound front-desk receipt pipeline WorkItem is supported');
    // Re-read persisted configuration on every attempt, including recovery. A
    // removed/revised charter cannot lend its stale snapshot to an old item.
    const current = requireCurrentFrontDeskDiagnosticDot(c, deps.rootDir);
    prepareFrontDeskExecution(current, item, deps);
    return undefined;
  } catch (error) {
    return (
      'diagnostic execution refused before effects: ' +
      (error instanceof Error ? error.message : String(error))
    );
  }
}

export async function executeDotWorkItem(
  c: DotCharter,
  item: WorkItem,
  ports: DotExecutorPorts,
  deps: DotExecutorDeps = {},
  standingSignal?: AbortSignal
): Promise<DotWorkResultRow> {
  standingSignal?.throwIfAborted();
  item = dotItemWithAdmissionProof(item, deps);
  const startedAt = nowOf(deps).toISOString();
  const actionRef = meta(item, 'action_ref') ?? item.item_id;
  try {
    assertDotAccountabilityCharter(c, deps);
  } catch (error) {
    recordAudit(
      c,
      'denied',
      { work_item_id: item.item_id, action_ref: actionRef, reason: String(error) },
      deps
    );
    return skippedRow(
      c,
      item,
      startedAt,
      `accountability authority refused: ${String(error)}`,
      deps
    );
  }
  const actor = actorOf(c);
  if (item.metadata?.continuous_work) {
    return skippedRow(
      c,
      item,
      startedAt,
      'Managed continuous work requires the governed owner surface',
      deps
    );
  }
  if (dotItemWorkBindingMismatch(c, item)) {
    return skippedRow(
      c,
      item,
      startedAt,
      'operation responsibility binding changed; automatic execution refused',
      deps
    );
  }
  if (c.work_binding) {
    try {
      assertOperationBinding(c, { rootDir: deps.rootDir });
    } catch {
      return skippedRow(
        c,
        item,
        startedAt,
        'operation binding parent is unavailable; automatic execution refused',
        deps
      );
    }
  }
  if (denyCrossTenantItem(c, item, deps)) {
    return skippedRow(c, item, startedAt, DOT_EXECUTOR_CROSS_TENANT_DENIAL, deps);
  }
  if (dotItemScopeMismatch(c, item) || dotItemAuthorityMismatch(c, item)) {
    return skippedRow(
      c,
      item,
      startedAt,
      'admitted tier, owner, organization, project or executor role differs or is unknown; reconcile the original WorkItem before resuming',
      deps
    );
  }
  try {
    if (c.status !== 'active' || dotAutonomyLevel(c, deps) === 'L0') {
      return skippedRow(
        c,
        item,
        startedAt,
        'current charter is inactive or L0 shadow; work remains unclaimed',
        deps
      );
    }
  } catch (error) {
    return skippedRow(
      c,
      item,
      startedAt,
      `current autonomy evidence unavailable: ${String(error)}`,
      deps
    );
  }
  if (activeTerminalResult(terminalWorkResults(c, deps), item) || hasUncertainAttempt(item)) {
    return skippedRow(
      c,
      item,
      startedAt,
      'terminal or uncertain execution evidence exists — automatic replay refused',
      deps
    );
  }
  try {
    item = restoreDotWorkItemBody(c, item, deps.rootDir);
  } catch {
    return skippedRow(
      c,
      item,
      startedAt,
      'original private execution evidence is missing or changed; reconcile the scoped action before resuming',
      deps
    );
  }
  const diagnosticRefusal = diagnosticWorkRefusal(c, item, deps);
  const shape = requestedShape(item);
  // A task_session the ports cannot run is closed as blocked without probing a backend.
  const conversational =
    !diagnosticRefusal &&
    (shape === 'direct_reply' || (shape === 'task_session' && !ports.taskSessionUnavailable));
  const goalMode: DotGoalMode = conversational ? (ports.goalMode?.(c) ?? 'tool') : 'tool';
  if (typeof goalMode === 'object') {
    return skippedRow(c, item, startedAt, `no backend: ${goalMode.unavailable}`, deps);
  }
  const krSnapshot = readDotKrSnapshot(c, deps);
  const signalSnapshot = readDotSignalSnapshot(c, deps);
  const ttlMs = wallClockMs(c) + DOT_EXECUTOR_LEASE_SLACK_MS;
  let claimed: ReturnType<typeof claimWorkItem>;
  try {
    claimed = (deps.claim ?? claimWorkItem)({
      itemId: item.item_id,
      actorPeerId: actor,
      purpose: 'dot executor',
      ttlMs,
      idempotencyKey: actionRef,
      requireNewLease: true,
      expectedVersion: item.version,
      metadata: { dot_id: c.dot_id, action_ref: actionRef },
    });
  } catch (error) {
    return skippedRow(
      c,
      item,
      startedAt,
      `claim failed: ${error instanceof Error ? error.message : String(error)}`,
      deps
    );
  }
  const { lease } = claimed;
  // Capture before the port runs: later pause/revision does not erase an already observed outcome.
  const resultCharter: DotCharter =
    c.scope.tier === 'confidential' ? JSON.parse(dotResultCanonicalJson(c)) : c;
  const accountingId = claimed.item.current_attempt_id ?? randomUUID();
  const clock = deps.clock ?? Date.now;
  const budgetMs = wallClockMs(c);
  const deadlineAt = clock() + budgetMs;
  const failedMode: Outcome['mode'] =
    shape === 'pipeline' ? 'pipeline' : goalMode === 'delegated' ? 'delegated' : 'goal_turn';
  const controller = new AbortController();
  let eligibilityInterrupted = false;
  let stopTurn!: (summary: string, eligibility?: boolean) => void;
  const interruption = new Promise<Outcome>((resolve) => {
    stopTurn = (summary, eligibility = false) => {
      if (controller.signal.aborted) return;
      eligibilityInterrupted = eligibility;
      // Settle before abort listeners can reject the port promise.
      resolve({ mode: failedMode, status: 'blocked', summary });
      controller.abort(new Error(summary));
    };
  });
  const deadlineTimer = setTimeout(() => {
    stopTurn(
      `exceeded wall_clock budget ${budgetMs}ms — outcome uncertain; quarantined, do not retry until an operator verifies effects (abort was requested, not confirmed)`
    );
  }, budgetMs);
  const stopForEligibility = (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    stopTurn(`${reason} — outcome uncertain; verify effects before retrying`, true);
  };
  const checkDependencies = (checkProjectCapacity = false) => {
    if (controller.signal.aborted) return;
    try {
      const current = getWorkItem(claimed.item.item_id);
      if (!current || current.lease_id !== lease.lease_id || current.status !== 'in_progress') {
        throw new Error('WorkItem lease changed during Dot execution');
      }
      assertVerifiedWorkDependenciesReady(current, getWorkItem);
      if (checkProjectCapacity)
        assertProjectWorkCapacity(
          current,
          listWorkItems,
          listActiveWorkLeases,
          undefined,
          'complete'
        );
    } catch (error) {
      stopForEligibility(error);
    }
  };
  const monitorDependencies = !deps.claim;
  const dependencyTimer = monitorDependencies ? setInterval(checkDependencies, 1_000) : undefined;
  dependencyTimer?.unref?.();
  const renewEvery = deps.renewIntervalMs ?? Math.max(30_000, Math.floor(ttlMs / 3));
  const renewTimer = setInterval(() => {
    // Past the deadline the item is being abandoned: let the lease lapse.
    if (clock() >= deadlineAt) {
      clearInterval(renewTimer);
      return;
    }
    try {
      (deps.renew ?? renewWorkItemLease)({ leaseId: lease.lease_id, ttlMs, actorPeerId: actor });
    } catch (error) {
      if (
        error instanceof WorkCoordinationError &&
        (typeof error.details.blocked_predecessor_item_id === 'string' ||
          typeof error.details.project_work_constraint === 'string')
      ) {
        stopForEligibility(error);
        return;
      }
      logger.warn(
        `lease renewal failed for ${item.item_id} — ${error instanceof Error ? error.message : String(error)} | next: the turn continues; release may conflict if the lease lapsed | evidence: ${lease.lease_id}`
      );
    }
  }, renewEvery);
  renewTimer.unref?.();

  let outcome: Outcome;
  const stopForStandingClaim = () => {
    stopTurn('standing Dot claim lost — outcome uncertain; verify effects before retrying');
  };
  try {
    standingSignal?.addEventListener('abort', stopForStandingClaim, { once: true });
    if (standingSignal?.aborted) stopForStandingClaim();
    if (monitorDependencies) checkDependencies();
    outcome = await Promise.race([
      interruption,
      (controller.signal.aborted
        ? interruption
        : diagnosticRefusal
          ? Promise.resolve<Outcome>({
              mode: 'escalated',
              status: 'blocked',
              summary: diagnosticRefusal,
            })
          : routeItem(
              c,
              {
                ...claimed.item,
                title: item.title,
                description: item.description,
                metadata: { ...claimed.item.metadata, ...item.metadata },
              },
              ports,
              goalMode,
              controller.signal,
              accountingId,
              deps
            )
      ).catch((error): Outcome => ({
        mode: failedMode,
        status: 'failed',
        summary: error instanceof Error ? error.message : String(error),
        ...(isDotExecutorPreEffectError(error)
          ? { reason_code: 'pre_effect_failure' as const }
          : {}),
        ...(isDotExecutorPreEffectNonRetryable(error) ? { nonRetryable: true } : {}),
        ...(isDotExecutorStaleAttemptError(error) ? { stale: true } : {}),
      })),
    ]);
    if (outcome.status === 'done' && monitorDependencies) {
      checkDependencies(true);
      if (eligibilityInterrupted) outcome = await interruption;
    }
  } finally {
    standingSignal?.removeEventListener('abort', stopForStandingClaim);
    clearTimeout(deadlineTimer);
    clearInterval(renewTimer);
    clearInterval(dependencyTimer);
  }

  if (outcome.stale) {
    // Another owner (or lease recovery) holds this item now: a result row,
    // receipt or release from this executor would contradict it.
    logger.warn(
      `executor attempt for ${item.item_id} is no longer current — ${outcome.summary} | next: nothing is recorded by this executor; the current owner or lease recovery settles the item | evidence: ${lease.lease_id}`
    );
    return skippedRow(c, item, startedAt, `stale attempt: ${outcome.summary}`, deps);
  }
  const preEffect = outcome.status === 'failed' && outcome.reason_code === 'pre_effect_failure';
  // A pre-effect failure goes back to `ready` until the attempt bound; then it
  // ends as an escalated failure — never as an uncertain quarantine. A
  // deterministic refusal escalates at once: a retry would only repeat it.
  const retryable =
    preEffect &&
    !outcome.nonRetryable &&
    attemptsSinceRelease(claimed.item) < DOT_EXECUTOR_MAX_ATTEMPTS;
  if (preEffect && !retryable) {
    outcome = {
      ...outcome,
      mode: 'escalated',
      summary: `failed before any effect in ${attemptsSinceRelease(claimed.item)} attempt(s) — ${outcome.summary}; fix the cause, then re-propose`,
    };
  } else if (outcome.status === 'failed' && !preEffect) {
    outcome = {
      ...outcome,
      status: 'blocked',
      summary: `outcome uncertain; quarantined because partial effects cannot be ruled out — ${outcome.summary}; an operator must verify effects before retrying`,
    };
  }

  // Escalations end terminal (archived) so they stop holding a delegation slot;
  // the real status lives in metadata.dot_executor, the result row and the report.
  const escalated = outcome.status !== 'done' && !retryable && !outcome.awaitingApproval;
  const nextStatus: WorkItemStatus =
    outcome.status === 'done'
      ? 'done'
      : outcome.awaitingApproval || eligibilityInterrupted
        ? 'blocked'
        : retryable
          ? 'ready'
          : DOT_EXECUTOR_ESCALATED_STATUS;
  const summary = bounded(outcome.summary);
  const tenantBound = c.scope.tier !== 'public' || Boolean(c.scope.tenant_slug);
  const completedAt = nowOf(deps).toISOString();
  const row: DotWorkResultRow = {
    dot_id: c.dot_id,
    work_item_id: item.item_id,
    action_ref: actionRef,
    ...(claimed.item.current_attempt_id ? { attempt_id: claimed.item.current_attempt_id } : {}),
    ...(outcome.awaitingApproval
      ? {
          awaiting_approval: true,
          pipeline_run_id: outcome.awaitingApproval.runId,
          approval_request_id: outcome.awaitingApproval.approvalRequestId,
          storage_channel: outcome.awaitingApproval.storageChannel,
        }
      : {}),
    mode: outcome.mode,
    status: outcome.status,
    summary,
    ...(outcome.front_desk_verification
      ? { front_desk_verification: outcome.front_desk_verification }
      : {}),
    started_at: startedAt,
    completed_at: completedAt,
    report_to_dot_id: meta(item, 'dot_id') ?? c.dot_id,
    ...(outcome.tokens !== undefined && outcome.tokens > 0 ? { tokens_used: outcome.tokens } : {}),
    ...(outcome.reason_code ? { reason_code: outcome.reason_code } : {}),
    ...(krSnapshot ? { kr_snapshot: krSnapshot } : {}),
    ...(signalSnapshot ? { signal_snapshot: signalSnapshot } : {}),
  };
  // Never release before durable evidence exists. If this throws, the expired
  // claim is conservatively quarantined by recovery, not replayed.
  appendWorkResult(
    resultCharter,
    row,
    deps,
    resultCharter.scope.tier === 'confidential' &&
      !ordinaryResultPermission(resultCharter, deps, 'append')
      ? mintDotResultOutcomePermit({
          rootDir: path.resolve(deps.rootDir ?? pathResolver.rootDir()),
          charter: resultCharter,
          scope: dotResultScopeSchema.parse(resultCharter.scope),
          row,
          phase: 'active_execution',
          leaseId: lease.lease_id,
        })
      : undefined
  );
  // Advisory model completions are never receipts of an executed effect.
  // Pipeline ports report concrete runner outcomes; retries use the same
  // attempt identity and the tenant learner deduplicates their receipts.
  // A pre-effect failure executed nothing. A first-job diagnostic verifies
  // onboarding and has separate receipts; it is not a sample of tenant operations.
  if (
    c.runtime.execution_mode !== 'front_desk_diagnostic' &&
    c.scope.tier !== 'personal' &&
    !preEffect &&
    outcome.mode === 'pipeline' &&
    !outcome.awaitingApproval &&
    claimed.item.current_attempt_id &&
    (outcome.status !== 'done' ||
      (Number.isInteger(outcome.executedSteps) && outcome.executedSteps! > 0))
  ) {
    try {
      recordAutonomyExecution(
        {
          action_id: meta(item, 'gate_action_id') ?? meta(item, 'action_id') ?? 'dot_delegate_work',
          receipt_id: `dot-execution:${c.dot_id}:${item.item_id}:${claimed.item.current_attempt_id}`,
          ok: outcome.status === 'done',
          ...(outcome.status === 'done' ? {} : { error: summary }),
        },
        { rootDir: deps.rootDir, now: deps.now, tenantSlug: c.scope.tenant_slug }
      );
    } catch (error) {
      logger.warn(
        `execution receipt unavailable — ${String(error)} | next: inspect tenant autonomy ledger | evidence: ${item.item_id}`
      );
    }
  }
  try {
    (deps.release ?? releaseWorkItem)({
      itemId: item.item_id,
      leaseId: lease.lease_id,
      actorPeerId: actor,
      nextStatus,
      ...(outcome.status === 'done'
        ? { effectDisposition: 'completed' as const }
        : preEffect
          ? { effectDisposition: 'pre_effect' as const }
          : {}),
      // The WorkItem store is a shared floor: tenant prose stays in the dot state path.
      summary: tenantBound
        ? `dot executor: ${outcome.status} (${outcome.mode})${escalated ? ', escalated to the dot' : ''}; details in the dot work results`
        : escalated
          ? bounded(`escalated (${outcome.status}): ${summary}`)
          : summary,
      metadata: {
        dot_executor: {
          status: outcome.status,
          mode: outcome.mode,
          completed_at: completedAt,
          ...(outcome.awaitingApproval
            ? {
                awaiting_approval: true,
                pipeline_run_id: outcome.awaitingApproval.runId,
                approval_request_id: outcome.awaitingApproval.approvalRequestId,
                storage_channel: outcome.awaitingApproval.storageChannel,
              }
            : {}),
          ...(escalated ? { escalated: true } : {}),
          ...(retryable ? { retryable: true } : {}),
          ...(outcome.reason_code ? { reason_code: outcome.reason_code } : {}),
          ...operatorVerification(item),
        },
      },
    });
  } catch (error) {
    logger.warn(
      `release failed for ${item.item_id} — ${error instanceof Error ? error.message : String(error)} | next: the reaper reconciles durable result evidence before any retry | evidence: ${lease.lease_id}`
    );
  }

  if (row.tokens_used) {
    try {
      (
        deps.recordTokens ??
        ((dotId: string, tokens: number, usageId?: string) =>
          recordDotTokenUsage(dotId, tokens, {
            rootDir: deps.rootDir,
            now: deps.now,
            accounting_id: usageId,
          }))
      )(c.dot_id, row.tokens_used, accountingId);
    } catch (error) {
      logger.warn(
        `token usage write failed for ${c.dot_id} — ${error instanceof Error ? error.message : String(error)} | next: the budget undercounts this item | evidence: ${item.item_id}`
      );
    }
  }
  recordAudit(
    c,
    outcome.status === 'done' ? 'completed' : outcome.mode === 'escalated' ? 'denied' : 'failed',
    {
      work_item_id: item.item_id,
      action_ref: actionRef,
      mode: outcome.mode,
      status: outcome.status,
      next_status: nextStatus,
      ...(tenantBound ? {} : { summary: bounded(summary, 200) }),
    },
    deps
  );
  // A retryable pre-effect failure is not a result yet: no report, no wake.
  return retryable ? row : enqueueExecutorReport(c, row, deps, item);
}

/** Terminal continuation evidence is persisted before its scheduling lease releases. */
export function recordDotPipelineContinuation(
  charter: DotCharter,
  item: WorkItem,
  outcome: { runId: string; succeeded: boolean },
  deps: DotExecutorDeps = {}
): DotWorkResultRow {
  const at = nowOf(deps).toISOString();
  const row: DotWorkResultRow = {
    dot_id: charter.dot_id,
    work_item_id: item.item_id,
    action_ref: meta(item, 'action_ref') ?? item.item_id,
    attempt_id: item.current_attempt_id,
    mode: 'pipeline',
    status: outcome.succeeded ? 'done' : 'blocked',
    pipeline_run_id: outcome.runId,
    started_at: at,
    completed_at: at,
    summary: `Original pipeline ${outcome.runId} ${outcome.succeeded ? 'completed' : 'failed and remains held'} after approval`,
    report_to_dot_id: meta(item, 'dot_id') ?? charter.dot_id,
  };
  appendWorkResult(
    charter,
    row,
    deps,
    charter.scope.tier === 'confidential' && !ordinaryResultPermission(charter, deps, 'append')
      ? mintDotResultOutcomePermit({
          rootDir: path.resolve(deps.rootDir ?? pathResolver.rootDir()),
          charter,
          scope: dotResultScopeSchema.parse(charter.scope),
          row,
          phase: 'pipeline_continuation',
          ...(item.lease_id ? { leaseId: item.lease_id } : {}),
        })
      : undefined
  );
  if (charter.scope.tier !== 'personal')
    recordAutonomyExecution(
      {
        action_id: meta(item, 'gate_action_id') ?? meta(item, 'action_id') ?? 'dot_delegate_work',
        receipt_id: `dot-execution:${charter.dot_id}:${item.item_id}:${item.current_attempt_id}`,
        ok: outcome.succeeded,
        ...(outcome.succeeded ? {} : { error: row.summary }),
      },
      { rootDir: deps.rootDir, now: deps.now, tenantSlug: charter.scope.tenant_slug }
    );
  return row;
}

// Standing-lineage Issues/steps (dot-standing-binding.ts) are attempt records, not
// dot work: they never enter this reaper or the claimable list; the standing
// binding archives its own orphaned steps.
const isDotItem = (item: WorkItem): boolean =>
  typeof item.metadata?.dot_id === 'string' &&
  item.metadata.dot_id.length > 0 &&
  !isDotStandingItem(item);

/**
 * Crash recovery replays durable completion evidence and quarantines stranded
 * attempts. A read-only label is not proof of no effects from an unobserved
 * provider. Quarantine survives a failed result write or archive: claim
 * filtering also refuses attempts carrying lease_expired.
 */
export function reapStrandedDotWorkItems(
  active: readonly LoadedDotCharter[],
  deps: DotExecutorDeps = {}
): ReapWorkLeasesResult | undefined {
  let result: ReapWorkLeasesResult;
  const evidence = new Map<string, Map<string, DotWorkResultRow>>();
  const executorFor = (item: WorkItem) =>
    active.find(
      ({ charter }) =>
        addressedTo(charter, item) &&
        !dotItemScopeMismatch(charter, item) &&
        !dotItemAuthorityMismatch(charter, item)
    )?.charter;
  try {
    for (const { charter } of active) {
      evidence.set(charter.dot_id, terminalWorkResults(charter, deps));
    }
    result = (deps.reap ?? reapExpiredWorkLeases)({
      itemFilter: isDotItem,
      maxErrorAttempts: DOT_EXECUTOR_MAX_ATTEMPTS,
      completedEvidence: (item) => {
        const executor = executorFor(item);
        const terminal = executor ? evidence.get(executor.dot_id) : undefined;
        const row = terminal ? activeTerminalResult(terminal, item) : undefined;
        return row?.status === 'done' && resultMatchesAttempt(row, item);
      },
    });
  } catch (error) {
    logger.warn(
      `dot work reaper failed — ${error instanceof Error ? error.message : String(error)} | next: stranded items wait for the next sweep | evidence: work-coordination store`
    );
    return undefined;
  }
  // Include previously recovered items so an archive failure can be reconciled
  // on the next sweep. They remain unclaimable in the meantime.
  let pending: WorkItem[];
  try {
    pending = deps.listItems ? deps.listItems() : listWorkItems({ status: ['ready', 'blocked'] });
  } catch (error) {
    logger.warn(
      `dot recovery inventory failed — ${error instanceof Error ? error.message : String(error)} | next: recovered items remain guarded against replay; retry reconciliation next sweep | evidence: work-coordination store`
    );
    pending = [];
  }
  const parkedIds = new Set(result.parked.map((item) => item.item_id));
  const reconcile = new Map(
    [
      ...pending.filter((item) => item.status === 'ready' || item.status === 'blocked'),
      ...result.recovered,
      ...result.parked,
    ].map((item) => [item.item_id, item])
  );
  for (const item of reconcile.values()) {
    const executor = executorFor(item);
    if (!executor) continue;
    const evidenceFor = evidence.get(executor.dot_id);
    const recorded = evidenceFor ? activeTerminalResult(evidenceFor, item) : undefined;
    const terminal = recorded && resultMatchesAttempt(recorded, item) ? recorded : undefined;
    const conflict = Boolean(recorded && !terminal);
    const uncertain = hasUncertainAttempt(item);
    if (!terminal && !conflict && !uncertain && !parkedIds.has(item.item_id)) continue;
    const at = nowOf(deps).toISOString();
    const attemptId = item.current_attempt_id ?? item.attempts?.at(-1)?.run_id;
    const row: DotWorkResultRow = terminal ?? {
      dot_id: executor.dot_id,
      work_item_id: item.item_id,
      action_ref: meta(item, 'action_ref') ?? item.item_id,
      ...(attemptId ? { attempt_id: attemptId } : {}),
      mode: 'escalated',
      status: uncertain || conflict ? 'blocked' : 'failed',
      summary: conflict
        ? 'execution evidence conflicts with this WorkItem action or attempt — quarantined; an operator must reconcile the reused item before re-proposing'
        : uncertain
          ? 'execution outcome uncertain after an expired lease — quarantined; an operator must verify whether effects occurred before re-proposing'
          : `abandoned after ${item.attempts?.length ?? DOT_EXECUTOR_MAX_ATTEMPTS} attempt(s) that never released — ask the operator to investigate`,
      started_at: at,
      completed_at: at,
      report_to_dot_id: meta(item, 'dot_id') ?? executor.dot_id,
    };
    const nextStatus = row.status === 'done' ? 'done' : DOT_EXECUTOR_ESCALATED_STATUS;
    let persisted = Boolean(terminal);
    try {
      // Evidence first. If this write fails, the expired-attempt guard still
      // prevents automatic execution of this recovered item.
      if (!terminal)
        appendWorkResult(
          executor,
          row,
          deps,
          executor.scope.tier === 'confidential' &&
            !ordinaryResultPermission(executor, deps, 'append')
            ? mintDotResultOutcomePermit({
                rootDir: path.resolve(deps.rootDir ?? pathResolver.rootDir()),
                charter: executor,
                scope: dotResultScopeSchema.parse(executor.scope),
                row,
                phase: 'negative_recovery',
              })
            : undefined
        );
      persisted = true;
      (deps.update ?? updateWorkItem)({
        itemId: item.item_id,
        expectedVersion: item.version,
        status: nextStatus,
        metadata: {
          ...item.metadata,
          dot_executor: {
            status: row.status,
            mode: row.mode,
            ...(row.status !== 'done' ? { escalated: true } : {}),
            completed_at: row.completed_at,
            reason: 'reconciled durable result or quarantined an uncertain execution',
            ...operatorVerification(item),
          },
        },
      });
    } catch (error) {
      logger.warn(
        `reconciling reaped item ${item.item_id} failed — ${error instanceof Error ? error.message : String(error)} | next: automatic replay is refused; an operator verifies effects and closes it | evidence: ${item.item_id}`
      );
      if (persisted) enqueueExecutorReport(executor, row, deps, item);
      continue;
    }
    enqueueExecutorReport(executor, row, deps, item);
    if (terminal) continue;
    recordAudit(
      executor,
      'failed',
      {
        work_item_id: item.item_id,
        action_ref: row.action_ref,
        mode: 'escalated',
        status: row.status,
        next_status: DOT_EXECUTOR_ESCALATED_STATUS,
        reason: 'reaper_parked',
      },
      deps
    );
  }
  return result;
}

/** Recent escalations shown in `dot status`. */
export const DOT_EXECUTOR_STATUS_ESCALATION_LIMIT = 5;

/**
 * `dot status` section: delegated-work totals and the latest escalations
 * (blocked / failed results the dot must re-propose or hand to the operator).
 * A hoisted function for the same import-cycle reason as the prompt section.
 */
export function dotExecutorStatusSection(): DotStatusSection {
  return {
    id: 'executor',
    collect(c, ctx) {
      const execution = inspectDotExecution(c, ctx);
      try {
        const rows = readDotWorkResults(c, { rootDir: ctx.rootDir });
        if (
          rows.some(
            (row) =>
              typeof row.summary !== 'string' ||
              typeof row.action_ref !== 'string' ||
              typeof row.completed_at !== 'string' ||
              !Number.isFinite(Date.parse(row.completed_at)) ||
              !['done', 'blocked', 'failed', 'skipped'].includes(row.status) ||
              !['goal_turn', 'delegated', 'pipeline', 'escalated'].includes(row.mode)
          )
        )
          throw Error('Malformed history');

        const escalations = rows.filter(
          (row) => row.status === 'blocked' || (row.status === 'failed' && row.mode === 'escalated')
        );
        const byStatus: Record<string, number> = {};
        for (const row of rows) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
        return {
          execution,
          history_status: 'historical',
          history_note:
            'Recorded results only; malformed historical rows may be skipped. These totals do not establish current blockers or completion.',
          results_total: rows.length,
          by_status: byStatus,
          ...(rows.length ? { last_completed_at: rows[rows.length - 1].completed_at } : {}),
          escalations_total: escalations.length,
          recent_escalations: escalations
            .slice(-DOT_EXECUTOR_STATUS_ESCALATION_LIMIT)
            .map((row) => ({
              work_item_id: row.work_item_id,
              action_ref: row.action_ref,
              status: row.status,
              mode: row.mode,
              completed_at: row.completed_at,
              summary: bounded(row.summary, 160),
            })),
        };
      } catch {
        return {
          execution,
          history_status: 'unavailable',
          history_note:
            'Historical results are malformed or unreadable; current diagnostics remain available.',
        };
      }
    },
  };
}

function throttleFor(c: DotCharter, deps: DotExecutorDeps): 'normal' | 'soft' | 'hard' {
  if (deps.throttle) return deps.throttle(c);
  return dotBudgetThrottle(c, { rootDir: deps.rootDir, now: deps.now }).throttle;
}

function tokenCapReached(c: DotCharter, deps: DotExecutorDeps): boolean {
  if (deps.tokenCapReached) return deps.tokenCapReached(c);
  return dotDailyTokenCapReached(c, { rootDir: deps.rootDir, now: deps.now });
}

/**
 * One executor pass over the active charters: first reap stranded dot claims,
 * then at most `maxPerSweep` (default 1) item per active, non-paused dot that
 * is neither at its own daily token cap nor at its scope's hard budget limit,
 * each run inside the charter's role and tenant context. Cross-tenant items
 * are denied without counting against the per-dot quota. No new item starts
 * once the sweep has run for `sweepBudgetMs`. Never throws for a single dot.
 */
export async function runDotExecutorSweep(
  active: readonly LoadedDotCharter[],
  ports: DotExecutorPortsInput,
  sweepDeps: DotExecutorDeps & { maxPerSweep?: number } = {}
): Promise<DotWorkResultRow[]> {
  // Read each dot's work results once per sweep; this module keeps the cache current.
  const deps = { ...sweepDeps, resultsCache: sweepDeps.resultsCache ?? new Map() };
  const rows: DotWorkResultRow[] = [];
  const runnable = active.filter(
    ({ charter }) => !isFrontDeskDiagnosticDot(charter) || deps.assertTenant
  );
  const supervised = active;
  active = runnable;
  if (active.length === 0 && deps.scopeToActiveCharters) return rows;
  if (active.some(({ charter }) => isFrontDeskDiagnosticDot(charter)))
    assertBuiltinOnlyWorkerEventStream();
  const max = Math.max(0, deps.maxPerSweep ?? 1);
  if (max === 0) return rows;
  const clock = deps.clock ?? Date.now;
  const sweepStart = clock();
  const sweepBudget = deps.sweepBudgetMs ?? DOT_EXECUTOR_SWEEP_BUDGET_MS;
  // The coordination reaper expires all leases before filtering items.
  if (!deps.scopeToActiveCharters) reapStrandedDotWorkItems(supervised, deps);
  else {
    const pending = deps.listItems ? deps.listItems() : listWorkItems({ status: ['in_progress'] });
    for (const { charter } of active) {
      for (const item of pending.filter(
        (item) =>
          item.status === 'in_progress' &&
          addressedTo(charter, item) &&
          !dotItemScopeMismatch(charter, item) &&
          !dotItemAuthorityMismatch(charter, item)
      )) {
        rows.push(
          skippedRow(
            charter,
            item,
            nowOf(deps).toISOString(),
            'bounded diagnostic pass does not recover stranded claims; operator review through the normal governed recovery flow is required',
            deps
          )
        );
      }
    }
  }
  if (active.length === 0) return rows;
  reconcileExecutorReports(active, deps);
  // Human-approved quarantine releases take effect here, before any claim.
  applyApprovedDotReleases(active, deps);
  let ordered: readonly LoadedDotCharter[];
  try {
    ordered = deps.scopeToActiveCharters ? active : orderExecutorCharters(active, deps.rootDir);
  } catch (error) {
    logger.warn(
      'executor scheduling state unavailable — ' +
        (error instanceof Error ? error.message : String(error)) +
        ' | next: recover the scheduling cursor before another sweep | evidence: executor-schedule.json'
    );
    return rows;
  }
  for (const loadedCharter of ordered) {
    const { charter } = loadedCharter;
    if (charter.status !== 'active') continue;
    if (clock() - sweepStart >= sweepBudget) {
      logger.info(
        `executor sweep budget ${sweepBudget}ms spent — remaining dots wait for the next sweep`
      );
      break;
    }
    try {
      let capped = false;
      try {
        capped = tokenCapReached(charter, deps);
      } catch (error) {
        logger.warn(
          `token cap check failed for ${charter.dot_id} — ${error instanceof Error ? error.message : String(error)} | next: executor held until budget evidence is readable | evidence: active/shared/runtime/dot`
        );
        capped = true;
      }
      if (capped) {
        logger.debug(`executor skips ${charter.dot_id}: daily token cap reached`);
        continue;
      }
      let throttle: 'normal' | 'soft' | 'hard';
      try {
        throttle = throttleFor(charter, deps);
      } catch (error) {
        logger.warn(
          `budget evaluation failed for ${charter.dot_id} — ${error instanceof Error ? error.message : String(error)} | next: executor held; repair spend-policy.json org_budget | evidence: knowledge/product/governance/spend-policy.json`
        );
        throttle = 'hard';
      }
      if (throttle === 'hard') continue;
      const candidates = listClaimableDotWorkItems(charter, deps).filter(
        (item) => !denyCrossTenantItem(charter, item, deps)
      );
      if (candidates.length === 0) continue;
      if (!deps.scopeToActiveCharters) recordExecutorTurn(charter, deps.rootDir);
      let charterPorts: DotExecutorPorts | undefined;
      for (const item of candidates.slice(0, max)) {
        if (clock() - sweepStart >= sweepBudget) break;
        if (hasDiagnosticWorkProvenance(item) && !isFrontDeskDiagnosticDot(charter)) {
          rows.push(
            skippedRow(
              charter,
              item,
              nowOf(deps).toISOString(),
              'diagnostic provenance requires the current active diagnostic charter; operator review required',
              deps
            )
          );
          continue;
        }
        const bound = deps.runBound && dotStandingLineage(charter) ? deps.runBound : undefined;
        if (!bound) charterPorts ??= typeof ports === 'function' ? ports(charter) : ports;
        let refused = false;
        const row = await withExecutionContextAsync(
          charter.authority.authority_role,
          async () => {
            if (!bound) return executeDotWorkItem(charter, item, charterPorts!, deps);
            try {
              // Ports are built inside the binding so their backend is the claimed task's chain.
              return await bound(loadedCharter, (standingSignal) =>
                executeDotWorkItem(
                  charter,
                  item,
                  typeof ports === 'function' ? ports(charter) : ports,
                  deps,
                  standingSignal
                )
              );
            } catch (error) {
              if (!isDotStandingBindingRefusal(error)) throw error;
              refused = true;
              return skippedRow(charter, item, nowOf(deps).toISOString(), error.message, deps);
            }
          },
          undefined,
          charter.scope.tenant_slug,
          charter.scope.organization_id
        );
        rows.push(row);
        // A standing refusal (missing grant, unbound charter) is the same for every
        // candidate of this dot: one skipped row per dot per sweep, not one per item.
        if (refused) break;
      }
    } catch (error) {
      logger.warn(
        `executor pass failed for ${charter.dot_id} — ${error instanceof Error ? error.message : String(error)} | next: retried next sweep | evidence: ${dotStatePath(charter, DOT_WORK_RESULTS_FILE)}`
      );
    }
  }
  return rows;
}
