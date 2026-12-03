import { randomUUID } from 'node:crypto';
import { getA2ARoute } from '../mesh/a2a-route-port.js';
import { logger } from '../core.js';
import { deriveAgentNhiId } from './agent-identity.js';
import { resolveAssumedRole } from '../authority.js';
import {
  appendDelegationLink,
  assertChainAttenuation,
  buildDelegationLink,
  DelegationAttenuationError,
  embedDelegationChainInContext,
  extractDelegationChainFromContext,
  type DelegationCapabilityTier,
} from '../mission/delegation-chain.js';
import { redactCollaborationSummary } from './agent-collaboration-events.js';
import { pathResolver } from '../path-resolver.js';
import { assertSafeRepositoryPath, safeExistsSync } from '../secure-io.js';
import { readJsonIfPresent } from '../foundation/json.js';
import {
  SUBAGENT_PROFILE_CLI_TOOLS,
  describeSubagentCapabilityCatalog,
  getSubagentCapabilityProfile,
  listSubagentCapabilityProfileNames,
  type SubagentCapabilityProfile,
} from '../workforce/subagent-capability-profiles.js';
import {
  advanceToolCallRepeatGovernor,
  createToolCallRepeatGovernorState,
  type ToolCallRepeatGovernorState,
} from '../tool/tool-call-repeat-governor.js';
import {
  getDefaultWorkerEventStream,
  type WorkerEventSource,
  type WorkerEventStream,
} from '../workforce/worker-event-stream.js';
import {
  withDelegationSlot,
  withWallClockBudget,
  wireDelegationKillSwitchIntegration,
} from '../mission/delegation-concurrency.js';
import { providerIdForReasoningIdentifier } from '../provider/provider-egress-gate.js';
import type {
  ReasoningBackend,
  ReasoningCallOptions,
  ReasoningTextStream,
  ToolDefinition,
  GenerateWithToolsResult,
} from '../reasoning/reasoning-backend.js';
import {
  createDelegationHandle,
  type DelegationHandle,
} from '../workforce/delegated-task-observability.js';
import { runOpPreflight } from '../pipeline/op-preflight.js';
import { ensureDefaultOpPreflight } from '../pipeline/op-preflight-defaults.js';
import { recordGovernanceAction } from '../governance/governance-action-recorder.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { projectDelegationResult } from './delegation-result-projection.js';
import { getUsageAttribution, type UsageAttribution } from '../finance/usage-accounting.js';

/** Default tier for an in-session delegation that does not name one (backward compatible). */
const DEFAULT_SUBAGENT_PROFILE = 'implementer';

/**
 * XP-06: best-effort provider id for concurrency/budget bucketing. An
 * unresolved backend name shares the 'unknown' bucket (still governed by the
 * global cap) rather than skipping governance entirely.
 */
function resolveDelegationProvider(backend: ReasoningBackend): string {
  return providerIdForReasoningIdentifier(backend.name) ?? 'unknown';
}

/**
 * XP-06 choke point shared by all three dispatchers: a global + per-provider
 * concurrency semaphore and a wall-clock budget around the same unit of
 * work each `dispatch()` implementation already did. See
 * `delegation-concurrency.ts` for the "why env config, why no real child
 * handle yet" design notes.
 *
 * Abort / expiry: this budget has no child handle, so by default it waits
 * (`awaitOperationOnStop`, bounded by 2 × KYBERION_DELEGATION_KILL_GRACE_MS +
 * margin) for `fn` to settle before rejecting — the slot is released only
 * after the adapter's own SIGTERM → SIGKILL stop has finished, and the
 * rejection carries the adapter's child-exit observation (or
 * `child_exit=unconfirmed` after the bound). `delegation_abort_wait:
 * 'immediate'` restores the immediate rejection.
 */
function dispatchWithConcurrencyGovernance(
  backend: ReasoningBackend,
  options: ReasoningCallOptions | undefined,
  fn: (options?: ReasoningCallOptions) => Promise<string>,
  nativeProgress = false
): Promise<string> {
  // Fire-and-forget, memoized — cheap after the first call.
  wireDelegationKillSwitchIntegration();
  const provider = resolveDelegationProvider(backend);
  if (
    options?.delegation_execution === 'continuous' &&
    (!nativeProgress || !backend.getNativeSubagentAdopter?.()?.supportsSemanticProgress)
  ) {
    return Promise.reject(
      new Error(
        '[DELEGATION_PROGRESS_UNSUPPORTED] Continuous execution requires semantic provider progress'
      )
    );
  }
  return withDelegationSlot({ provider }, () =>
    withWallClockBudget(
      {
        provider,
        signal: options?.signal,
        inactivity: options?.delegation_inactivity,
        executionMode: options?.delegation_execution,
        // This budget has no child handle; the adapter below it does. On abort
        // or expiry, hold the slot until the adapter has stopped its child
        // (bounded), unless the caller opted out of waiting.
        awaitOperationOnStop: options?.delegation_abort_wait !== 'immediate',
      },
      async (signal, canAcceptResult) => {
        const result = await fn({ ...options, signal });
        if (!canAcceptResult()) {
          throw new Error('[DELEGATION_CANCELLED] result arrived after cancellation');
        }
        return projectDelegationResult(result, {
          ...options?.delegation_result,
          canAcceptResult,
          ...(options?.constrainedSampling ? { format: 'structured' as const } : {}),
          artifactScope:
            options?.delegation_result?.artifactScope ??
            (options?.prompt_visibility
              ? {
                  mission: options.prompt_visibility.missionId,
                  task: options.prompt_visibility.taskId,
                }
              : undefined),
        });
      }
    )
  );
}

/**
 * AC-01: `resolveDelegationProvider` always resolves (falling back to the
 * shared 'unknown' bucket) because XP-06 needs a bucket even when the
 * provider is not recognized. Observability wants the opposite default —
 * omit the field rather than emit a meaningless 'unknown' — so this narrows
 * it to "known or absent".
 */
