import { registerTaskGoalLoop } from './task-execution-port.js';

registerTaskGoalLoop(runGoalDrivenLoop);

/**
 * Worker Goal autonomous driver (KD-01).
 *
 * The multi-turn engine that turns a chain of `generateWithTools` turns into an
 * autonomous pursuit of a {@link GoalRuntimeState}. One iteration = one turn =
 * one bounded work slice. On turn end, while the goal is still `active`, the
 * driver injects the continuation re-audit contract at the turn boundary and
 * launches the next turn. The model can only terminate the goal via the
 * structured {@link GOAL_UPDATE_TOOL_NAME} signal — a natural-language "done"
 * carries no signal and is treated as `continue`.
 *
 * This is the multi-turn loop KC-07 (context rewind) was waiting to be wired
 * into: each turn takes a checkpoint and exposes the `context_rewind` tool
 * (its existing guards intact), so the model can collapse a dead-end from
 * inside a goal turn.
 *
 * There was no pre-existing main-worker multi-turn tool loop in the repo
 * (`InSessionDispatcher` is single-shot subagent dispatch; the anthropic
 * backend's `generateWithTools` is one call). KD-01 introduces this loop and
 * wires it to the REAL runtime singletons by default: `getReasoningBackend()`,
 * `getDefaultWorkerEventStream()`, the dynamic-injection registry, a real
 * `RewindableWorkerContext`, and the KC-01 repeat governor. Goal tools are
 * built here for the MAIN worker only and are never handed to a subagent
 * dispatch path (which continues to expose only `invoke_agent`).
 *
 * ## KD-02: opt-in goal budgets
 *
 * When `options.budget` is set (see {@link GoalBudgetLimits} — strictly
 * opt-in, a different layer from the pipeline step budget, see the doc
 * comment in `worker-goal.ts`), this driver adds three mechanisms:
 *
 *  1. **Grace step** — once a token/turn budget is reached, if the
 *     just-finished turn ended in tool calls, one more turn runs with the
 *     {@link GOAL_BUDGET_GRACE_STEP_PROMPT} reminder injected and every tool
 *     call it makes synthetically rejected (never executed, never applied);
 *     the goal then settles to `blocked` carrying that turn's prose as the
 *     final report. If the just-finished turn had no tool calls, its own text
 *     already serves as the report and the goal settles to `blocked`
 *     immediately (no extra turn).
 *  2. **Convergence mode** — handled entirely inside
 *     {@link buildGoalStatusReminder} (worker-goal.ts): once
 *     `goalBudgetUsageRatio(...) >= GOAL_CONVERGENCE_THRESHOLD_RATIO`, the
 *     injected status line flips wording. Nothing to do here beyond keeping
 *     `goal.budgetStats` current before each turn's injection is collected.
 *  3. **Wall-clock deadline** — when `budget.wallClockBudgetMs` is set, each
 *     turn's `generateWithTools` call is raced against a timer armed for the
 *     remaining budget via an injectable {@link GoalWallClockScheduler} (real
 *     `setTimeout` by default). If the timer wins the race, the in-flight
 *     turn is treated as cancelled (its eventual real resolution, if any, is
 *     never awaited or applied) and the goal settles to `blocked` at once —
 *     no grace step, since a genuinely cancelled call has no prose to report.
 *
 * Token usage is not observable from `ReasoningBackend.generateWithTools()`
 * (see the {@link estimateGoalTurnTokensFromText} doc comment for the seam);
 * turn/wall-clock stats accrue only while the goal is `active`
 * (`accrueGoalBudgetUsage` in worker-goal.ts enforces this).
 */

import { logger } from '../core.js';
import { awaitGoalOperation, goalTurnLimit } from './goal-execution-control.js';
import { frameUntrustedInput } from '../governance/untrusted-input-framing.js';
import {
  ManualDriveActionController,
  registerAgentRuntimeManualDriver,
  type AgentRuntimeManualDriver,
  type ManualDriveApprovalGate,
  type ManualDriveMode,
} from '../agent/agent-runtime-manual-drive.js';
import type { EventScopeInput } from '../event/event-scope.js';
import { buildContextRewindToolDefinition, RewindableWorkerContext } from './context-rewind.js';
import {
  buildUntrustedDataInjectionProvider,
  DynamicInjectionRegistry,
  getDefaultDynamicInjectionRegistry,
  getMissionDynamicInjectionRegistry,
  renderInjectionsAsSystemReminders,
  ScopedDynamicInjectionRegistry,
  type DynamicInjectionProvider,
} from '../reasoning/dynamic-injection.js';
import type { ScopedRegistryScope } from '../governance/scoped-registry.js';
import { getReasoningBackend } from '../reasoning/reasoning-backend.js';
import type {
  GenerateWithToolsResult,
  ReasoningBackend,
  ReasoningCallOptions,
  ToolCall,
  ToolDefinition,
} from '../reasoning/reasoning-backend.js';
import {
  advanceToolCallRepeatGovernor,
  advanceToolCallOutcomeGovernor,
  createToolCallOutcomeState,
  createToolCallRepeatGovernorState,
  type ToolCallRepeatGovernorConfig,
  type ToolCallRepeatGovernorState,
} from '../tool/tool-call-repeat-governor.js';
import { estimateTokens } from '../foundation/text.js';
import {
  accrueGoalBudgetUsage,
  applyGoalUpdate,
  blockGoalOnBudget,
  buildGoalStatusReminder,
  buildGoalUpdateToolDefinition,
  buildToolSearchToolDefinition,
  checkGoalBudgetReached,
  createGoal,
  demoteActiveOnResume,
  GOAL_BUDGET_GRACE_STEP_PROMPT,
  GOAL_UPDATE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  incrementGoalTurn,
  parseGoalUpdateSignal,
  pauseGoal,
  resumeGoal,
  serializeGoalStateForPersistence,
  type GoalBudgetLimits,
  type GoalCompletionMode,
  type GoalRuntimeState,
  type GoalState,
  type GoalUpdateSignal,
} from './worker-goal.js';
import {
  getDefaultWorkerEventStream,
  type WorkerEventSource,
  type WorkerEventStream,
} from './worker-event-stream.js';
import {
  buildGoalToolCallAuditEntry,
  recordGoalToolCallToAuditChain,
  type GoalToolCallAuditSink,
  type GoalToolCallStatus,
} from './goal-tool-audit.js';

// ---------------------------------------------------------------------------
// KD-02: wall-clock scheduler seam (injectable so deadline tests are hermetic
// — no real waiting, no fake-timer gymnastics: tests fire the callback
// directly once armed).
// ---------------------------------------------------------------------------

export interface GoalWallClockTimerHandle {
  cancel(): void;
}

export interface GoalWallClockScheduler {
  /** Wall-clock "now" in ms; only used for bookkeeping, not for arming. */
  now(): number;
  /** Arm `callback` to fire after `ms`; returns a cancellable handle. */
  schedule(ms: number, callback: () => void): GoalWallClockTimerHandle;
}

/** Default scheduler: real `Date.now()` + `setTimeout`/`clearTimeout`. */
export function createRealGoalWallClockScheduler(): GoalWallClockScheduler {
  return {
    now: () => Date.now(),
    schedule: (ms, callback) => {
      const handle = setTimeout(callback, Math.max(0, ms));
      return { cancel: () => clearTimeout(handle) };
    },
  };
}

const WALL_CLOCK_DEADLINE = Symbol('goal-wall-clock-deadline');

/** Arm one deadline timer and return a promise that resolves iff it fires first. */
function armWallClockDeadline(
  scheduler: GoalWallClockScheduler,
  remainingMs: number
): { promise: Promise<typeof WALL_CLOCK_DEADLINE>; cancel: () => void } {
  let handle: GoalWallClockTimerHandle | undefined;
  const promise = new Promise<typeof WALL_CLOCK_DEADLINE>((resolve) => {
    handle = scheduler.schedule(Math.max(0, remainingMs), () => resolve(WALL_CLOCK_DEADLINE));
  });
  return { promise, cancel: () => handle?.cancel() };
}

// ---------------------------------------------------------------------------
// KD-02: token-usage estimation seam
// ---------------------------------------------------------------------------

/** Injectable estimator for how many tokens a completed turn cost. */
export type EstimateGoalTurnTokens = (input: {
  prompt: string;
  result: Pick<GenerateWithToolsResult, 'text' | 'toolCalls'>;
}) => number;

/**
 * Default token estimator (KD-02 seam). `ReasoningBackend.generateWithTools()`
 * does not surface usage to its caller — real usage IS metered, but only
 * out-of-band via `metrics.record(...)` inside the backend implementation
 * (see `anthropic-reasoning-backend.ts`'s `recordSdkUsage`), never returned in
 * `GenerateWithToolsResult`. Absent an observable figure at the driver's
 * vantage point, this estimates a turn's token cost from prompt + response
 * text length, reusing the ~3-chars/token heuristic `estimateTokens` already
 * uses for compaction triggering (worker-context-compaction.ts) — a
 * governance-grade approximation, not a billing-grade one. Callers whose
 * backend does expose real usage should inject their own `estimateTurnTokens`
 * via `RunGoalDrivenLoopOptions` instead of relying on this default.
 */
export function estimateGoalTurnTokensFromText(input: {
  prompt: string;
  result: Pick<GenerateWithToolsResult, 'text' | 'toolCalls'>;
}): number {
  const responseText = [
    input.result.text ?? '',
    ...(input.result.toolCalls ?? []).map((call) => `${call.name} ${JSON.stringify(call.input)}`),
  ].join(' ');
  return estimateTokens(input.prompt) + estimateTokens(responseText);
}

/** Result of executing a non-goal, non-rewind tool call inside a goal turn. */
export interface GoalToolExecution {
  resultText: string;
  /** Trusted tool/manifest classification, never copied from model input. */
  repeatable?: boolean;
  /** The executor verified meaningful progress (not just a different clock string). */
  progress?: boolean;
  /**
   * Set true when the tool performed a real-world effect (write/apply). It is
   * recorded on the rewind context so a later `context_rewind` cannot rewind
   * across it.
   */
  externalEffect?: boolean;
  effectDescription?: string;
}

export interface GoalTurnContext {
  goal: GoalRuntimeState;
  turnNumber: number;
  checkpointId: string;
  /** Cooperative tool cancellation; a cancellation request never proves rollback. */
  signal?: AbortSignal;
}

export interface GoalTurnYieldContext {
  goal: GoalRuntimeState;
  turnNumber: number;
}

/** PI-17: governed catalog lookup used by the additive `tool_search` tool. */
export type GoalToolSearch = (
  query: string,
  context: GoalTurnContext
) => Promise<readonly ToolDefinition[]> | readonly ToolDefinition[];

/** Context passed through the serial model-entry admission chain. */
export interface GoalPreStepContext {
  goal: GoalRuntimeState;
  turnNumber: number;
  checkpointId: string;
  /** Messages already admitted by earlier hooks in this same chain. */
  messages: readonly string[];
}

export type GoalPreStepDecision =
  { decision: 'enter'; messages?: readonly string[] } | { decision: 'reject'; reason: string };

/** One ordered admission hook; later hooks never run after a rejection. */
export type GoalPreStepHook = (
  context: GoalPreStepContext
) => GoalPreStepDecision | Promise<GoalPreStepDecision>;