function resolveKnownDelegationProvider(backend: ReasoningBackend): string | undefined {
  const provider = resolveDelegationProvider(backend);
  return provider === 'unknown' ? undefined : provider;
}

/**
 * AC-01: best-effort ambient mission id for the emitted worker-event
 * envelope's `source`. Neither `ReasoningCallOptions` nor `DelegationChain`
 * carry a mission id at this seam, so the only non-guessed source is the
 * shared "current mission focus" file every mission-aware process already
 * reads/writes (see `mission-system.ts` `buildMissionSystem`,
 * `mission-state.ts` `readFocusedMissionId`/`writeFocusedMissionId`).
 *
 * This reads the file directly instead of calling `mission-state.ts`'s
 * `readFocusedMissionId`: `mission-state.ts` imports `governance.ts`, whose
 * own dependency chain (`approval-store.ts` → ... →
 * `mission-workitem-dispatch-review.ts`) re-imports this very module,
 * which would turn a single new import into a runtime cycle that the
 * `check_module_boundaries.ts` SCC ratchet fails on. Best-effort by design:
 * a missing file, unreadable file or malformed JSON all yield `undefined`
 * rather than a guess (never the governed-catalog schema validation that
 * `readFocusedMissionId` applies — this is observability metadata, not a
 * governed read).
 */