export interface RunGoalDrivenLoopOptions {
  objective: string;
  /** Continuous mode removes only the implicit turn ceiling; admission renews every step. */
  executionMode?: 'bounded' | 'continuous';
  signal?: AbortSignal;
  goalId?: string;
  missionId?: string;
  /** Stable system framing prepended to every turn's prompt. */
  systemPrompt?: string;
  /** Per-turn instruction appended after the injected goal reminders. */
  turnPrompt?: string;
  /** DH-06: called immediately before a model-visible turn is sent. */
  onPromptVisible?: (content: string, form: string) => void;
  /**
   * PI-15/DH-10: cooperative yield requested after the current turn. The
   * driver never interrupts an in-flight model/tool call; a true result
   * pauses the goal at the turn boundary for an explicit later resume.
   */
  shouldStopAfterTurn?: ((context: GoalTurnYieldContext) => boolean | Promise<boolean>) | undefined;
  /**
   * PI-15/DH-10: ordered model-entry admission hooks. Each hook may append
   * model-visible messages or reject the step. Rejection pauses before any
   * model/tool call; hooks run serially and are never skipped by parallel
   * registration timing.
   */
  preStep?: readonly GoalPreStepHook[];
  /** PI-15: collect queued input at the next-turn boundary. */
  getTurnPrompt?:
    ((context: GoalTurnContext) => string | undefined | Promise<string | undefined>) | undefined;
  /** Extra main-worker tools exposed alongside goal_update + context_rewind. */
  extraTools?: ToolDefinition[];
  /** PI-17: optional governed discovery callback for additive tool loading. */
  toolSearch?: GoalToolSearch;
  /** PI-17: governed role used to filter the model-visible tool surface. */
  toolRole?: string;
  /** PI-17: additional tools announced in the message tail, not stable schema. */
  deferredToolNames?: string[];
  /** PI-17: provider-native deferred definitions kept out of the active schema. */
  deferredToolDefinitions?: ToolDefinition[];
  /** Execute a non-goal, non-rewind tool call and return its result. */
  executeTool?: (
    call: ToolCall,
    ctx: GoalTurnContext
  ) => Promise<GoalToolExecution> | GoalToolExecution;
  /**
   * PI-14: expose the live worker through a step boundary. In `step` mode
   * the loop waits before each model turn and each external tool call until
   * the registered operator driver executes that action. `auto` preserves
   * the ordinary loop and does not publish a control target.
   */
  manualDrive?: {
    mode?: ManualDriveMode;
    agentId: string;
    scope: EventScopeInput;
    approvalGate?: ManualDriveApprovalGate;
    /** Publish a safe durable control target for supervisor/Chronos callers. */
    durableControl?: boolean;
    durablePollIntervalMs?: number;
    onReady?: (driver: AgentRuntimeManualDriver) => void;
  };
  /** Backend override; defaults to the real getReasoningBackend(). */
  backend?: Pick<ReasoningBackend, 'generateWithTools'>;
  /**
   * Accountable actor named on every tool-call audit record (e.g. `dot:<id>`).
   * Defaults to the manual-drive agent id, else `goal-driver`.
   */
  actorId?: string;
  /** Tool-call audit sink; defaults to the process audit chain (test seam). */
  auditToolCall?: GoalToolCallAuditSink;
  /** Event stream override; defaults to the process-wide worker event stream. */
  stream?: WorkerEventStream;
  /** Injection registry override; defaults to mission-scoped or the global one. */
  injectionRegistry?: DynamicInjectionRegistry;
  /** DH-09: optional tenant/org/project/mission/task/session registry. */
  scopedInjectionRegistry?: ScopedDynamicInjectionRegistry;
  /** Scope used when collecting/registering providers in the scoped registry. */
  injectionScope?: ScopedRegistryScope;
  /** Rewind context override; defaults to a fresh one. */
  rewindContext?: RewindableWorkerContext;
  repeatGovernorConfig?: ToolCallRepeatGovernorConfig;
  blockedPersistTurns?: number;
  /** Hard safety bound on turns; a goal still active at the bound is paused. */
  maxTurns?: number;
  /**
   * Per-turn completion-audit wording (default `strict`). `event_handler` is
   * for goals that handle one bounded event and should complete as soon as it
   * is handled (resident dot wakes).
   */
  completionMode?: GoalCompletionMode;
  /**
   * KD-02 grace step after a reached budget (default true). False ends the goal
   * at the budget without the extra prose-only turn — for callers whose
   * per-turn tool outputs are already the durable result (dot wakes).
   */
  budgetGraceStep?: boolean;
  /** KD-02: opt-in multi-turn goal budgets. Never invented — omit to keep
   * KD-01's unbounded-except-maxTurns behavior. */
  budget?: GoalBudgetLimits;
  /** KD-02: injectable token-usage estimator; defaults to
   * {@link estimateGoalTurnTokensFromText} (see its doc comment for the seam). */
  estimateTurnTokens?: EstimateGoalTurnTokens;
  /** KD-02: injectable wall-clock scheduler for the deadline mechanism;
   * defaults to real `setTimeout`. Tests inject a fake one for hermetic runs. */
  wallClockScheduler?: GoalWallClockScheduler;
  /** Resume from a persisted goal (post-restart replay). */
  resumeFrom?: GoalRuntimeState;
  /**
   * Explicitly resume a paused goal. Without it, a resumed `active` goal is
   * demoted to `paused` and the driver does NOT self-advance (returns at once).
   */
  resume?: boolean;
  /**
   * Escalate a blocked goal to its mission. The mission owner mutates
   * `context.blockers` via mission_controller — the worker never mutates
   * mission-wide state directly.
   */
  reportBlockerToMission?: (state: GoalRuntimeState) => void;
  now?: () => string;
}

export interface GoalDrivenLoopResult {
  goalId: string;
  finalState: GoalState;
  goal: GoalRuntimeState;
  /** Number of turns actually driven (turn_begin count). */
  turnsRun: number;
  rewindCount: number;
  /** Goal record fit for persistence at rest (null when complete/cleared). */
  persisted: GoalRuntimeState | null;
  /** KD-02: the grace-step/final-turn prose report, when the goal ended via a
   * budget-reached `blocked` (undefined for every other termination path). */
  finalReport?: string;
}

const DEFAULT_MAX_TURNS = 100;
const CONTEXT_REWIND_TOOL_NAME = 'context_rewind';
/** Tool-history messages injected per turn; the elided head leaves a notice. */
const REWIND_HISTORY_INJECTION_WINDOW = 16;
/** Per-entry cap inside the injected tail — a huge tool_result must not blow the turn prompt. */
const REWIND_HISTORY_ENTRY_CHAR_LIMIT = 4000;

function manualDriveAdmissionBlocked(value: unknown): value is {
  status: 'awaiting_approval' | 'blocked' | 'failed' | 'idle';
} {
  if (!value || typeof value !== 'object') return false;
  const status = (value as { status?: unknown }).status;
  return ['awaiting_approval', 'blocked', 'failed', 'idle'].includes(String(status));
}

function buildToolLoadingOptions(
  options: Pick<
    RunGoalDrivenLoopOptions,
    'toolRole' | 'deferredToolNames' | 'deferredToolDefinitions'
  >
): ReasoningCallOptions | undefined {
  if (
    !options.toolRole &&
    !options.deferredToolNames?.length &&
    !options.deferredToolDefinitions?.length
  ) {
    return undefined;
  }
  return {
    ...(options.toolRole ? { role: options.toolRole } : {}),
    ...(options.deferredToolNames?.length
      ? { deferred_tool_names: [...options.deferredToolNames] }
      : {}),
    ...(options.deferredToolDefinitions?.length
      ? { deferred_tool_definitions: [...options.deferredToolDefinitions] }
      : {}),
  };
}

/** The tool surface exposed to the MAIN worker goal loop (never to subagents). */
export function buildMainWorkerGoalTools(
  extraTools: readonly ToolDefinition[] = [],
  options: { includeToolSearch?: boolean } = {}
): ToolDefinition[] {
  return [
    buildGoalUpdateToolDefinition(),
    buildContextRewindToolDefinition(),
    ...(options.includeToolSearch ? [buildToolSearchToolDefinition()] : []),
    ...extraTools,
  ];
}

function escapeToolSearchText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function addDiscoveredTools(
  tools: ToolDefinition[],
  discovered: readonly ToolDefinition[] | unknown,
  role?: string
): ToolDefinition[] {
  if (!Array.isArray(discovered)) {
    throw new Error('[TOOL_SEARCH_INVALID_RESULT] catalog callback must return an array.');
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const added: ToolDefinition[] = [];
  for (const tool of discovered) {
    const name = String(tool?.name || '').trim();
    if (!name || !tool.description || !tool.inputSchema) {
      throw new Error('[TOOL_SEARCH_INVALID_RESULT] discovered tool is incomplete.');
    }
    if (role && tool.allowed_roles?.length && !tool.allowed_roles.includes(role)) {
      throw new Error(`[TOOL_SEARCH_ROLE_DENIED] role "${role}" cannot access tool "${name}".`);
    }
    const existing = byName.get(name);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(tool)) {
        throw new Error(`[TOOL_SEARCH_DUPLICATE] tool "${name}" has conflicting definitions.`);
      }
      continue;
    }
    const normalized = { ...tool, name };
    byName.set(name, normalized);
    tools.push(normalized);
    added.push(normalized);
  }
  return added;
}

function renderToolSearchResults(tools: readonly ToolDefinition[]): string {
  if (tools.length === 0) return '<tool-search-results count="0" />';
  return [
    `<tool-search-results count="${tools.length}" trust="governed">`,
    ...tools.map(
      (tool) =>
        `  <tool name="${escapeToolSearchText(tool.name)}">${escapeToolSearchText(tool.description)}</tool>`
    ),
    '</tool-search-results>',
  ].join('\n');
}

function resolveInjectionRegistry(
  override: DynamicInjectionRegistry | undefined,
  missionId: string | undefined
): DynamicInjectionRegistry {
  if (override) return override;
  if (missionId) return getMissionDynamicInjectionRegistry(missionId);
  return getDefaultDynamicInjectionRegistry();
}

/**
 * Drive a goal to a terminal state (`complete` / `blocked` / `paused`).
 *
 * Termination rules:
 *  - `complete`  — model reported structured complete; goal is cleared.
 *  - `blocked`   — model reported a blocker that met the persistence threshold
 *    (or is intrinsically impossible); escalated to the mission when present.
 *  - `paused`    — technical stop: repeat-governor force-stop, or the max-turns
 *    safety bound, or a resume-halt when a paused goal is not explicitly resumed.
 */