function resolveAmbientMissionIdForEvents(): string | undefined {
  try {
    const focusPath = pathResolver.shared('runtime/current_mission_focus.json');
    if (!safeExistsSync(focusPath)) return undefined;
    const parsed = readJsonIfPresent<{ mission_id?: unknown }>(assertSafeRepositoryPath(focusPath));
    const missionId = typeof parsed?.mission_id === 'string' ? parsed.mission_id.trim() : '';
    return missionId ? missionId.toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * AC-01: matches the placeholder actor `propagateDelegationChainThroughContext`
 * stamps for a sub-worker that has no durable identity yet
 * (`subagent:<dispatcher>:<tier>`, e.g. `subagent:harness-subagent:implementer`).
 */
const SUBAGENT_PLACEHOLDER_ACTOR_PATTERN = /^subagent:[^:]+:[^:]+$/;

/**
 * AC-01: the requesting/parent actor for the dispatch about to run, read
 * from a delegation chain already embedded in `context` (see
 * `delegation-chain.ts`). Absent, empty or malformed chains all yield
 * `undefined` (never guessed); `propagateDelegationChainThroughContext`
 * already fails the whole dispatch closed on a malformed chain before any
 * dispatcher runs, so this only ever sees a well-formed chain or none.
 *
 * In the main production path (`DispatchingReasoningBackend.delegateTask`),
 * `propagateDelegationChainThroughContext` has already appended *this
 * dispatch's own* sub-worker placeholder link
 * (`subagent:<dispatcher>:<tier>`) as the chain's last actor BEFORE calling
 * `dispatch()` — so "last actor" there names the child about to run, not
 * its parent. When the last link looks like that placeholder and a prior
 * link exists, walk back one hop to the actor that actually requested this
 * delegation (which may itself be a placeholder for a nested delegation —
 * acceptable, since that nested placeholder is a real distinct parent
 * agent from this dispatch's point of view).
 */
function resolveParentAgentIdFromContext(context: string | undefined): string | undefined {
  const extracted = extractDelegationChainFromContext(context);
  if (extracted.malformed || !extracted.chain || extracted.chain.length === 0) return undefined;
  const chain = extracted.chain;
  const lastActor = chain[chain.length - 1]?.actor;
  if (lastActor && SUBAGENT_PLACEHOLDER_ACTOR_PATTERN.test(lastActor) && chain.length > 1) {
    return chain[chain.length - 2]?.actor;
  }
  return lastActor;
}

/** AC-01: first 120 chars of the instruction, redacted the same way the shared collaboration projection redacts summaries — this is observability-only text and must never leak secrets either. */
function summarizeInstructionForEvents(instruction: string): string {
  return redactCollaborationSummary(instruction.slice(0, 120));
}

/**
 * AC-01: one `delegation_id` correlates every `subagent_begin` /
 * `subagent_end` / `subagent_unavailable` envelope for a single dispatch
 * (KC-02 worker-event stream). Constructed once per `dispatch()` call and
 * threaded through every emit site for that call.
 */
interface DelegationObservability {
  readonly delegationId: string;
  readonly startedAtMs: number;
  /** Envelope `source`; `undefined` when neither mission nor parent agent is known. */
  readonly source: WorkerEventSource | undefined;
  /** Fields common to begin/end/unavailable for this one dispatch. */
  readonly sharedFields: Record<string, unknown>;
}

function beginDelegationObservability(
  instruction: string,
  context: string | undefined,
  backend: ReasoningBackend,
  teamRole: string
): DelegationObservability {
  const delegationId = randomUUID();
  const parentAgentId = resolveParentAgentIdFromContext(context);
  const provider = resolveKnownDelegationProvider(backend);
  const missionId = resolveAmbientMissionIdForEvents();
  const sharedFields: Record<string, unknown> = {
    delegation_id: delegationId,
    team_role: teamRole,
    // NI-03/AC-04: synthesized child identity — a process-spawned or
    // generic-runtime sub-agent has no durable identity at this seam (see
    // `propagateDelegationChainThroughContext`'s doc comment). Stays the
    // same value on both `subagent_begin` and `subagent_end` so the
    // projection sees one agent node per delegation; a native identity (when
    // known) is carried separately in the existing `thread_id` field, never
    // by overriding `agent_id`.
    agent_id: `${teamRole}:${delegationId.slice(0, 8)}`,
    instruction_summary: summarizeInstructionForEvents(instruction),
    ...(parentAgentId ? { parent_agent_id: parentAgentId } : {}),
    ...(provider ? { provider } : {}),
  };
  const source: WorkerEventSource = {};
  if (missionId) source.mission_id = missionId;
  // Per the multi-provider co-execution / EV-09 envelope contract: `source.agent_id`
  // names the *emitting* actor (the parent doing the dispatching), distinct
  // from `payload.agent_id` which names the child being spawned.
  if (parentAgentId) source.agent_id = parentAgentId;
  return {
    delegationId,
    startedAtMs: Date.now(),
    source: Object.keys(source).length > 0 ? source : undefined,
    sharedFields,
  };
}

/**
 * AC-01: end-only fields — `elapsed_ms`. `agent_id` is intentionally left
 * as-is from `obs.sharedFields` (the synthesized child id, stable across
 * begin/end); a native identity is carried separately via the existing
 * `thread_id` field so the projection never sees two different agent nodes
 * for one delegation.
 */
function endDelegationFields(obs: DelegationObservability): Record<string, unknown> {
  return {
    ...obs.sharedFields,
    elapsed_ms: Date.now() - obs.startedAtMs,
  };
}

/**
 * Best-effort broadcast shared by every dispatcher that reports
 * `subagent_*` events — a broken/absent stream must never break dispatch.
 */
function emitDelegationEvent(
  stream: WorkerEventStream,
  type: 'subagent_begin' | 'subagent_end' | 'subagent_unavailable',
  payload: Record<string, unknown>,
  source?: WorkerEventSource
): void {
  try {
    stream.emit(type, payload, source);
  } catch {
    // Event stream projection is best-effort; it must never break dispatch.
  }
}

/** Preserve the legacy two-argument call shape when no routing options exist. */
function delegateWithOptions(
  backend: ReasoningBackend,
  instruction: string,
  context: string | undefined,
  options?: ReasoningCallOptions
): Promise<string> {
  return options
    ? backend.delegateTask(instruction, context, options)
    : backend.delegateTask(instruction, context);
}

/**
 * Agent dispatch (agent-runtime plane).
 *
 * "How a task is handed to a sub-agent" is an orchestration concern, distinct from
 * "how a single agent thinks" (the {@link ReasoningBackend} cognition substrate).
 * A dispatcher decides *where* delegated work runs — spawn a fresh CLI/SDK child, or
 * route it to an in-process agent over the A2A bridge — without re-implementing the
 * reasoning interface. The reasoning backend's `delegateTask` is just the public
 * entry point; it pass-throughs to the selected dispatcher.
 */
export interface AgentDispatcher {
  readonly name: string;
  /**
   * Hand a task to a sub-agent and return its result.
   * `backend` is the cognition substrate available for planning the dispatch
   * (tool-use) and as a delegation fallback. `options` is the same call-level
   * options bag `ReasoningBackend.delegateTask` already accepts (role/profile
   * hint, budget, ...); it is optional so every pre-existing dispatcher
   * implementation (which predates this parameter) remains a valid
   * implementation without change — CT-02 backward compatibility.
   */
  dispatch(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string>;
}

/**
 * Default strategy: delegate via the backend's own (process/SDK-spawning) `delegateTask`.
 * This is what every install does unless an in-session strategy is selected.
 */
export class ProcessSpawnDispatcher implements AgentDispatcher {
  readonly name = 'process-spawn';

  dispatch(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    return dispatchWithConcurrencyGovernance(backend, options, (governedOptions) =>
      this.dispatchInner(instruction, context, backend, governedOptions)
    );
  }

  /**
   * AC-01: begin/end observability around the same call this dispatcher has
   * always made — dispatch args, ordering and result are unchanged; only
   * the KC-02 worker-event envelope around it is new. `ProcessSpawnDispatcher`
   * never fails closed on its own (no adopter/runtime concept), so it never
   * has a `subagent_unavailable` case to report.
   */
  private async dispatchInner(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    const stream = getDefaultWorkerEventStream();
    const teamRole = resolveDelegationTier(options);
    const obs = beginDelegationObservability(instruction, context, backend, teamRole);

    emitDelegationEvent(
      stream,
      'subagent_begin',
      { dispatcher: this.name, profile: teamRole, ...obs.sharedFields },
      obs.source
    );

    try {
      const result = await delegateWithOptions(backend, instruction, context, options);
      emitDelegationEvent(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: teamRole,
          status: 'success',
          ...endDelegationFields(obs),
        },
        obs.source
      );
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emitDelegationEvent(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: teamRole,
          status: 'failure',
          error: message,
          ...endDelegationFields(obs),
        },
        obs.source
      );
      throw err;
    }
  }
}

/**
 * In-process strategy (prototype): ask the backend (via tool use) which sub-agent to
 * invoke, then route the task over the A2A bridge to that agent's session — no new
 * CLI/SDK process is spawned. Falls back to {@link ProcessSpawnDispatcher} when the
 * base backend cannot do tool-use.
 *
 * NOTE: this is the relocated former `InSessionReasoningBackend`. It was never a
 * reasoning backend (13 of its methods threw "Not implemented"); its only real job is
 * dispatch, which is why it lives here in the agent-runtime plane.
 */
export class InSessionDispatcher implements AgentDispatcher {
  readonly name = 'in-session';
  private readonly fallback = new ProcessSpawnDispatcher();
  /** KC-01: consecutive identical invoke_agent calls across dispatches. */
  private repeatGovernor: ToolCallRepeatGovernorState = createToolCallRepeatGovernorState();
  private pendingRepeatReminder: string | undefined;

  dispatch(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    return dispatchWithConcurrencyGovernance(backend, options, (governedOptions) =>
      this.dispatchInner(instruction, context, backend, governedOptions)
    );
  }

  private async dispatchInner(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    logger.info('[agent-dispatch:in-session] Initiating in-session delegation for task...');

    if (!backend.generateWithTools) {
      logger.warn(
        '[agent-dispatch:in-session] Base backend lacks generateWithTools — falling back to process-spawn delegation.'
      );
      // XP-06: call the backend directly rather than `this.fallback.dispatch`
      // — `dispatchInner` already runs inside `dispatchWithConcurrencyGovernance`
      // (see `dispatch()` above), and `ProcessSpawnDispatcher.dispatch` applies
      // that same governance itself; nesting the two would double-count (and,
      // under a saturated per-provider cap, self-deadlock: the outer slot
      // would never free while waiting on an inner acquire from the same pool).
      return delegateWithOptions(backend, instruction, context, options);
    }

    // KD-05: the tier catalog is rebuilt from the registry on every dispatch,
    // so the model always sees the current tier list — no manual sync
    // between subagent-capability-profiles.ts and this description.
    const invokeAgentTool: ToolDefinition = {
      name: 'invoke_agent',
      description: [
        "Invoke a specialized sub-agent (e.g., 'codebase_investigator', 'generalist') to perform a complex task.",
        'Choose the least-privileged agent_profile tier that can do the job:',
        describeSubagentCapabilityCatalog(),
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          agent_name: { type: 'string' },
          prompt: { type: 'string', description: 'Detailed instruction for the sub-agent' },
          agent_profile: {
            type: 'string',
            enum: listSubagentCapabilityProfileNames(),
            description: `Capability tier the sub-agent runs under (KD-05). Defaults to "${DEFAULT_SUBAGENT_PROFILE}" when omitted.`,
          },
        },
        required: ['agent_name', 'prompt'],
      },
    };

    const systemPrompt = [
      "You are a delegating orchestrator. You MUST use the 'invoke_agent' tool to accomplish the following task.",
      'Do NOT attempt to solve it directly.',
    ].join('\n');

    const reminderBlock = this.pendingRepeatReminder
      ? `\n\n<system-reminder>${this.pendingRepeatReminder}</system-reminder>`
      : '';
    const fullPrompt = `${systemPrompt}\n\nTask: ${instruction}\nContext: ${context || 'none'}${reminderBlock}`;
    this.pendingRepeatReminder = undefined;

    try {
      const result = await backend.generateWithTools(fullPrompt, [invokeAgentTool], options);
      const toolCall = result.toolCalls?.find((tc) => tc.name === 'invoke_agent');
      if (toolCall) {
        const decision = advanceToolCallRepeatGovernor(
          this.repeatGovernor,
          'invoke_agent',
          toolCall.input
        );
        this.repeatGovernor = decision.state;
        if (decision.should_force_stop) {
          // A dead-end delegation loop: break it with a fresh process-spawn
          // child (new context, new judgment) instead of re-routing in-session.
          logger.error(
            `[agent-dispatch:in-session] invoke_agent repeated ${decision.streak}x with identical arguments — breaking the loop via process-spawn fallback.`
          );
          recordGovernanceAction(
            'agent-dispatch:in-session',
            'tool_call_repeat_force_stop',
            `invoke_agent streak=${decision.streak}`,
            true
          );
          this.repeatGovernor = createToolCallRepeatGovernorState();
          // XP-06: see the comment on the other fallback path above — call
          // the backend directly to avoid nesting concurrency governance.
          return delegateWithOptions(backend, instruction, context, options);
        }
        if (decision.reminder) {
          logger.warn(`[agent-dispatch:in-session] [repeat-governor] ${decision.reminder}`);
          this.pendingRepeatReminder = decision.reminder;
        }
        const agentName = String(toolCall.input.agent_name || 'generalist');
        const requestedPrompt = String(toolCall.input.prompt || instruction);
        // KD-05: resolve the chosen capability tier and prefix the sub-agent's
        // prompt with its tier-appropriate system prompt. This is the
        // instruction-level half of tier containment; the enforcement-level
        // half is assertSubagentOpAllowed, called by op execution call sites
        // (e.g. secure-io / actuator invocation) once they know the active
        // delegation's tier. An unrecognized tier degrades to the default
        // rather than failing the whole dispatch — the model picking a bad
        // enum value should not brick delegation, but it never widens agency
        // (the default tier is the least-privileged full-write tier only in
        // the sense that it is the historical default before KD-05 existed).
        const requestedProfileName = String(
          toolCall.input.agent_profile || DEFAULT_SUBAGENT_PROFILE
        );
        let profileName = requestedProfileName;
        try {
          getSubagentCapabilityProfile(requestedProfileName);
        } catch {
          logger.warn(
            `[agent-dispatch:in-session] Unknown agent_profile "${requestedProfileName}" — falling back to "${DEFAULT_SUBAGENT_PROFILE}".`
          );
          profileName = DEFAULT_SUBAGENT_PROFILE;
        }
        const profile = getSubagentCapabilityProfile(profileName);
        const agentPrompt = `${profile.systemPromptPrefix}\n\n${requestedPrompt}`;
        logger.info(
          `[agent-dispatch:in-session] LLM chose to invoke sub-agent: ${agentName} (tier: ${profile.name})`
        );
        const subResult = await this.routeToSubAgent(agentName, agentPrompt);
        return `[In-Session Rollup] Sub-agent '${agentName}' completed the task.\nSummary: ${subResult}`;
      }
      return result.text || 'No tool called';
    } catch (err: any) {
      logger.error(`[agent-dispatch:in-session] Delegation failed: ${err?.message ?? err}`);
      throw err;
    }
  }

  /** Route the task to a sub-agent within the same process via the A2A bridge. */
  private async routeToSubAgent(agentName: string, prompt: string): Promise<string> {
    logger.info(`[agent-dispatch:in-session] Waking up sub-agent: ${agentName} via A2A Bridge...`);
    const route = getA2ARoute();
    if (!route) {
      throw new Error('[A2A_ROUTE_UNAVAILABLE] A2A route is not registered');
    }
    const response = await route({
      a2a_version: '1.1',
      header: {
        msg_id: `insession-${Date.now()}`,
        sender: 'orchestrator',
        receiver: agentName,
        performative: 'request',
      },
      payload: { content: prompt },
    });
    return typeof response.payload === 'object'
      ? JSON.stringify(response.payload)
      : String(response.payload || 'Sub-agent returned no data.');
  }
}