export async function runGoalDrivenLoop(
  options: RunGoalDrivenLoopOptions
): Promise<GoalDrivenLoopResult> {
  const stream = options.stream ?? getDefaultWorkerEventStream();
  const backend = options.backend ?? getReasoningBackend();
  if (!backend.generateWithTools) {
    throw new Error(
      '[GOAL_DRIVER] backend lacks generateWithTools — a goal loop needs a tool-use backend'
    );
  }
  const now = options.now;
  const auditToolCall = options.auditToolCall ?? recordGoalToolCallToAuditChain;
  const auditActorId = options.actorId ?? options.manualDrive?.agentId ?? 'goal-driver';
  const backendLabel = (backend as { name?: unknown }).name;
  const source: WorkerEventSource | undefined = options.missionId
    ? { mission_id: options.missionId }
    : undefined;
  const maxTurns = goalTurnLimit(options, DEFAULT_MAX_TURNS);

  // Establish the goal state, honoring a resume from a persisted record.
  let goal: GoalRuntimeState;
  if (options.resumeFrom) {
    // A persisted 'active' means the prior process died mid-turn: demote first.
    goal = demoteActiveOnResume(options.resumeFrom, now);
    if (goal.state === 'paused' && options.resume) {
      goal = resumeGoal(goal, now);
    }
    if (goal.state !== 'active') {
      // Not explicitly resumed (or terminal): do NOT self-advance.
      stream.emit(
        'status_update',
        {
          goal_event: 'resume_paused',
          goal_id: goal.goalId,
          state: goal.state,
          terminal_reason: goal.terminalReason ?? '',
        },
        source
      );
      return {
        goalId: goal.goalId,
        finalState: goal.state,
        goal,
        turnsRun: 0,
        rewindCount: options.rewindContext?.rewindCount ?? 0,
        persisted: serializeGoalStateForPersistence(goal),
      };
    }
  } else {
    goal = createGoal({
      goalId: options.goalId ?? `goal-${Date.now()}`,
      objective: options.objective,
      missionId: options.missionId,
      budget: options.budget,
      now,
    });
    stream.emit(
      'status_update',
      { goal_event: 'created', goal_id: goal.goalId, state: goal.state },
      source
    );
  }
  // KD-02: attach/refresh the opt-in budget even on a resumed goal, so a
  // caller may (re)supply it across a process restart. Absent options.budget,
  // whatever the persisted record already carried (if anything) is kept.
  if (options.budget) {
    goal = { ...goal, budget: options.budget };
  }

  const budgetLimits = goal.budget;
  const wallClockScheduler = options.wallClockScheduler ?? createRealGoalWallClockScheduler();
  const estimateTurnTokens = options.estimateTurnTokens ?? estimateGoalTurnTokensFromText;
  let graceStepUsed = false;
  let finalReport: string | undefined;
  let inFlightTool: string | undefined;

  const rewindContext = options.rewindContext ?? new RewindableWorkerContext([], options.missionId);
  const registry = resolveInjectionRegistry(options.injectionRegistry, options.missionId);
  const scopedRegistry = options.scopedInjectionRegistry;
  const injectionScope: ScopedRegistryScope =
    options.injectionScope ?? (options.missionId ? { mission: options.missionId } : {});
  const registerInjection = (provider: DynamicInjectionProvider): (() => void) =>
    scopedRegistry
      ? scopedRegistry.register(injectionScope, provider)
      : registry.register(provider);
  const collectInjections = (state: { step?: number }) =>
    scopedRegistry ? scopedRegistry.collect(injectionScope, state) : registry.collect(state);
  const tools = buildMainWorkerGoalTools(options.extraTools, {
    includeToolSearch: Boolean(options.toolSearch),
  });
  let toolSearchAnnouncement = '';

  // Live view of the goal + current checkpoints, read by the injection
  // providers so goal state is injected only at the (collected) turn boundary.
  const live: { state: GoalRuntimeState; checkpointIds: string[] } = {
    state: goal,
    checkpointIds: [],
  };

  // Trusted goal-status provider (re-audit contract + state line).
  const statusProvider: DynamicInjectionProvider = {
    id: `worker-goal-status:${goal.goalId}`,
    collect: () =>
      buildGoalStatusReminder(live.state, live.checkpointIds, {
        ...(options.completionMode ? { completionMode: options.completionMode } : {}),
      }),
  };
  // Untrusted objective provider — framed via KD-04 (buildUntrustedDataInjectionProvider).
  const objectiveProvider = buildUntrustedDataInjectionProvider(
    `worker-goal-objective:${goal.goalId}`,
    'goal objective',
    () => live.state.objective
  );

  const unregister: Array<() => void> = [];
  const manualDriveController =
    options.manualDrive && options.manualDrive.mode !== 'auto'
      ? new ManualDriveActionController({ approvalGate: options.manualDrive?.approvalGate })
      : undefined;
  let govState: ToolCallRepeatGovernorState = createToolCallRepeatGovernorState();
  let outcomeState = createToolCallOutcomeState();
  let turnsRun = 0;

  /**
   * KD-02 mechanism 1 (grace step): called after a turn that left the goal
   * `active` (continue / blocked_rejected). Returns true when the goal was
   * just settled to a budget-reached `blocked` (caller must stop looping).
   */
  async function maybeTerminateOnBudget(
    turnResult: GenerateWithToolsResult,
    hadToolCalls: boolean
  ): Promise<boolean> {
    if (!budgetLimits) return false;
    const check = checkGoalBudgetReached(budgetLimits, goal.budgetStats);
    if (!check.reached) return false;
    const reason = check.reason ?? 'goal budget reached';
    stream.emit(
      'status_update',
      { goal_event: 'budget_reached', goal_id: goal.goalId, reason },
      source
    );

    let report: string | undefined = turnResult.text?.trim() || undefined;

    if (hadToolCalls && !graceStepUsed && options.budgetGraceStep !== false) {
      graceStepUsed = true;
      const graceTurnNumber = goal.turnCount + 1;
      turnsRun += 1;
      stream.emit(
        'turn_begin',
        { goal_id: goal.goalId, turn: graceTurnNumber, grace_step: true },
        source
      );

      live.state = goal; // keep the status provider's view current for the grace prompt
      const graceInjections = collectInjections({ step: goal.turnCount });
      const gracePrompt = [
        options.systemPrompt ?? '',
        renderInjectionsAsSystemReminders(graceInjections),
        GOAL_BUDGET_GRACE_STEP_PROMPT,
        options.turnPrompt ?? '',
      ]
        .filter((part) => part && part.trim())
        .join('\n\n');

      options.onPromptVisible?.(gracePrompt, 'goal_grace_step');
      const graceResult = await awaitGoalOperation(options.signal, () =>
        backend.generateWithTools!(gracePrompt, tools, {
          ...buildToolLoadingOptions(options),
          ...(options.signal ? { signal: options.signal } : {}),
        })
      );
      for (const call of graceResult.toolCalls ?? []) {
        // Synthetic rejection: never executed, never applied (not even
        // goal_update) — the model was told tools would be rejected this turn.
        stream.emit(
          'status_update',
          { goal_event: 'grace_tool_rejected', goal_id: goal.goalId, tool: call.name },
          source
        );
        auditToolCall(
          buildGoalToolCallAuditEntry({
            actorId: auditActorId,
            goalId: goal.goalId,
            ...(options.missionId ? { missionId: options.missionId } : {}),
            turn: graceTurnNumber,
            toolName: call.name,
            input: call.input,
            status: 'refused',
            backend:
              graceResult.servedBy ??
              (typeof backendLabel === 'string' && backendLabel ? backendLabel : 'unknown'),
            reason: 'grace_step_rejected',
          })
        );
      }
      report = graceResult.text?.trim() || report;

      stream.emit(
        'turn_end',
        { goal_id: goal.goalId, turn: graceTurnNumber, applied: 'grace' },
        source
      );
    }

    goal = blockGoalOnBudget(goal, reason, now);
    finalReport = report;
    stream.emit(
      'status_update',
      {
        goal_event: 'blocked',
        goal_id: goal.goalId,
        terminal_reason: reason,
        final_report: report ?? '',
      },
      source
    );
    return true;
  }

  try {
    unregister.push(registerInjection(statusProvider));
    unregister.push(registerInjection(objectiveProvider));
    if (manualDriveController && options.manualDrive) {
      unregister.push(
        registerAgentRuntimeManualDriver({
          agentId: options.manualDrive.agentId,
          driver: manualDriveController.driver,
          scope: options.manualDrive.scope,
          durableControl: options.manualDrive.durableControl,
          ...(options.manualDrive.durablePollIntervalMs !== undefined
            ? { durablePollIntervalMs: options.manualDrive.durablePollIntervalMs }
            : {}),
        })
      );
      options.manualDrive.onReady?.(manualDriveController.driver);
    }

    while (goal.state === 'active' && goal.turnCount < maxTurns) {
      const turnNumber = goal.turnCount + 1;
      rewindContext.beginTurn();
      const checkpointId = rewindContext.checkpoint();
      live.state = goal;
      live.checkpointIds = [checkpointId];

      const preStepMessages: string[] = [];
      let preStepRejection: string | undefined;
      for (const preStep of options.preStep ?? []) {
        const decision = await awaitGoalOperation(options.signal, () =>
          preStep({
            goal,
            turnNumber,
            checkpointId,
            messages: preStepMessages,
          })
        );
        if (decision.decision === 'reject') {
          preStepRejection = decision.reason.trim() || 'pre-step admission rejected';
          break;
        }
        for (const message of decision.messages ?? []) {
          if (message.trim()) preStepMessages.push(message);
        }
      }
      if (preStepRejection) {
        stream.emit(
          'status_update',
          {
            goal_event: 'pre_step_rejected',
            goal_id: goal.goalId,
            turn: turnNumber,
            reason: preStepRejection,
          },
          source
        );
        goal = pauseGoal(goal, `pre-step admission rejected: ${preStepRejection}`, now);
        stream.emit(
          'status_update',
          { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
          source
        );
        break;
      }

      turnsRun += 1;

      stream.emit('turn_begin', { goal_id: goal.goalId, turn: turnNumber }, source);

      const injections = collectInjections({ step: goal.turnCount });
      const queuedTurnPrompt = options.getTurnPrompt
        ? (
            await awaitGoalOperation(options.signal, () =>
              options.getTurnPrompt!({ goal, turnNumber, checkpointId })
            )
          )?.trim()
        : undefined;
      const rewindMessages = rewindContext.getMessages();
      const rewindTail = rewindMessages.slice(-REWIND_HISTORY_INJECTION_WINDOW);
      const elidedCount = rewindMessages.length - rewindTail.length;
      const prompt = [
        options.systemPrompt ?? '',
        renderInjectionsAsSystemReminders(injections),
        toolSearchAnnouncement,
        // CTX_MANAGEMENT REQ-2: the slice is still the bound, but the elided
        // head now leaves a deterministic notice — silent truncation meant
        // dropped tool history looked identical to an empty context, and the
        // worker had no signal that rollback-relevant state existed.
        elidedCount > 0
          ? `[context] ${elidedCount} earlier tool-history message(s) elided from this turn's injected history — the full bounded context is retained; context_rewind lists checkpoints for rollback.`
          : '',
        rewindMessages.length
          ? frameUntrustedInput({
              source: 'bounded worker tool history',
              data: JSON.stringify(
                rewindTail.map((message) => ({
                  ...message,
                  content:
                    message.content.length > REWIND_HISTORY_ENTRY_CHAR_LIMIT
                      ? `${message.content.slice(0, REWIND_HISTORY_ENTRY_CHAR_LIMIT)}…[truncated ${message.content.length - REWIND_HISTORY_ENTRY_CHAR_LIMIT} chars]`
                      : message.content,
                }))
              ),
            })
          : '',
        ...preStepMessages,
        options.turnPrompt ?? '',
        queuedTurnPrompt ?? '',
      ]
        .filter((part) => part && part.trim())
        .join('\n\n');

      options.onPromptVisible?.(prompt, 'goal_turn');

      if (manualDriveController) {
        const admission = await awaitGoalOperation(options.signal, () =>
          manualDriveController.requestAction({
            action_id: `${goal.goalId}:turn:${turnNumber}`,
            kind: 'stream_assistant',
            title: 'Run the next goal turn',
            operation_id: `goal_turn:${turnNumber}`,
            execute: async () => ({ admitted: true }),
          })
        );
        if (manualDriveAdmissionBlocked(admission)) {
          const reason = `manual drive ${admission.status} before goal turn ${turnNumber}`;
          goal = pauseGoal(goal, reason, now);
          stream.emit(
            'turn_end',
            { goal_id: goal.goalId, turn: turnNumber, applied: 'manual_drive_blocked' },
            source
          );
          stream.emit(
            'status_update',
            { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
            source
          );
          break;
        }
      }

      let signal: GoalUpdateSignal | null = null;
      let forceStopTool: string | undefined;
      let manualDriveStopReason: string | undefined;

      // KD-02 mechanism 3 (wall-clock deadline): race the live turn against a
      // timer armed for the remaining budget. If the timer wins, the turn is
      // treated as cancelled — its eventual real resolution (if the backend
      // ever settles) is never awaited further or applied to the goal.
      const turnStartMs = wallClockScheduler.now();
      let result: GenerateWithToolsResult;
      const toolLoadingOptions = {
        ...buildToolLoadingOptions(options),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      let wallClockDeadlineHit = false;
      if (budgetLimits?.wallClockBudgetMs !== undefined) {
        const remainingMs =
          budgetLimits.wallClockBudgetMs - (goal.budgetStats?.wallClockMsUsed ?? 0);
        const deadline = armWallClockDeadline(wallClockScheduler, remainingMs);
        let raced: GenerateWithToolsResult | typeof WALL_CLOCK_DEADLINE;
        try {
          raced = await Promise.race([
            awaitGoalOperation(options.signal, () =>
              backend.generateWithTools!(prompt, tools, toolLoadingOptions)
            ),
            deadline.promise,
          ]);
        } finally {
          deadline.cancel();
        }
        if (raced === WALL_CLOCK_DEADLINE) {
          wallClockDeadlineHit = true;
          result = {};
        } else {
          result = raced as GenerateWithToolsResult;
        }
      } else {
        result = await awaitGoalOperation(options.signal, () =>
          backend.generateWithTools!(prompt, tools, toolLoadingOptions)
        );
      }

      if (wallClockDeadlineHit) {
        const reason = `goal budget reached: wall-clock budget ${budgetLimits!.wallClockBudgetMs}ms`;
        stream.emit(
          'status_update',
          { goal_event: 'budget_reached', goal_id: goal.goalId, reason },
          source
        );
        goal = blockGoalOnBudget(goal, reason, now);
        finalReport = undefined; // a truly cancelled call has no prose to report
        stream.emit(
          'turn_end',
          { goal_id: goal.goalId, turn: turnNumber, applied: 'wallclock_cancelled' },
          source
        );
        stream.emit(
          'status_update',
          { goal_event: 'blocked', goal_id: goal.goalId, terminal_reason: reason },
          source
        );
        break;
      }

      // PI-17: native provider deferred-tool responses are references, not
      // executable schemas. Resolve them through the same governed catalog
      // callback as explicit tool_search and add them only for the next turn;
      // the current turn's stable prefix remains unchanged.
      if (result.deferredToolReferences?.length && options.toolSearch) {
        const promoted: ToolDefinition[] = [];
        for (const reference of result.deferredToolReferences) {
          const query = String(reference || '').trim();
          if (!query) continue;
          const discovered = await awaitGoalOperation(options.signal, () =>
            options.toolSearch!(query, {
              goal,
              turnNumber,
              checkpointId,
            })
          );
          promoted.push(...addDiscoveredTools(tools, discovered, options.toolRole));
        }
        if (promoted.length > 0) {
          toolSearchAnnouncement = renderToolSearchResults(promoted);
          stream.emit(
            'status_update',
            {
              goal_event: 'deferred_tools_promoted',
              goal_id: goal.goalId,
              turn: turnNumber,
              tools: promoted.map((tool) => tool.name),
            },
            source
          );
        }
      }

      const thisTurnHadToolCalls = (result.toolCalls?.length ?? 0) > 0;
      if (budgetLimits) {
        const elapsedMs = wallClockScheduler.now() - turnStartMs;
        const tokens = estimateTurnTokens({ prompt, result });
        goal = accrueGoalBudgetUsage(goal, { tokens, turns: 1, wallClockMs: elapsedMs });
      }

      // Every tool call handled below leaves exactly one audit record (the
      // condition tool loops were approved on). Recording failures propagate:
      // an unauditable loop must not keep running tools.
      const servedBy =
        result.servedBy ??
        (typeof backendLabel === 'string' && backendLabel ? backendLabel : 'unknown');
      const recordToolCall = (call: ToolCall, status: GoalToolCallStatus, reason?: string) =>
        auditToolCall(
          buildGoalToolCallAuditEntry({
            actorId: auditActorId,
            goalId: goal.goalId,
            ...(options.missionId ? { missionId: options.missionId } : {}),
            turn: turnNumber,
            toolName: call.name,
            input: call.input,
            status,
            backend: servedBy,
            ...(reason ? { reason } : {}),
          })
        );
      for (const [toolIndex, call] of (result.toolCalls ?? []).entries()) {
        const decision = advanceToolCallRepeatGovernor(
          govState,
          call.name,
          call.input,
          options.repeatGovernorConfig
        );
        govState = decision.state;
        if (decision.should_force_stop) {
          forceStopTool = call.name;
          recordToolCall(call, 'refused', 'repeat_governor_force_stop');
          break;
        }
        let status: GoalToolCallStatus = 'ok';
        let reason: string | undefined;
        try {
          if (call.name === GOAL_UPDATE_TOOL_NAME) {
            const parsed = parseGoalUpdateSignal(call.input);
            if (parsed)
              signal = parsed; // last structured signal wins
            else [status, reason] = ['refused', 'invalid_goal_update'];
          } else if (call.name === CONTEXT_REWIND_TOOL_NAME) {
            const checkpoint = String((call.input as Record<string, unknown>).checkpoint_id ?? '');
            const lesson = String((call.input as Record<string, unknown>).lesson ?? '');
            // Existing guards (one-per-turn, external-effect, lesson length)
            // stay intact; the module emits its own context_rewind event.
            const rewind = rewindContext.rewindTo(checkpoint, lesson);
            if (!rewind.rewound) [status, reason] = ['refused', rewind.refusal ?? 'rewind_refused'];
          } else if (call.name === TOOL_SEARCH_TOOL_NAME && options.toolSearch) {
            const input = call.input as Record<string, unknown>;
            const query = String(input.query ?? '').trim();
            if (!query) throw new Error('[TOOL_SEARCH_INPUT] query is required.');
            const discovered = await awaitGoalOperation(options.signal, () =>
              options.toolSearch!(query, {
                goal,
                turnNumber,
                checkpointId,
              })
            );
            const added = addDiscoveredTools(tools, discovered, options.toolRole);
            toolSearchAnnouncement = renderToolSearchResults(added);
          } else if (options.executeTool) {
            const executeCurrentTool = () => {
              inFlightTool = call.name;
              return options.executeTool!(call, {
                goal,
                turnNumber,
                checkpointId,
                signal: options.signal,
              });
            };
            const exec = await awaitGoalOperation(options.signal, () =>
              manualDriveController
                ? manualDriveController.requestAction({
                    action_id: `${goal.goalId}:turn:${turnNumber}:tool:${toolIndex}:${call.name}`,
                    kind: 'execute_tool',
                    title: `Execute ${call.name}`,
                    operation_id: call.name,
                    requires_approval: true,
                    approval_payload: call.input,
                    execute: executeCurrentTool,
                  })
                : executeCurrentTool()
            );
            inFlightTool = undefined;
            if (manualDriveAdmissionBlocked(exec)) {
              manualDriveStopReason = `manual drive ${exec.status} before tool ${call.name}`;
              recordToolCall(call, 'refused', `manual_drive_${exec.status}`);
              break;
            }
            const toolExecution = exec as GoalToolExecution;
            const pairId = `${goal.goalId}:${turnNumber}:${toolIndex}`;
            rewindContext.append({
              role: 'tool_use',
              pairId,
              content: JSON.stringify({ name: call.name, input: call.input }).slice(0, 16_000),
            });
            rewindContext.append({
              role: 'tool_result',
              pairId,
              content:
                toolExecution.resultText.length > 16_000
                  ? `${toolExecution.resultText.slice(0, 16_000)}\n[tool result truncated at 16000 characters]`
                  : toolExecution.resultText,
            });
            if (toolExecution.externalEffect) {
              rewindContext.recordExternalEffect(toolExecution.effectDescription);
            }
            const outcome = advanceToolCallOutcomeGovernor(
              outcomeState,
              call.name,
              call.input,
              toolExecution,
              options.repeatGovernorConfig
            );
            outcomeState = outcome.state;
            if (outcome.made_progress)
              govState = { ...govState, streak: 0, last_signature: undefined };
            if (outcome.reminder) rewindContext.append({ role: 'user', content: outcome.reminder });
            if (outcome.should_force_stop) {
              forceStopTool = `${call.name} (result cycle period ${outcome.period})`;
              recordToolCall(call, 'ok', 'result_cycle_force_stop');
              break;
            }
          } else {
            [status, reason] = ['refused', 'no_executor'];
          }
        } catch (error) {
          // Only the error code is recorded: messages may echo tool input.
          const message = error instanceof Error ? error.message : String(error);
          const code =
            /^\[([A-Z0-9_]+)\]/.exec(message)?.[1] ??
            (error instanceof Error ? error.name : 'Error');
          recordToolCall(call, 'error', code);
          throw error;
        }
        recordToolCall(call, status, reason);
      }

      if (manualDriveStopReason) {
        goal = pauseGoal(goal, manualDriveStopReason, now);
        stream.emit(
          'turn_end',
          { goal_id: goal.goalId, turn: turnNumber, applied: 'manual_drive_blocked' },
          source
        );
        stream.emit(
          'status_update',
          { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
          source
        );
        break;
      }

      if (forceStopTool) {
        goal = pauseGoal(goal, `tool-call repeat governor force-stop on '${forceStopTool}'`, now);
        stream.emit(
          'status_update',
          { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
          source
        );
        break;
      }

      // A signal-less turn (prose only) is a `continue` — completion claims in
      // natural language never end the goal.
      const effectiveSignal: GoalUpdateSignal = signal ?? { status: 'continue' };
      const outcome = applyGoalUpdate(goal, effectiveSignal, {
        blockedPersistTurns: options.blockedPersistTurns,
        now,
      });
      goal = outcome.state;

      if (outcome.kind === 'complete') {
        stream.emit(
          'turn_end',
          { goal_id: goal.goalId, turn: turnNumber, applied: 'complete' },
          source
        );
        stream.emit('status_update', { goal_event: 'completed', goal_id: goal.goalId }, source);
        // `complete` is transient: clear the goal (goal clear).
        stream.emit('status_update', { goal_event: 'cleared', goal_id: goal.goalId }, source);
        break;
      }

      if (outcome.kind === 'blocked') {
        stream.emit(
          'turn_end',
          { goal_id: goal.goalId, turn: turnNumber, applied: 'blocked' },
          source
        );
        stream.emit(
          'status_update',
          {
            goal_event: 'blocked',
            goal_id: goal.goalId,
            terminal_reason: goal.terminalReason ?? '',
          },
          source
        );
        if (options.missionId) {
          // Escalate to the mission; the owner writes context.blockers via
          // mission_controller — the worker never mutates it directly.
          stream.emit(
            'mission_event',
            {
              kind: 'goal_blocked',
              goal_id: goal.goalId,
              blocker: goal.terminalReason ?? '',
            },
            source
          );
          try {
            options.reportBlockerToMission?.(goal);
          } catch (err) {
            logger.warn(
              `[goal-driver] reportBlockerToMission failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        break;
      }

      if (outcome.kind === 'blocked_rejected') {
        stream.emit(
          'status_update',
          {
            goal_event: 'blocked_rejected',
            goal_id: goal.goalId,
            blocked_streak: outcome.blockedStreak,
            blocked_threshold: outcome.blockedThreshold,
          },
          source
        );
        goal = incrementGoalTurn(goal, now);
        stream.emit(
          'turn_end',
          { goal_id: goal.goalId, turn: turnNumber, applied: 'blocked_rejected' },
          source
        );
        if (await maybeTerminateOnBudget(result, thisTurnHadToolCalls)) break;
        if (
          await awaitGoalOperation(options.signal, () =>
            options.shouldStopAfterTurn?.({ goal, turnNumber })
          )
        ) {
          goal = pauseGoal(goal, `cooperative yield requested after turn ${turnNumber}`, now);
          stream.emit(
            'status_update',
            { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
            source
          );
          break;
        }
        continue;
      }

      // continue
      goal = incrementGoalTurn(goal, now);
      stream.emit(
        'turn_end',
        { goal_id: goal.goalId, turn: turnNumber, applied: 'continue' },
        source
      );
      if (await maybeTerminateOnBudget(result, thisTurnHadToolCalls)) break;
      if (
        await awaitGoalOperation(options.signal, () =>
          options.shouldStopAfterTurn?.({ goal, turnNumber })
        )
      ) {
        goal = pauseGoal(goal, `cooperative yield requested after turn ${turnNumber}`, now);
        stream.emit(
          'status_update',
          { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
          source
        );
        break;
      }
    }

    if (goal.state === 'active') {
      // Hit the safety bound with the goal still active: technical pause.
      goal = pauseGoal(goal, `max turns reached (${maxTurns})`, now);
      stream.emit(
        'status_update',
        { goal_event: 'paused', goal_id: goal.goalId, reason: goal.terminalReason ?? '' },
        source
      );
    }
  } catch (error) {
    if (!options.signal?.aborted) throw error;
    if (inFlightTool) {
      rewindContext.recordExternalEffect('Cancellation left an in-flight tool outcome unconfirmed');
    }
    goal = pauseGoal(
      goal,
      'cancellation requested; in-flight outcome requires reconciliation',
      now
    );
    stream.emit(
      'status_update',
      {
        goal_event: 'paused',
        goal_id: goal.goalId,
        reason: goal.terminalReason ?? '',
      },
      source
    );
  } finally {
    manualDriveController?.cancel();
    for (const off of unregister) {
      try {
        off();
      } catch {
        /* registry cleanup is best-effort */
      }
    }
  }

  return {
    goalId: goal.goalId,
    finalState: goal.state,
    goal,
    turnsRun,
    rewindCount: rewindContext.rewindCount,
    persisted: serializeGoalStateForPersistence(goal),
    ...(finalReport !== undefined ? { finalReport } : {}),
  };
}