/**
 * Provider-neutral runtime seam retained for generic harness integrations.
 * Provider-native implementations should use `NativeSubagentAdopter` instead;
 * this module never loads or names a provider SDK.
 */
export interface HarnessSubagentRuntime {
  runTask: (params: HarnessSubagentTaskRequest) => Promise<HarnessSubagentTaskResult>;
  buildGovernedAgentSystemPrompt: (input: { base: string; missionContext?: string }) => string;
  buildKyberionMcpServerConfig: () => Record<string, unknown>;
  createKyberionCanUseTool: () => unknown;
  /** Advisory allowlist ceiling; the runtime owns the real enforcement. */
  allowedTools: readonly string[];
}

export interface HarnessSubagentTaskRequest {
  systemPrompt: string;
  userPrompt: string;
  mcpServers: Record<string, unknown>;
  allowedTools: readonly string[];
  canUseTool: unknown;
}

export interface HarnessSubagentTaskResult {
  text: string;
}

/** Intersect a KD-05 tier's CLI tool projection with the governed ceiling. */
function resolveHarnessAllowedTools(
  profileName: string,
  governedCeiling: readonly string[]
): string[] {
  const tierTools =
    SUBAGENT_PROFILE_CLI_TOOLS[profileName] ?? SUBAGENT_PROFILE_CLI_TOOLS[DEFAULT_SUBAGENT_PROFILE];
  return tierTools.filter((tool) => governedCeiling.includes(tool));
}

export interface HarnessSubagentDispatcherDeps {
  /**
   * Optional provider-neutral runtime seam for legacy/generic harnesses.
   * Provider-native implementations should use `NativeSubagentAdopter`
   * instead; the dispatcher does not load or name a provider SDK.
   */
  loadRuntime?: () => Promise<HarnessSubagentRuntime>;
}

/**
 * CT-02: dispatches delegated tasks through a provider-neutral governed runtime
 * or a `NativeSubagentAdopter`, applying a KD-05
 * capability profile: the profile's `allowedOps` tier is projected onto the
 * SDK's `allowedTools` (intersected with `GOVERNED_AGENT_ALLOWED_TOOLS`,
 * which stays the real ceiling — `canUseTool` enforces it) and its
 * `systemPromptPrefix` is prepended to the sub-agent's system prompt.
 *
 * Selected via `KYBERION_HARNESS_SUBAGENT=1` (see {@link maybeWrapWithDispatcher}).
 * Backends may adopt a provider-native surface through the
 * `NativeSubagentAdopter` contract. If a backend marks native adoption as
 * required but its adopter is unavailable, the dispatcher emits
 * `subagent_unavailable` and fails closed rather than pretending that a
 * process-spawn delegation was native.
 */
export class HarnessSubagentDispatcher implements AgentDispatcher {
  readonly name = 'harness-subagent';
  /** Typed as the interface (not the concrete class) so the 4-arg dispatch call below type-checks. */
  private readonly fallback: AgentDispatcher = new ProcessSpawnDispatcher();
  private readonly loadRuntime?: () => Promise<HarnessSubagentRuntime>;

  constructor(deps: HarnessSubagentDispatcherDeps = {}) {
    this.loadRuntime = deps.loadRuntime;
  }

  dispatch(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    return dispatchWithConcurrencyGovernance(
      backend,
      options,
      (governedOptions) => this.dispatchInner(instruction, context, backend, governedOptions),
      true
    );
  }

  private async dispatchInner(
    instruction: string,
    context: string | undefined,
    backend: ReasoningBackend,
    options?: ReasoningCallOptions
  ): Promise<string> {
    const stream = getDefaultWorkerEventStream();
    const profile = this.resolveProfile(options);
    // AC-01: one delegation_id correlates every event this dispatch emits.
    const obs = beginDelegationObservability(instruction, context, backend, profile.name);

    this.emit(
      stream,
      'subagent_begin',
      { dispatcher: this.name, profile: profile.name, ...obs.sharedFields },
      obs.source
    );

    const nativeAdopter = backend.getNativeSubagentAdopter?.();
    if (nativeAdopter) {
      try {
        const result = await nativeAdopter.dispatch(instruction, context, {
          ...options,
          profile: profile.name,
        });
        const nativeInfo = nativeHarnessEventFields(nativeAdopter.id, nativeAdopter.getInfo?.());
        this.emit(
          stream,
          'subagent_end',
          {
            dispatcher: this.name,
            adopter_id: nativeAdopter.id,
            profile: profile.name,
            status: 'success',
            native: true,
            ...endDelegationFields(obs),
            ...nativeInfo,
          },
          obs.source
        );
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith('[SUBAGENT_UNAVAILABLE]')) {
          this.emitUnavailable(stream, profile.name, message, obs, nativeAdopter.id);
        } else {
          this.emit(
            stream,
            'subagent_end',
            {
              dispatcher: this.name,
              adopter_id: nativeAdopter.id,
              profile: profile.name,
              status: 'failure',
              error: message,
              ...endDelegationFields(obs),
            },
            obs.source
          );
        }
        throw err;
      }
    }

    if (backend.requiresNativeSubagent?.()) {
      const reason =
        'The selected backend requires a native subagent adopter, but none is available.';
      this.emitUnavailable(stream, profile.name, reason, obs);
      throw new Error(`[SUBAGENT_UNAVAILABLE] ${reason}`);
    }

    if (!this.loadRuntime) {
      const reason = 'No provider-native adopter or governed runtime is configured.';
      this.emit(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: profile.name,
          status: 'fallback',
          fallback_to: this.fallback.name,
          reason,
          ...endDelegationFields(obs),
        },
        obs.source
      );
      return delegateWithOptions(backend, instruction, context, options);
    }

    let runtime: HarnessSubagentRuntime;
    try {
      runtime = await this.loadRuntime();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        `[agent-dispatch:harness-subagent] Agent SDK unavailable (${message}) — falling back to process-spawn delegation.`
      );
      this.emit(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: profile.name,
          status: 'fallback',
          fallback_to: this.fallback.name,
          reason: message,
          ...endDelegationFields(obs),
        },
        obs.source
      );
      // XP-06: call the backend directly rather than `this.fallback.dispatch`
      // — this method already runs inside `dispatchWithConcurrencyGovernance`
      // (see `dispatch()` below), and nesting it via `ProcessSpawnDispatcher`
      // would double-wrap (and risk self-deadlock under a saturated
      // per-provider cap). `this.fallback` is kept only for its `.name`.
      return delegateWithOptions(backend, instruction, context, options);
    }

    try {
      const result = await runtime.runTask({
        systemPrompt: runtime.buildGovernedAgentSystemPrompt({
          base: profile.systemPromptPrefix,
          missionContext: context,
        }),
        userPrompt: `Task: ${instruction}`,
        mcpServers: runtime.buildKyberionMcpServerConfig(),
        allowedTools: resolveHarnessAllowedTools(profile.name, runtime.allowedTools),
        canUseTool: runtime.createKyberionCanUseTool(),
      });
      this.emit(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: profile.name,
          status: 'success',
          ...endDelegationFields(obs),
        },
        obs.source
      );
      return result.text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[agent-dispatch:harness-subagent] Delegation failed: ${message}`);
      this.emit(
        stream,
        'subagent_end',
        {
          dispatcher: this.name,
          profile: profile.name,
          status: 'failure',
          error: message,
          ...endDelegationFields(obs),
        },
        obs.source
      );
      throw err;
    }
  }

  /**
   * KD-05 tier resolution: `options.profile` (falling back to `options.role`
   * for callers that only set the governed-role hint) names the tier;
   * unset or unrecognized both degrade to the historical default
   * ({@link DEFAULT_SUBAGENT_PROFILE}) rather than failing the dispatch —
   * matching {@link InSessionDispatcher}'s own degrade-not-fail rule.
   */
  private resolveProfile(options?: ReasoningCallOptions): SubagentCapabilityProfile {
    const requested = options?.profile || options?.role || DEFAULT_SUBAGENT_PROFILE;
    try {
      return getSubagentCapabilityProfile(requested);
    } catch {
      logger.warn(
        `[agent-dispatch:harness-subagent] Unknown profile "${requested}" — falling back to "${DEFAULT_SUBAGENT_PROFILE}".`
      );
      return getSubagentCapabilityProfile(DEFAULT_SUBAGENT_PROFILE);
    }
  }

  private emit(
    stream: WorkerEventStream,
    type: 'subagent_begin' | 'subagent_end' | 'subagent_unavailable',
    payload: Record<string, unknown>,
    source?: WorkerEventSource
  ): void {
    emitDelegationEvent(stream, type, payload, source);
  }

  private emitUnavailable(
    stream: WorkerEventStream,
    profile: string,
    reason: string,
    obs: DelegationObservability,
    adopterId?: string
  ): void {
    logger.warn(`[agent-dispatch:harness-subagent] Native subagent unavailable: ${reason}`);
    this.emit(
      stream,
      'subagent_unavailable',
      {
        dispatcher: this.name,
        profile,
        ...(adopterId ? { adopter_id: adopterId } : {}),
        reason,
        fallback_allowed: false,
        native_unavailable: true,
        ...obs.sharedFields,
      },
      obs.source
    );
  }
}

function nativeHarnessEventFields(
  adopterId: string,
  info: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!info) return { adopter_id: adopterId };
  return {
    adopter_id: adopterId,
    ...(typeof info.provider === 'string' ? { provider: info.provider } : {}),
    ...(typeof info.parentThreadId === 'string' ? { parent_thread_id: info.parentThreadId } : {}),
    ...(typeof info.threadId === 'string' ? { thread_id: info.threadId } : {}),
    ...(typeof info.turnId === 'string' ? { turn_id: info.turnId } : {}),
    ...(typeof info.forked === 'boolean' ? { native_fork: info.forked } : {}),
    ...(typeof info.mode === 'string' ? { native_mode: info.mode } : {}),
    ...(info.effort === 'low' ||
    info.effort === 'medium' ||
    info.effort === 'high' ||
    info.effort === 'ultra'
      ? { effort: info.effort }
      : {}),
    ...(typeof info.totalCostUsd === 'number' ? { total_cost_usd: info.totalCostUsd } : {}),
    ...(typeof info.numTurns === 'number' ? { num_turns: info.numTurns } : {}),
  };
}

/**
 * NI-03: resolve the KD-05 tier this delegation runs under, mirroring
 * {@link HarnessSubagentDispatcher}'s degrade-not-fail rule (`options.profile`
 * > `options.role` > default; unknown names degrade to the default).
 */
function resolveDelegationTier(options?: ReasoningCallOptions): DelegationCapabilityTier {
  const requested = options?.profile || options?.role || DEFAULT_SUBAGENT_PROFILE;
  try {
    return getSubagentCapabilityProfile(requested).name as DelegationCapabilityTier;
  } catch {
    return DEFAULT_SUBAGENT_PROFILE as DelegationCapabilityTier;
  }
}

/**
 * NI-03: best-effort identity of the CURRENT actor for chain origination.
 * There is no authenticated "who am I" seam in a worker process yet, so this
 * mirrors authority.ts's role resolution inputs (the RA-01 scoped assumption,
 * then SYSTEM_ROLE / MISSION_ROLE; the argv heuristic is deliberately skipped)
 * and projects them onto an NI-01 nhi_id when the slug derives cleanly,
 * falling back to a legacy `actor:<role>` string. Documented best-effort:
 * the chain root recorded here is an attribution claim, not a verified
 * identity (NI-02's registry verification applies where the chain is
 * consumed).
 */
function resolveBestEffortDelegationActor(): string {
  const role =
    String(
      resolveAssumedRole() ||
        getRegisteredEnvText('SYSTEM_ROLE') ||
        getRegisteredEnvText('MISSION_ROLE') ||
        'delegating-agent'
    )
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'delegating-agent';
  try {
    return deriveAgentNhiId(role) ?? `actor:${role}`;
  } catch {
    return `actor:${role}`;
  }
}

/**
 * NI-03 chain propagation at the delegation choke point
 * ({@link DispatchingReasoningBackend.delegateTask}). The chain travels in
 * the `context` string as a marked block (see delegation-chain.ts), because
 * `delegateTask(instruction, context)` is the only channel every dispatcher
 * and backend already threads through.
 *
 * - Incoming context carries a chain → append this delegation's sub-worker
 *   link (tier from {@link resolveDelegationTier}) and validate attenuation
 *   FAIL-CLOSED before any dispatch happens. The sub-worker has no durable
 *   identity at this seam (process-spawn children are anonymous), so its
 *   actor is the documented placeholder `subagent:<dispatcher>:<tier>` until
 *   spawned sub-workers acquire NHIs.
 * - Incoming context carries a MALFORMED chain block → fail closed too (a
 *   corrupted chain is a bug, not a legacy path).
 * - No chain present → originate a single-link chain rooted at the current
 *   actor (best-effort, see {@link resolveBestEffortDelegationActor}) with an
 *   unrestricted scope, so the next chain-aware hop appends onto a recorded
 *   root instead of starting blind. Chain-less LEGACY payloads elsewhere are
 *   untouched — this only augments the context string of governed dispatch.
 */
function propagateDelegationChainThroughContext(
  context: string | undefined,
  options: ReasoningCallOptions | undefined,
  dispatcherName: string
): string {
  const extracted = extractDelegationChainFromContext(context);
  if (extracted.malformed) {
    throw new DelegationAttenuationError([
      'embedded delegation-chain block is malformed — refusing to dispatch on a corrupted chain',
    ]);
  }
  if (extracted.chain) {
    const tier = resolveDelegationTier(options);
    const extended = appendDelegationLink(
      extracted.chain,
      buildDelegationLink({
        actor: `subagent:${dispatcherName}:${tier}`,
        ...(options?.role ? { team_role: options.role } : {}),
        granted_scope: { capability_tier: tier },
      })
    );
    assertChainAttenuation(extended); // fail-closed BEFORE dispatch
    return embedDelegationChainInContext(extracted.contextWithoutChain, extended);
  }
  const origin = [
    buildDelegationLink({ actor: resolveBestEffortDelegationActor(), granted_scope: {} }),
  ];
  return embedDelegationChainInContext(context, origin);
}

/**
 * A reasoning backend decorator whose `delegateTask` routes through the agent-runtime
 * dispatch plane, while every cognition op forwards verbatim to the wrapped base
 * backend. This keeps `delegateTask` on the {@link ReasoningBackend} interface (so all
 * existing call sites are untouched) without forcing a dispatch strategy to masquerade
 * as a full reasoning backend.
 */
export class DispatchingReasoningBackend implements ReasoningBackend {
  name: string;
  readonly listHostedTools?: ReasoningBackend['listHostedTools'];
  readonly invokeHostedTool?: ReasoningBackend['invokeHostedTool'];
  readonly handlesHostedTool?: ReasoningBackend['handlesHostedTool'];
  private latestParentPrompts = new WeakMap<
    UsageAttribution,
    { bytes: number; options?: ReasoningCallOptions }
  >();

  private noteParentPrompt(
    prompt: string,
    tools?: ToolDefinition[],
    options?: ReasoningCallOptions
  ): void {
    const attribution = getUsageAttribution();
    // A shared backend must never reuse another execution's prompt occupancy.
    // Weak keys follow the lifetime of the trusted ambient execution context.
    if (attribution) {
      this.latestParentPrompts.set(attribution, {
        bytes:
          Buffer.byteLength(prompt, 'utf8') +
          (tools ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0),
        options,
      });
    }
  }

  constructor(
    private readonly base: ReasoningBackend,
    private readonly dispatcher: AgentDispatcher
  ) {
    this.name = `${base.name}+${dispatcher.name}`;
    this.listHostedTools = base.listHostedTools?.bind(base);
    this.invokeHostedTool = base.invokeHostedTool?.bind(base);
    this.handlesHostedTool = base.handlesHostedTool?.bind(base);
  }

  /** QM-06: forward session resets to the wrapped base backend. */
  async resetSession(): Promise<void> {
    this.latestParentPrompts = new WeakMap();
    await this.base.resetSession?.();
  }

  getNativeSubagentAdopter() {
    return this.base.getNativeSubagentAdopter?.() ?? null;
  }

  requiresNativeSubagent(): boolean {
    return this.base.requiresNativeSubagent?.() ?? false;
  }

  async delegateTask(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): Promise<string> {
    const attribution = getUsageAttribution();
    const latestPrompt = attribution ? this.latestParentPrompts.get(attribution) : undefined;
    if (latestPrompt !== undefined && !options?.delegation_result?.parentContext) {
      const { resolveContextWindowProfile } =
        await import('../workforce/context-window-profile.js');
      const profile = resolveContextWindowProfile();
      const { resolveReasoningRoute } = await import('../reasoning/reasoning-route-resolver.js');
      let windowTokens = profile.contextWindowTokens;
      let outputReserve = profile.reserveTokens;
      try {
        const route = resolveReasoningRoute({
          role: latestPrompt.options?.role,
          requestedProfile: latestPrompt.options?.route_profile,
          requestedModel: latestPrompt.options?.model,
        });
        if (route.limits.contextWindowTokens)
          windowTokens = Math.min(windowTokens, route.limits.contextWindowTokens);
        outputReserve = Math.max(outputReserve, route.limits.maxCompletionTokens ?? 0);
      } catch {
        // The execution-local latest occupancy remains valid; unavailable
        // route metadata falls back to the configured conservative profile.
      }
      options = {
        ...options,
        delegation_result: {
          ...options?.delegation_result,
          parentContext: {
            contextWindowTokens: windowTokens,
            // UTF-8 bytes conservatively upper-bound prompt tokens. This is
            // only the most recent prompt, never accrued usage or child output.
            latestPromptTokens: latestPrompt.bytes,
            reservedOutputTokens: outputReserve + profile.bufferTokens,
          },
        },
      };
    }
    ensureDefaultOpPreflight();
    const preflight = await runOpPreflight({
      op: 'delegateTask',
      params: { instruction, ...(context !== undefined ? { context } : {}) },
      context: { backend: this.name, dispatcher: this.dispatcher.name },
      source: 'delegate',
    });
    if (preflight.decision !== 'allow') {
      throw new Error(
        `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${
          preflight.reason || 'Delegation was not admitted.'
        }`
      );
    }
    const repairedInstruction =
      typeof preflight.input.instruction === 'string' ? preflight.input.instruction : instruction;
    const repairedContext =
      typeof preflight.input.context === 'string' ? preflight.input.context : context;
    // NI-03: continue (or originate) the delegation chain BEFORE dispatch —
    // an attenuation violation rejects here and the dispatcher never runs.
    let chainedContext: string;
    try {
      chainedContext = propagateDelegationChainThroughContext(
        repairedContext,
        options,
        this.dispatcher.name
      );
    } catch (error) {
      return Promise.reject(error);
    }
    return this.dispatcher.dispatch(repairedInstruction, chainedContext, this.base, options);
  }

  delegateTaskHandle(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): DelegationHandle {
    if (
      options?.continuable &&
      !options.delegation_execution &&
      this.dispatcher.name === 'harness-subagent' &&
      this.base.getNativeSubagentAdopter?.()?.supportsSemanticProgress
    ) {
      options = {
        ...options,
        delegation_execution: 'continuous',
        delegation_inactivity: options.delegation_inactivity ?? { timeoutMs: 300_000 },
      };
    }
    return createDelegationHandle({
      instruction,
      ...(context ? { context } : {}),
      backendName: this.name,
      ...(options?.continuable ? { continuable: true } : {}),
      execute: (signal) =>
        this.delegateTask(instruction, context, { ...options, ...(signal ? { signal } : {}) }),
    });
  }

  // --- cognition substrate: forward verbatim to the wrapped base backend ---
  divergePersonas(...a: Parameters<ReasoningBackend['divergePersonas']>) {
    return this.base.divergePersonas(...a);
  }
  crossCritique(...a: Parameters<ReasoningBackend['crossCritique']>) {
    return this.base.crossCritique(...a);
  }
  synthesizePersona(...a: Parameters<ReasoningBackend['synthesizePersona']>) {
    return this.base.synthesizePersona(...a);
  }
  forkBranches(...a: Parameters<ReasoningBackend['forkBranches']>) {
    return this.base.forkBranches(...a);
  }
  simulateBranches(...a: Parameters<ReasoningBackend['simulateBranches']>) {
    return this.base.simulateBranches(...a);
  }
  extractRequirements(...a: Parameters<ReasoningBackend['extractRequirements']>) {
    return this.base.extractRequirements(...a);
  }
  extractDesignSpec(...a: Parameters<ReasoningBackend['extractDesignSpec']>) {
    return this.base.extractDesignSpec(...a);
  }
  extractTestPlan(...a: Parameters<ReasoningBackend['extractTestPlan']>) {
    return this.base.extractTestPlan(...a);
  }
  decomposeIntoTasks(...a: Parameters<ReasoningBackend['decomposeIntoTasks']>) {
    return this.base.decomposeIntoTasks(...a);
  }
  prompt(...a: Parameters<ReasoningBackend['prompt']>) {
    this.noteParentPrompt(a[0], undefined, a[1]);
    return this.base.prompt(...a);
  }
  streamPrompt(prompt: string, options?: ReasoningCallOptions): ReasoningTextStream {
    this.noteParentPrompt(prompt, undefined, options);
    if (this.base.streamPrompt) return this.base.streamPrompt(prompt, options);
    const base = this.base;
    return (async function* fallback(): AsyncGenerator<string> {
      const text = await base.prompt(prompt, options);
      if (text) yield text;
    })();
  }
  generateWithTools(
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ): Promise<GenerateWithToolsResult> {
    this.noteParentPrompt(prompt, tools, options);
    if (this.base.generateWithTools) return this.base.generateWithTools(prompt, tools, options);
    return this.base.prompt(prompt, options).then((text) => ({ text }));
  }
}

/**
 * Select the dispatch strategy from the environment (default: process-spawn).
 * `KYBERION_HARNESS_SUBAGENT=1` (CT-02) takes precedence over
 * `KYBERION_IN_SESSION_SUBAGENT=1` when both are set — the harness path is
 * the more capable / more governed of the two opt-ins.
 */
export function selectAgentDispatcher(env: NodeJS.ProcessEnv = process.env): AgentDispatcher {
  if (getRegisteredEnvText('KYBERION_HARNESS_SUBAGENT', { env }) === '1') {
    return new HarnessSubagentDispatcher();
  }
  if (getRegisteredEnvText('KYBERION_IN_SESSION_SUBAGENT', { env }) === '1') {
    return new InSessionDispatcher();
  }
  return new ProcessSpawnDispatcher();
}

/**
 * Wrap a base reasoning backend so its `delegateTask` routes through the configured
 * agent-runtime dispatch strategy. Returns the base **unchanged** when the default
 * (process-spawn) strategy is active, so normal installs are untouched.
 */
export function maybeWrapWithDispatcher(
  backend: ReasoningBackend,
  env: NodeJS.ProcessEnv = process.env
): ReasoningBackend {
  if (getRegisteredEnvText('KYBERION_HARNESS_SUBAGENT', { env }) === '1') {
    logger.success('[agent-dispatch] ⚡ Harness sub-agent dispatch enabled (CT-02)');
    return new DispatchingReasoningBackend(backend, new HarnessSubagentDispatcher());
  }
  if (getRegisteredEnvText('KYBERION_IN_SESSION_SUBAGENT', { env }) === '1') {
    logger.success('[agent-dispatch] ⚡ In-Session sub-agent dispatch enabled');
    return new DispatchingReasoningBackend(backend, new InSessionDispatcher());
  }
  return backend;
}
