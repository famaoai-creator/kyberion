import { needsFixedReasoningGuard, pickRoleBackend } from './reasoning-fixed-binding.js';
import { nativeModelIdForVendor } from './reasoning-model-routing.js';
/**
 * Reasoning Backend Contract — where LLM reasoning actually runs.
 *
 * Kyberion owns the output contract and delegates reasoning to a registered
 * provider, keeping callers independent of provider implementations.
 * The default `stub` returns deterministic offline placeholders; register real
 * adapters with `registerReasoningBackend`.
 */

import { automaticReasoningRedispatchAllowed } from './reasoning-dispatch-scope.js';
import { logger } from '../core.js';
import {
  coreSeamCatalog,
  createSeam,
  createSeamLifecycle,
  type SeamProviderMetadata,
} from '../seam.js';
import {
  assertOperationPolicy,
  currentDelegationDepth,
} from '../governance/operation-policy-gate.js';
import type {
  A2ATaskContract,
  PlanningPacket,
  TaskResultBlock,
} from '../surface/channel-surface-types.js';
import { slugify } from '../foundation/text.js';
import { frameUntrustedInput } from '../governance/untrusted-input-framing.js';
import { createGapRecorder, type GapPhaseSample } from '../analysis/gap-phase.js';
import { parseStructuredJson } from './structured-reasoning.js';
import {
  resolveStructuredOutputSchema,
  type ProcedureRankingResult,
  type StructuredOutputSchemaRef,
} from '../contracts/structured-output-contracts.js';
import {
  healthyInstances,
  isInstanceDemoted,
  listDemotedProviders,
  reportProviderHealthy,
  getProviderHealthDemotionTtlMs,
  reportProviderTemporarilyUnhealthy,
} from '../provider/provider-health-registry.js';
import { enforceSpendGuardForReasoning } from '../finance/spend-guard.js';
import { metrics } from '../analysis/metrics.js';
import { findMissionPath } from '../path-resolver.js';
import { z } from 'zod';
import {
  assertReasoningEgressAllowed,
  assertReasoningEgressAllowedAtEndpoint,
} from './reasoning-egress-scope.js';
import {
  buildFailoverExhaustedError,
  classifyReasoningFailure,
  reasoningFailureMessage,
} from './reasoning-failure-taxonomy.js';
import { appendReasoningFailoverEvent, markReasoningFailover } from './reasoning-failover.js';
import {
  candidateLabel,
  normalizeProviderName,
  resolveReasoningProviderDescriptor,
} from './reasoning-provider-registry.js';
// Existing reasoning/delegation cycle is tracked by check:module-boundaries baseline.
// eslint-disable-next-line import/no-cycle -- baseline until the delegation seam is split
import {
  createDelegationHandle,
  type DelegationHandle,
} from '../workforce/delegated-task-observability.js';
import * as dg from './delegation-failover-guard.js';
import type { NativeSubagentAdopter } from '../media/native-subagent-adopter.js';
import { AdvisoryPolicyViolation } from '../harnessing/ce-adoption.js';
import { assertDistillationTextEgress } from '../virtual/frame-redaction.js';
import { appendPromptVisibilityRecord } from './prompt-visibility-ledger.js';
import { resolveConstrainedSampling } from './backend-capability-profile.js';
import {
  appendDeferredToolAnnouncement,
  planDeferredToolLoading,
} from './prompt-cache-discipline.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import {
  DELEGATION_SUMMARY_MIN_CHARS,
  shouldRetryShortDelegationSummary,
  buildDelegationSummaryContinuationPrompt,
  STRUCTURED_DELEGATION_PROMPT_HEADER,
} from './reasoning-delegation-policy.js';
export {
  DELEGATION_SUMMARY_MIN_CHARS,
  STRUCTURED_DELEGATION_PROMPT_HEADER,
  delegationSummaryRetryEnabled,
  buildDelegationSummaryContinuationPrompt,
} from './reasoning-delegation-policy.js';
import {
  DEFAULT_IN_PLACE_RETRIES,
  resolveDemotionRetryAfterMs,
  AUTH_FAILURE_DEMOTION_MS,
  resolveInPlaceRetryCount,
  resolveInPlaceRetryDelayMs,
  sleep,
  throwIfReasoningAborted,
} from './reasoning-retry-policy.js';
import type {
  DivergeHypothesisInput,
  HypothesisSketch,
  CritiqueInput,
  CritiqueResult,
  PersonaSynthesisInput,
  SynthesizedPersona,
  BranchForkInput,
  ForkedBranch,
  SimulationInput,
  SimulationResult,
  ExtractRequirementsInput,
  ExtractedRequirements,
  ExtractDesignSpecInput,
  ExtractedDesignSpec,
  ExtractTestPlanInput,
  ExtractedTestPlan,
  DecomposeIntoTasksInput,
  DecomposedTaskPlan,
  ToolDefinition,
  GenerateWithToolsResult,
  ReasoningPromptVisibilityContext,
  ReasoningCallOptions,
  ReasoningTextStream,
  StructuredDelegationOptions,
  BestOfDelegationOptions,
  PeerAdviceInput,
  PeerAdviceResult,
  ReasoningBackend,
  ReasoningImageAttachment,
  ReasoningBackendCandidate,
  ReasoningFailoverPolicy,
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
} from './reasoning-backend-contracts.js';
export * from './reasoning-backend-contracts.js';
import {
  backendHasLiveToolCandidate,
  type LiveCapabilityReporter,
  type ReasoningLiveCapabilities,
} from './reasoning-live-capabilities.js';
export * from './reasoning-live-capabilities.js';
import {
  assertAdvisoryBackendPermission,
  assertAdvisoryBackendPermissionForBackend,
  unionAdvisoryCandidateIdentifiers,
} from '../provider/provider-permission-profiles.js';

/**
 * Exact model ids belong to the provider that resolved the primary route.
 *
 * Registry-shaped ids (`vendor:model`, e.g. `opencode:big-pickle`) carry their
 * vendor in the id itself — that binding wins over candidate order. A
 * `vendor:` id is only ever passed to a candidate that serves that vendor
 * (descriptor `model_vendor`, else the provider id); other candidates receive
 * provider-neutral options so their own configured default model applies
 * instead of an unrecognised foreign id. Observed failure: a task-model hint
 * of `opencode:big-pickle` was passed verbatim to `claude-cli`, which answered
 * with a model 404 on every retry — the claim→release loop that then parked
 * the work item and inflated the coordination store.
 */
function optionsForCandidate(
  candidates: readonly ReasoningBackendCandidate[],
  candidate: ReasoningBackendCandidate,
  options?: ReasoningCallOptions
): ReasoningCallOptions | undefined {
  assertAdvisoryBackendPermission(candidate.backend.name, options);
  if (!options?.model) return options;
  const model = options.model;
  const separator = model.indexOf(':');
  if (separator > 0) {
    const modelVendor = normalizeProviderName(model.slice(0, separator));
    const candidateVendor = candidateModelVendor(candidate);
    const { model: _model, ...providerNeutralOptions } = options;
    if (!modelVendor || !candidateVendor || modelVendor !== candidateVendor) {
      return providerNeutralOptions;
    }
    return {
      ...providerNeutralOptions,
      model: nativeModelIdForVendor(model, modelVendor),
    };
  }
  // Provider-native id without a `vendor:` prefix: exact ids still belong to
  // the primary route only — later candidates get provider-neutral options.
  if (candidate === candidates[0]) return options;
  const primaryProvider = normalizeProviderName(candidates[0]?.provider);
  const candidateProvider = normalizeProviderName(candidate.provider);
  if (primaryProvider && candidateProvider && primaryProvider === candidateProvider) {
    return options;
  }
  const { model: _model, ...providerNeutralOptions } = options;
  return providerNeutralOptions;
}

/** The model vendor a failover candidate serves, when the registry declares one. */
function candidateModelVendor(candidate: ReasoningBackendCandidate): string | null {
  const descriptor = resolveReasoningProviderDescriptor(candidate.provider ?? candidate.label);
  return (
    normalizeProviderName(descriptor?.model_vendor) ?? normalizeProviderName(candidate.provider)
  );
}

/**
 * `vendor:model` -> the provider-native model name. OpenCode names its models
 * `provider/model` (provider-config `opencode-default` uses the slash form);
 * every other vendor's CLI takes the bare model name.
 */

function recordReasoningPromptVisibility(
  content: string,
  options: ReasoningCallOptions | undefined,
  defaultForm: string
): void {
  const visibility = options?.prompt_visibility || inferAmbientPromptVisibility();
  if (!visibility) return;
  appendPromptVisibilityRecord({
    missionPath: visibility.missionPath,
    missionId: visibility.missionId,
    source: visibility.source || 'reasoning-backend',
    form: visibility.form || defaultForm,
    content,
    ...(visibility.contextPackId ? { contextPackId: visibility.contextPackId } : {}),
    ...(visibility.taskId ? { taskId: visibility.taskId } : {}),
    knowledgeRefs: visibility.knowledgeRefs,
  });
}

/**
 * DH-06: direct reasoning callers may not have a pipeline context object, but
 * mission-controller entry points still expose a validated mission id. Use
 * that id only to locate an existing mission directory; never invent a
 * ledger path from an arbitrary environment value. Explicit visibility wins
 * at the call site and can carry task/context-pack/knowledge references.
 */
function inferAmbientPromptVisibility(): ReasoningPromptVisibilityContext | undefined {
  const missionId = String(getRegisteredEnvText('MISSION_ID') || '').trim();
  if (!missionId) return undefined;
  const missionPath = findMissionPath(missionId);
  if (!missionPath) return undefined;
  const knowledgeRefs = String(getRegisteredEnvText('KYBERION_KNOWLEDGE_REFS') || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const taskId = String(getRegisteredEnvText('KYBERION_TASK_ID') || '').trim();
  const contextPackId = String(getRegisteredEnvText('KYBERION_CONTEXT_PACK_ID') || '').trim();
  return {
    missionPath,
    missionId,
    ...(taskId ? { taskId } : {}),
    ...(contextPackId ? { contextPackId } : {}),
    knowledgeRefs,
    source: 'reasoning-backend:ambient-mission',
    form: 'reasoning_ambient',
  };
}

// ---------------------------------------------------------------------------
// XP-05: failover switch surfacing + serving provenance.
//
// "Switch" means: the primary (first) candidate in the chain did not serve
// the call and a later candidate did. Every switch is (a) appended to a
// durable JSONL event log and (b) logged once per (from,to) pair per process
// — long sessions that keep hitting the same dead primary must not spam the
// log. `getLastServedReasoningMode()` is the minimal provenance accessor:
// callers that persist a task_result can read it right after the call
// resolves and stamp `provenance` on the result (see channel-surface-types.ts
// TaskResultBlock.provenance). Wiring that stamp into the mission worker is
// tracked as follow-up — see XP-05 report.
// ---------------------------------------------------------------------------

export interface LastServedReasoningMode {
  mode: string;
  provider?: string;
  failover: boolean;
}

let lastServedReasoningMode: LastServedReasoningMode | null = null;
const warnedFailoverPairs = new Set<string>();

/** Which candidate actually served the most recent failover-chain call. */
export function getLastServedReasoningMode(): LastServedReasoningMode | null {
  return lastServedReasoningMode;
}

/** Test-only: clear in-process failover provenance/throttle state. */
export function resetReasoningFailoverTracking(): void {
  lastServedReasoningMode = null;
  warnedFailoverPairs.clear();
}

/**
 * Called once a candidate has successfully served a failover-chain call.
 * Updates the provenance accessor unconditionally, and — only when the
 * serving candidate is not the primary (chain[0]) — records the switch
 * (JSONL event + marker file, both best-effort) and warns once per
 * (from,to) pair per process.
 */
function recordCandidateServed(
  operation: string,
  primary: ReasoningBackendCandidate,
  serving: ReasoningBackendCandidate,
  errors: string[]
): void {
  const toMode = candidateLabel(serving);
  const toProvider = normalizeProviderName(serving.provider) || undefined;
  const isFailover = serving !== primary;
  lastServedReasoningMode = { mode: toMode, provider: toProvider, failover: isFailover };
  if (!isFailover) return;

  const fromMode = candidateLabel(primary);
  const fromProvider = normalizeProviderName(primary.provider) || undefined;
  const errorSummary = errors[0] || 'unknown failure';

  appendReasoningFailoverEvent({
    from_mode: fromMode,
    to_mode: toMode,
    provider_from: fromProvider,
    provider_to: toProvider,
    method: operation,
    error_summary: errorSummary,
  });
  markReasoningFailover({
    from_mode: fromMode,
    to_mode: toMode,
    provider_from: fromProvider,
    provider_to: toProvider,
    method: operation,
  });

  const pairKey = `${fromMode}->${toMode}`;
  if (!warnedFailoverPairs.has(pairKey)) {
    warnedFailoverPairs.add(pairKey);
    logger.warn(
      `[reasoning-backend:failover] provider failover active: ${fromMode} -> ${toMode} (${operation}); ` +
        `primary failure: ${errorSummary}`
    );
  }
}

/**
 * Discovery across candidates: one inventory with every candidate's tools.
 * A candidate whose discovery fails is skipped so one missing login does not
 * hide the others; the merge fails only when every candidate failed.
 */
async function mergeHostedToolInventories(
  candidates: ReasoningBackendCandidate[],
  query: { servers: string[] }
): Promise<HostedToolInventory> {
  const inventories: HostedToolInventory[] = [];
  const unavailable: NonNullable<HostedToolInventory['unavailable']> = [];
  for (const candidate of candidates) {
    try {
      const inventory = await candidate.backend.listHostedTools!(query);
      inventories.push(inventory);
      unavailable.push(...(inventory.unavailable ?? []));
    } catch (error) {
      unavailable.push({
        backend: candidate.backend.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!inventories.length)
    throw new Error(
      `hosted_tool_discovery_failed: ${unavailable.map((item) => `${item.backend}: ${item.error}`).join(' | ')}`
    );
  const seen = new Set<string>();
  const tools = inventories
    .flatMap((inventory) => inventory.tools)
    .filter((tool) => (seen.has(tool.name) ? false : (seen.add(tool.name), true)));
  const cost = inventories.reduce((sum, inventory) => sum + (inventory.cost_usd ?? 0), 0);
  return {
    backend: inventories.map((inventory) => inventory.backend).join('+'),
    identity: inventories.some((inventory) => inventory.identity === 'operator')
      ? 'operator'
      : 'tenant_bound',
    observed_at: inventories[inventories.length - 1]!.observed_at,
    queried: [...query.servers],
    tools,
    ...(cost ? { cost_usd: Number(cost.toFixed(6)) } : {}),
    ...(unavailable.length ? { unavailable } : {}),
  };
}

export class FailoverReasoningBackend implements ReasoningBackend {
  readonly name: string;
  private readonly candidates: ReasoningBackendCandidate[];
  private readonly failoverPolicy: ReasoningFailoverPolicy;
  /** QM-06: label of the candidate that served the previous call. */
  private lastServedLabel: string | null = null;

  constructor(
    candidates: ReasoningBackendCandidate[],
    failoverPolicy?: Partial<ReasoningFailoverPolicy>
  ) {
    this.candidates = candidates.filter((candidate) => Boolean(candidate.backend));
    this.failoverPolicy = {
      max_attempts: Math.max(
        1,
        Math.floor((failoverPolicy?.max_attempts ?? this.candidates.length) || 1)
      ),
      max_in_place_retries: Math.max(
        0,
        Math.floor(failoverPolicy?.max_in_place_retries ?? DEFAULT_IN_PLACE_RETRIES)
      ),
      on_unsupported_parameter: failoverPolicy?.on_unsupported_parameter ?? 'reject',
    };
    this.name = this.candidates[0]?.backend.name || 'failover';
    if (this.candidates.some((candidate) => Boolean(candidate.backend.generateWithTools))) {
      this.generateWithTools = (prompt, tools, options) =>
        this.generateWithToolsAcrossCandidates(prompt, tools, options);
    }
    if (this.candidates.some((candidate) => candidate.backend.promptWithImages)) {
      this.promptWithImages = (prompt, images, options) =>
        this.promptWithImagesAcrossCandidates(prompt, images, options);
    }
    // Hosted tools are identity-bound (each backend's own login): discovery
    // merges every candidate's tools, and a call goes to the first candidate
    // that handles the tool — never failed over to another login.
    const hosted = this.candidates.filter((candidate) => candidate.backend.listHostedTools);
    if (hosted.length) {
      this.listHostedTools = (query) => mergeHostedToolInventories(hosted, query);
      this.invokeHostedTool = (request) => {
        const owner = hosted.find(
          (candidate) =>
            candidate.backend.invokeHostedTool &&
            (candidate.backend.handlesHostedTool?.(request.tool) ?? true)
        );
        return owner
          ? owner.backend.invokeHostedTool!(request)
          : Promise.reject(new Error(`hosted_tool_no_backend:${request.tool}`));
      };
    }
  }

  /**
   * Candidates that can serve right now (providers whose every instance is
   * demoted in the health registry are filtered out) and whether any of them
   * can drive a tool loop. `generateWithTools` is fixed at construction, so a
   * caller that must not start a tool loop doomed to "failed across 0
   * candidate(s)" asks this instead.
   */
  liveCapabilities(): ReasoningLiveCapabilities {
    // Ask the health registry per candidate provider: the argument-less `listDemotedProviders()`
    // has no provider list to filter, so it cannot see a demotion on its own.
    const now = Date.now();
    const live = this.candidates.filter((candidate) => {
      const provider = normalizeProviderName(candidate.provider);
      return !provider || healthyInstances(provider, now).length > 0;
    });
    return {
      tools: live.some((candidate) => backendHasLiveToolCandidate(candidate.backend)),
      candidates: live.map(candidateLabel),
    };
  }

  getRuntimeInstructions(options?: ReasoningCallOptions): string[] {
    return this.candidates[0]?.backend.getRuntimeInstructions?.(options) || [];
  }

  getRuntimeProviderName(options?: ReasoningCallOptions): string {
    return this.candidates[0]?.backend.getRuntimeProviderName?.(options) || this.name;
  }

  selectConsultationCandidate(
    input: {
      preferredProvider?: string;
      preferredLabel?: string;
    } = {}
  ): ReasoningBackendCandidate | null {
    const primary = this.candidates[0];
    if (!primary) return null;
    const primaryKey = candidateLabel(primary);
    const preferredProvider = normalizeProviderName(input.preferredProvider);
    const preferredLabel = String(input.preferredLabel || '')
      .trim()
      .toLowerCase();
    const peers = this.candidates.slice(1);
    const matches = peers.filter((candidate) => {
      const candidateProvider = normalizeProviderName(candidate.provider);
      const candidateKey = candidateLabel(candidate).toLowerCase();
      if (candidateKey === primaryKey.toLowerCase()) return false;
      if (preferredProvider && candidateProvider && candidateProvider !== preferredProvider) {
        return false;
      }
      if (preferredLabel && candidateKey !== preferredLabel) return false;
      return true;
    });
    return matches[0] || peers[0] || null;
  }

  /**
   * Every candidate's governed adapter identifier in try order, so advisory
   * callers can evaluate the permission contract per candidate instead of
   * trusting the chain head's name alone.
   */
  advisoryCandidateNames(): string[] {
    return unionAdvisoryCandidateIdentifiers(this.candidates.map((c) => c.backend));
  }

  /** Expose the primary provider's native subagent surface to the dispatcher. */
  getNativeSubagentAdopter(): NativeSubagentAdopter | null {
    return this.candidates[0]?.backend.getNativeSubagentAdopter?.() ?? null;
  }

  requiresNativeSubagent(): boolean {
    return this.candidates[0]?.backend.requiresNativeSubagent?.() ?? false;
  }

  /**
   * QM-06 (qm harness-router pattern): when the serving candidate changes
   * between calls, the INCOMING backend is reset BEFORE it is invoked (so
   * the first post-switch call can never be served on a stale provider
   * session from an earlier stint) and the OUTGOING backend is reset after
   * the switch is confirmed. Best-effort — a reset failure never affects the
   * served result.
   */
  private async resetBackendSession(label: string, phase: 'incoming' | 'outgoing'): Promise<void> {
    const candidate = this.candidates.find((entry) => candidateLabel(entry) === label);
    const reset = candidate?.backend.resetSession?.bind(candidate.backend);
    if (!reset) return;
    try {
      await reset();
    } catch (error) {
      logger.warn(
        `[QM-06] resetSession (${phase}) on ${label} around failover switch failed (ignored): ${error}`
      );
    }
  }

  private candidateModel(
    candidate: ReasoningBackendCandidate,
    options?: ReasoningCallOptions
  ): string | undefined {
    const effective = optionsForCandidate(this.candidates, candidate, options);
    // Tier routing may select another model inside the adapter; never cache a
    // rejection against the configured default when its identity is unknown.
    return effective?.model || (effective?.model_tier ? undefined : candidate.model);
  }

  private candidateDemoted(
    candidate: ReasoningBackendCandidate,
    options?: ReasoningCallOptions
  ): boolean {
    const provider = normalizeProviderName(candidate.provider);
    if (!provider) return false;
    const model = this.candidateModel(candidate, options);
    return (
      isInstanceDemoted(provider, candidate.instance) ||
      Boolean(model && isInstanceDemoted(provider, candidate.instance, Date.now(), model))
    );
  }

  private async runWithFailover<T>(
    operation: string,
    invoke: (backend: ReasoningBackend, candidate: ReasoningBackendCandidate) => Promise<T>,
    signal?: AbortSignal,
    options?: ReasoningCallOptions
  ): Promise<T> {
    throwIfReasoningAborted(signal);
    // OP-01: the spend cap is real control, not prompt text. Warn posture
    // logs/alerts and proceeds; block posture throws SpendCapExceededError
    // before any provider is invoked.
    enforceSpendGuardForReasoning();
    // SA-05: delegation policy — the hop being created is depth+1, so the
    // delegation-depth-limit rule can actually fire on runaway chains.
    if (operation === 'delegateTask') {
      assertOperationPolicy({
        operation: 'reasoning_delegation',
        context: { delegation_depth: currentDelegationDepth() + 1 },
      });
    }
    const skippedProviders = new Set(listDemotedProviders());
    const errors: string[] = [];
    let stoppedAtLabel: string | undefined;

    for (const candidate of this.candidates.slice(0, this.failoverPolicy.max_attempts)) {
      const provider = normalizeProviderName(candidate.provider);
      if (provider && (skippedProviders.has(provider) || this.candidateDemoted(candidate, options)))
        continue;
      const label = candidateLabel(candidate);
      const isSwitch = this.lastServedLabel !== null && label !== this.lastServedLabel;
      if (isSwitch) await this.resetBackendSession(label, 'incoming');
      const attempt = await this.attemptCandidateWithRetries(
        operation,
        candidate,
        provider,
        invoke,
        signal,
        options
      );
      if (attempt.ok === false) {
        errors.push(`${label}: ${attempt.message}`);
        if (attempt.stop) {
          stoppedAtLabel = label;
          break;
        }
        continue;
      }
      if (this.candidates[0])
        recordCandidateServed(operation, this.candidates[0], candidate, errors);
      if (isSwitch && this.lastServedLabel) {
        await this.resetBackendSession(this.lastServedLabel, 'outgoing');
      }
      this.lastServedLabel = label;
      return attempt.result;
    }

    throw buildFailoverExhaustedError(operation, errors, stoppedAtLabel);
  }

  /**
   * Run one candidate with OH-03 in-place retries: transient failures
   * (429/5xx/529) back off and retry on the same provider up to the configured
   * cap; anything else (or retry exhaustion) demotes the provider and reports
   * the failure so the caller can move to the next candidate.
   */
  private async attemptCandidateWithRetries<T>(
    operation: string,
    candidate: ReasoningBackendCandidate,
    provider: string | undefined,
    invoke: (backend: ReasoningBackend, candidate: ReasoningBackendCandidate) => Promise<T>,
    signal?: AbortSignal,
    options?: ReasoningCallOptions
  ): Promise<{ ok: true; result: T } | { ok: false; message: string; stop: boolean }> {
    const maxInPlaceRetries = resolveInPlaceRetryCount(this.failoverPolicy.max_in_place_retries);
    for (let retryAttempt = 0; ; retryAttempt++) {
      try {
        throwIfReasoningAborted(signal);
        const endpoint = (candidate.backend as ReasoningBackend & { egressEndpoint?: string })
          .egressEndpoint;
        if (endpoint) assertReasoningEgressAllowedAtEndpoint(candidate.backend.name, endpoint);
        else assertReasoningEgressAllowed(candidate.backend.name);
        const result = await invoke(candidate.backend, candidate);
        if (provider) reportProviderHealthy(provider, candidate.instance);
        try {
          metrics.record('reasoning:route-served', 0, 'success', {
            operation,
            provider: provider || undefined,
            candidate: candidateLabel(candidate),
          });
        } catch {
          // Metrics must never change reasoning behavior.
        }
        return { ok: true, result };
      } catch (error) {
        if (!automaticReasoningRedispatchAllowed() || signal?.aborted) throw dg.unwrap(error);
        // R5: a delegation that started is never retried in place nor failed over.
        const { startedError, underlying } = dg.splitStarted(error);
        const message = reasoningFailureMessage(underlying);
        const classification = classifyReasoningFailure(underlying);
        if (!startedError && classification.retryable && retryAttempt < maxInPlaceRetries) {
          const nextAttempt = retryAttempt + 1;
          const delayMs = resolveInPlaceRetryDelayMs(error, nextAttempt);
          logger.warn(
            `[reasoning-backend:retry] ${operation} transient failure on ${candidateLabel(candidate)}${provider ? ` (${provider})` : ''}; retry ${nextAttempt}/${maxInPlaceRetries} in ${delayMs}ms: ${message}`
          );
          try {
            metrics.record('reasoning:in-place-retry', delayMs, 'success', {
              operation,
              provider: provider || undefined,
              candidate: candidateLabel(candidate),
              retry_attempt: nextAttempt,
              retry_delay_ms: delayMs,
              error: message,
            });
          } catch {
            // Metrics are best-effort and must not alter retry behavior.
          }
          await sleep(delayMs);
          throwIfReasoningAborted(signal);
          continue;
        }

        const demotedModel = classification.demoteModel
          ? this.candidateModel(candidate, options)
          : undefined;
        const shouldDemote = Boolean(provider && (classification.demoteProvider || demotedModel));
        const cooldownMs =
          resolveDemotionRetryAfterMs(error) ??
          (classification.class === 'entitlement' ? AUTH_FAILURE_DEMOTION_MS : undefined);
        let nextAction = !classification.allowFailover
          ? 'stopping without fallback'
          : shouldDemote
            ? `cooling down ${demotedModel ? 'selected model' : 'provider instance'} for ${cooldownMs ?? getProviderHealthDemotionTtlMs()}ms`
            : 'trying next candidate without health demotion';
        if (startedError) nextAction = dg.STARTED_NEXT_ACTION;
        logger.warn(
          `[reasoning-backend:failover] ${operation} failed on ${candidateLabel(candidate)}${provider ? ` (${provider})` : ''}; class=${classification.class}; ${nextAction}: ${message}`
        );
        try {
          metrics.record('reasoning:route-failure', 0, 'error', {
            operation,
            provider: provider || undefined,
            candidate: candidateLabel(candidate),
            failure_class: classification.class,
          });
        } catch {
          // Metrics must never change failure handling.
        }
        if (provider && shouldDemote) {
          reportProviderTemporarilyUnhealthy(provider, {
            reason: `${operation}:${message}`,
            instance: candidate.instance,
            ...(demotedModel ? { model: demotedModel } : {}),
            retryAfterMs: cooldownMs,
          });
        }
        if (startedError) return dg.startedAttemptFailure(classification.class, message);
        return {
          ok: false,
          message: `[${classification.class}] ${message}`,
          stop: !classification.allowFailover,
        };
      }
    }
  }

  divergePersonas(
    input: DivergeHypothesisInput,
    options?: ReasoningCallOptions
  ): Promise<HypothesisSketch[]> {
    return this.runWithFailover(
      'divergePersonas',
      (backend, candidate) =>
        backend.divergePersonas(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  crossCritique(input: CritiqueInput, options?: ReasoningCallOptions): Promise<CritiqueResult> {
    return this.runWithFailover(
      'crossCritique',
      (backend, candidate) =>
        backend.crossCritique(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  synthesizePersona(
    input: PersonaSynthesisInput,
    options?: ReasoningCallOptions
  ): Promise<SynthesizedPersona> {
    return this.runWithFailover(
      'synthesizePersona',
      (backend, candidate) =>
        backend.synthesizePersona(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  forkBranches(input: BranchForkInput, options?: ReasoningCallOptions): Promise<ForkedBranch[]> {
    return this.runWithFailover(
      'forkBranches',
      (backend, candidate) =>
        backend.forkBranches(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  simulateBranches(
    input: SimulationInput,
    options?: ReasoningCallOptions
  ): Promise<SimulationResult> {
    return this.runWithFailover(
      'simulateBranches',
      (backend, candidate) =>
        backend.simulateBranches(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  extractRequirements(
    input: ExtractRequirementsInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedRequirements> {
    return this.runWithFailover(
      'extractRequirements',
      (backend, candidate) =>
        backend.extractRequirements(
          input,
          optionsForCandidate(this.candidates, candidate, options)
        ),
      options?.signal,
      options
    );
  }

  extractDesignSpec(
    input: ExtractDesignSpecInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedDesignSpec> {
    return this.runWithFailover(
      'extractDesignSpec',
      (backend, candidate) =>
        backend.extractDesignSpec(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  extractTestPlan(
    input: ExtractTestPlanInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedTestPlan> {
    return this.runWithFailover(
      'extractTestPlan',
      (backend, candidate) =>
        backend.extractTestPlan(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  decomposeIntoTasks(
    input: DecomposeIntoTasksInput,
    options?: ReasoningCallOptions
  ): Promise<DecomposedTaskPlan> {
    return this.runWithFailover(
      'decomposeIntoTasks',
      (backend, candidate) =>
        backend.decomposeIntoTasks(input, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  delegateTask(instruction: string, context?: string, options?: ReasoningCallOptions) {
    return dg.runGuarded(this.delegateTaskGuarded.bind(this), instruction, context, options);
  }

  private async delegateTaskGuarded(
    instruction: string,
    context: string | undefined,
    options: ReasoningCallOptions | undefined,
    { guard, onFirstPassServed }: dg.GuardedDelegationHooks
  ): Promise<string> {
    assertDistillationTextEgress([instruction, context].filter(Boolean).join('\n\n'));
    recordReasoningPromptVisibility(
      [instruction, context].filter(Boolean).join('\n\n'),
      options,
      'reasoning_delegate_task'
    );
    let servedBackendName = '';
    const first = await this.runWithFailover(
      'delegateTask',
      guard((backend, candidate) => {
        servedBackendName = backend.name;
        return backend.delegateTask(
          instruction,
          context,
          optionsForCandidate(this.candidates, candidate, options)
        );
      }),
      options?.signal,
      options
    );
    onFirstPassServed();
    if (
      !automaticReasoningRedispatchAllowed() ||
      !shouldRetryShortDelegationSummary({ instruction, result: first, servedBackendName })
    ) {
      return first;
    }
    logger.warn(
      `[reasoning-backend] delegation report too brief (${first.trim().length} chars < ${DELEGATION_SUMMARY_MIN_CHARS}); requesting one continuation`
    );
    // KC-06: exactly one continuation — the second result passes through as-is.
    const continuationPrompt = buildDelegationSummaryContinuationPrompt(instruction, first);
    recordReasoningPromptVisibility(
      [continuationPrompt, context].filter(Boolean).join('\n\n'),
      options,
      'reasoning_delegate_task_continuation'
    );
    return this.runWithFailover(
      'delegateTask',
      guard((backend, candidate) => {
        servedBackendName = backend.name;
        assertDistillationTextEgress([instruction, first, context].filter(Boolean).join('\n\n'));
        return backend.delegateTask(
          continuationPrompt,
          context,
          optionsForCandidate(this.candidates, candidate, options)
        );
      }),
      options?.signal,
      options
    );
  }

  delegateTaskHandle(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): DelegationHandle {
    return createDelegationHandle({
      instruction,
      ...(context ? { context } : {}),
      backendName: this.name,
      ...(options?.continuable ? { continuable: true } : {}),
      execute: (signal) =>
        this.delegateTask(instruction, context, { ...options, ...(signal ? { signal } : {}) }),
    });
  }

  prompt(prompt: string, options?: ReasoningCallOptions): Promise<string> {
    assertDistillationTextEgress(prompt);
    recordReasoningPromptVisibility(prompt, options, 'reasoning_prompt');
    return this.runWithFailover(
      'prompt',
      (backend, candidate) =>
        backend.prompt(prompt, optionsForCandidate(this.candidates, candidate, options)),
      options?.signal,
      options
    );
  }

  async *streamPrompt(prompt: string, options?: ReasoningCallOptions): ReasoningTextStream {
    assertDistillationTextEgress(prompt);
    throwIfReasoningAborted(options?.signal);
    enforceSpendGuardForReasoning();
    recordReasoningPromptVisibility(prompt, options, 'reasoning_stream_prompt');
    const candidates = this.candidates.slice(0, this.failoverPolicy.max_attempts);
    const demotedProviders = new Set(listDemotedProviders());
    let primaryCandidate: ReasoningBackendCandidate | undefined;
    const errors: string[] = [];
    for (const candidate of candidates) {
      const provider = normalizeProviderName(candidate.provider);
      if (provider && (demotedProviders.has(provider) || this.candidateDemoted(candidate, options)))
        continue;
      const stream = candidate.backend.streamPrompt;
      if (!stream) continue;
      if (!primaryCandidate) primaryCandidate = candidate;
      const label = candidateLabel(candidate);
      const isSwitch = this.lastServedLabel !== null && label !== this.lastServedLabel;
      if (isSwitch) await this.resetBackendSession(label, 'incoming');
      let yielded = false;
      try {
        throwIfReasoningAborted(options?.signal);
        const endpoint = (candidate.backend as ReasoningBackend & { egressEndpoint?: string })
          .egressEndpoint;
        if (endpoint) assertReasoningEgressAllowedAtEndpoint(candidate.backend.name, endpoint);
        else assertReasoningEgressAllowed(candidate.backend.name);
        for await (const delta of stream.call(
          candidate.backend,
          prompt,
          optionsForCandidate(this.candidates, candidate, options)
        )) {
          if (!yielded) {
            yielded = true;
            if (provider) reportProviderHealthy(provider, candidate.instance);
            if (primaryCandidate) {
              recordCandidateServed('streamPrompt', primaryCandidate, candidate, errors);
            }
            if (isSwitch && this.lastServedLabel) {
              await this.resetBackendSession(this.lastServedLabel, 'outgoing');
            }
            this.lastServedLabel = label;
          }
          yield delta;
        }
        if (yielded) return;
        if (!automaticReasoningRedispatchAllowed()) {
          throw new Error(
            'Reasoning stream ended empty after dispatch; automatic redispatch is disabled'
          );
        }
      } catch (error) {
        // Once output has reached the caller, replaying on another provider
        // would duplicate speech. Before the first delta, try the next route.
        if (yielded || !automaticReasoningRedispatchAllowed()) throw error;
        if (options?.signal?.aborted) throw error;
        const message = reasoningFailureMessage(error);
        const classification = classifyReasoningFailure(error);
        errors.push(`${label}: [${classification.class}] ${message}`);
        logger.warn(
          `[reasoning-backend:failover] streamPrompt failed on ${label}${provider ? ` (${provider})` : ''}; class=${classification.class}: ${message}`
        );
        if (
          provider &&
          (classification.demoteProvider ||
            (classification.demoteModel && this.candidateModel(candidate, options)))
        ) {
          reportProviderTemporarilyUnhealthy(provider, {
            reason: `streamPrompt:${message}`,
            instance: candidate.instance,
            ...(classification.demoteModel
              ? { model: this.candidateModel(candidate, options) }
              : {}),
            retryAfterMs:
              resolveDemotionRetryAfterMs(error) ??
              (classification.class === 'entitlement' ? AUTH_FAILURE_DEMOTION_MS : undefined),
          });
        }
        if (!classification.allowFailover) throw error;
      }
    }

    const completed = await this.prompt(prompt, options);
    if (completed) yield completed;
  }

  /**
   * Assigned in the constructor, and only when a candidate actually supports
   * tool use, so `backend.generateWithTools` on the wrapper answers truthfully
   * instead of promising a capability none of the candidates has.
   */
  generateWithTools?: (
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ) => Promise<GenerateWithToolsResult>;

  private async generateWithToolsAcrossCandidates(
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ): Promise<GenerateWithToolsResult> {
    assertDistillationTextEgress(prompt);
    const toolPlan = planDeferredToolLoading(tools, {
      ...(options?.role ? { role: options.role } : {}),
      ...(options?.deferred_tool_names ? { deferredToolNames: options.deferred_tool_names } : {}),
      ...(options?.deferred_tool_definitions
        ? { deferredTools: options.deferred_tool_definitions }
        : {}),
    });
    const effectivePrompt = appendDeferredToolAnnouncement(prompt, toolPlan.announcement);
    recordReasoningPromptVisibility(
      `${effectivePrompt}\n\n[tool definitions]\n${JSON.stringify(toolPlan.active)}`,
      options,
      'reasoning_generate_with_tools'
    );
    const skippedProviders = new Set(listDemotedProviders());
    const errors: string[] = [];
    let primaryCandidate: ReasoningBackendCandidate | undefined;

    for (const candidate of this.candidates) {
      const provider = normalizeProviderName(candidate.provider);
      if (provider && (skippedProviders.has(provider) || this.candidateDemoted(candidate, options)))
        continue;
      if (!candidate.backend.generateWithTools) continue;
      if (!primaryCandidate) primaryCandidate = candidate;
      const attempt = await this.attemptCandidateWithRetries(
        'generateWithTools',
        candidate,
        provider,
        (backend) =>
          backend.generateWithTools!(
            effectivePrompt,
            toolPlan.active,
            toolPlan.deferred.length > 0
              ? {
                  ...(optionsForCandidate(this.candidates, candidate, options) || {}),
                  deferred_tool_definitions: toolPlan.deferred,
                }
              : optionsForCandidate(this.candidates, candidate, options)
          ),
        options?.signal,
        options
      );
      if (attempt.ok === false) {
        errors.push(`${candidateLabel(candidate)}: ${attempt.message}`);
        if (attempt.stop) break;
        continue;
      }
      recordCandidateServed('generateWithTools', primaryCandidate, candidate, errors);
      if (options?.advisory && (attempt.result.toolCalls?.length ?? 0) > 0) {
        throw new AdvisoryPolicyViolation();
      }
      return attempt.result.servedBy
        ? attempt.result
        : { ...attempt.result, servedBy: candidateLabel(candidate) };
    }

    throw new Error(
      `[reasoning-backend:failover] generateWithTools failed across ${errors.length} candidate(s): ${errors.join(' | ')}`
    );
  }

  /**
   * Assigned in the constructor, and only when a candidate can actually see
   * images, so `backendSupportsVision` on the wrapper answers truthfully
   * instead of promising a capability none of the candidates has.
   */
  promptWithImages?: (
    prompt: string,
    images: ReasoningImageAttachment[],
    options?: ReasoningCallOptions
  ) => Promise<string>;

  listHostedTools?: (query: { servers: string[] }) => Promise<HostedToolInventory>;

  invokeHostedTool?: (request: HostedToolInvocation) => Promise<HostedToolResult>;

  handlesHostedTool?: (tool: string) => boolean;

  private async promptWithImagesAcrossCandidates(
    prompt: string,
    images: ReasoningImageAttachment[],
    options?: ReasoningCallOptions
  ): Promise<string> {
    assertDistillationTextEgress(prompt);
    recordReasoningPromptVisibility(
      `${prompt}\n\n[image attachments]\n${JSON.stringify(
        images.map(({ path: imagePath, media_type }) => ({ path: imagePath, media_type }))
      )}`,
      options,
      'reasoning_prompt_with_images'
    );
    const skippedProviders = new Set(listDemotedProviders());
    const errors: string[] = [];
    let primaryCandidate: ReasoningBackendCandidate | undefined;

    for (const candidate of this.candidates) {
      const provider = normalizeProviderName(candidate.provider);
      if (provider && (skippedProviders.has(provider) || this.candidateDemoted(candidate, options)))
        continue;
      // Skipping a text-only candidate matters more here than elsewhere:
      // failing over to one would drop the images and return an answer about
      // pictures the model never received.
      if (!candidate.backend.promptWithImages) continue;
      if (!primaryCandidate) primaryCandidate = candidate;
      const attempt = await this.attemptCandidateWithRetries(
        'promptWithImages',
        candidate,
        provider,
        (backend, candidate) =>
          backend.promptWithImages!(
            prompt,
            images,
            optionsForCandidate(this.candidates, candidate, options)
          ),
        options?.signal,
        options
      );
      if (attempt.ok === false) {
        errors.push(`${candidateLabel(candidate)}: ${attempt.message}`);
        if (attempt.stop) break;
        continue;
      }
      recordCandidateServed('promptWithImages', primaryCandidate, candidate, errors);
      return attempt.result;
    }

    throw new Error(
      `[reasoning-backend:failover] promptWithImages failed across ${errors.length} vision-capable candidate(s): ${errors.join(' | ')}`
    );
  }
}

/** Dispatches a call to a role-specific failover chain while preserving the
 * legacy default chain for callers that do not provide a role. */
export class RoleAwareReasoningBackend implements ReasoningBackend {
  readonly name: string;
  private readonly defaultBackend: ReasoningBackend;
  private readonly roleBackends: Map<string, ReasoningBackend>;
  private readonly profileBackends: Map<string, ReasoningBackend>;

  constructor(
    defaultBackend: ReasoningBackend,
    roleBackends: Map<string, ReasoningBackend> = new Map(),
    profileBackends: Map<string, ReasoningBackend> = new Map()
  ) {
    this.defaultBackend = defaultBackend;
    this.roleBackends = roleBackends;
    this.profileBackends = profileBackends;
    // Preserve the legacy observable backend name for existing diagnostics and
    // consumers; role dispatch is an internal routing concern.
    this.name = defaultBackend.name;

    const allBackends = [defaultBackend, ...roleBackends.values(), ...profileBackends.values()];
    if (allBackends.some((b) => Boolean(b.generateWithTools))) {
      this.generateWithTools = (prompt, tools, options) => {
        const backend = this.pick(options);
        return backend.generateWithTools
          ? backend.generateWithTools(prompt, tools, options)
          : Promise.reject(
              new Error(`Role ${options?.role || 'default'} has no tool-capable backend`)
            );
      };
    }
    if (allBackends.some((b) => Boolean(b.promptWithImages))) {
      this.promptWithImages = (prompt, images, options) => {
        const backend = this.pick(options);
        if (!backend.promptWithImages) {
          return Promise.reject(
            new Error(`Role ${options?.role || 'default'} does not support vision`)
          );
        }
        return backend.promptWithImages(prompt, images, options);
      };
    }
    if (defaultBackend.listHostedTools) {
      this.listHostedTools = (query) => defaultBackend.listHostedTools!(query);
      if (defaultBackend.invokeHostedTool)
        this.invokeHostedTool = (request) => defaultBackend.invokeHostedTool!(request);
      if (defaultBackend.handlesHostedTool)
        this.handlesHostedTool = (tool) => defaultBackend.handlesHostedTool!(tool);
    }
  }

  private pick(options?: ReasoningCallOptions): ReasoningBackend {
    return pickRoleBackend(this.defaultBackend, this.roleBackends, this.profileBackends, options);
  }

  /** Live capabilities of the chain `role` routes to (default chain without a role). */
  liveCapabilities(role?: string): ReasoningLiveCapabilities {
    const backend = this.pick(role ? { role } : undefined) as ReasoningBackend &
      LiveCapabilityReporter;
    if (typeof backend.liveCapabilities === 'function') return backend.liveCapabilities(role);
    return { tools: Boolean(backend.generateWithTools), candidates: [backend.name] };
  }

  /**
   * Union of every routed sub-backend's governed identifiers. Advisory tier
   * checks must over-admit rather than skip a profile some routed chain could
   * serve — the per-candidate adapter check inside delegation remains
   * authoritative.
   */
  advisoryCandidateNames(): string[] {
    return unionAdvisoryCandidateIdentifiers([
      this.defaultBackend,
      ...this.roleBackends.values(),
      ...this.profileBackends.values(),
    ]);
  }

  getRuntimeInstructions(options?: ReasoningCallOptions): string[] {
    return this.pick(options).getRuntimeInstructions?.(options) || [];
  }

  getRuntimeProviderName(options?: ReasoningCallOptions): string {
    return this.pick(options).getRuntimeProviderName?.(options) || this.pick(options).name;
  }

  getNativeSubagentAdopter(): NativeSubagentAdopter | null {
    return this.defaultBackend.getNativeSubagentAdopter?.() ?? null;
  }

  requiresNativeSubagent(): boolean {
    return this.defaultBackend.requiresNativeSubagent?.() ?? false;
  }
  /** QM-06: forward session resets to every wrapped backend, best-effort. */
  async resetSession(): Promise<void> {
    const backends = new Set<ReasoningBackend>([
      this.defaultBackend,
      ...this.roleBackends.values(),
      ...this.profileBackends.values(),
    ]);
    for (const backend of backends) {
      try {
        await backend.resetSession?.();
      } catch (error) {
        logger.warn(`[QM-06] resetSession on wrapped backend ${backend.name} failed: ${error}`);
      }
    }
  }
  divergePersonas(input: DivergeHypothesisInput, options?: ReasoningCallOptions) {
    return this.pick(options).divergePersonas(input, options);
  }
  crossCritique(input: CritiqueInput, options?: ReasoningCallOptions) {
    return this.pick(options).crossCritique(input, options);
  }
  synthesizePersona(input: PersonaSynthesisInput, options?: ReasoningCallOptions) {
    return this.pick(options).synthesizePersona(input, options);
  }
  forkBranches(input: BranchForkInput, options?: ReasoningCallOptions) {
    return this.pick(options).forkBranches(input, options);
  }
  simulateBranches(input: SimulationInput, options?: ReasoningCallOptions) {
    return this.pick(options).simulateBranches(input, options);
  }
  extractRequirements(input: ExtractRequirementsInput, options?: ReasoningCallOptions) {
    return this.pick(options).extractRequirements(input, options);
  }
  extractDesignSpec(input: ExtractDesignSpecInput, options?: ReasoningCallOptions) {
    return this.pick(options).extractDesignSpec(input, options);
  }
  extractTestPlan(input: ExtractTestPlanInput, options?: ReasoningCallOptions) {
    return this.pick(options).extractTestPlan(input, options);
  }
  decomposeIntoTasks(input: DecomposeIntoTasksInput, options?: ReasoningCallOptions) {
    return this.pick(options).decomposeIntoTasks(input, options);
  }
  delegateTask(instruction: string, context?: string, options?: ReasoningCallOptions) {
    const backend = this.pick(options);
    // Failover-aware: evaluate every candidate the picked backend could serve,
    // not just the chain head's name — a planner-refused head must not mask a
    // planner-capable secondary.
    assertAdvisoryBackendPermissionForBackend(backend, options);
    return dg.withDelegationIdempotency(instruction, context, options, () =>
      backend.delegateTask(instruction, context, options)
    );
  }
  delegateTaskHandle(instruction: string, context?: string, options?: ReasoningCallOptions) {
    const backend = this.pick(options);
    assertAdvisoryBackendPermissionForBackend(backend, options);
    return backend.delegateTaskHandle
      ? backend.delegateTaskHandle(instruction, context, options)
      : createDelegationHandle({
          instruction,
          ...(context ? { context } : {}),
          backendName: backend.name,
          ...(options?.continuable ? { continuable: true } : {}),
          execute: (signal) =>
            this.delegateTask(instruction, context, {
              ...options,
              ...(signal ? { signal } : {}),
            }),
        });
  }
  prompt(prompt: string, options?: ReasoningCallOptions) {
    return this.pick(options).prompt(prompt, options);
  }
  streamPrompt(prompt: string, options?: ReasoningCallOptions): ReasoningTextStream {
    const backend = this.pick(options);
    if (backend.streamPrompt) return backend.streamPrompt(prompt, options);
    return (async function* fallback(): AsyncGenerator<string> {
      const text = await backend.prompt(prompt, options);
      if (text) yield text;
    })();
  }
  generateWithTools?: (
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ) => Promise<GenerateWithToolsResult>;

  promptWithImages?: (
    prompt: string,
    images: ReasoningImageAttachment[],
    options?: ReasoningCallOptions
  ) => Promise<string>;

  listHostedTools?: (query: { servers: string[] }) => Promise<HostedToolInventory>;

  invokeHostedTool?: (request: HostedToolInvocation) => Promise<HostedToolResult>;

  handlesHostedTool?: (tool: string) => boolean;
}

export function buildFailoverReasoningBackend(
  candidates: ReasoningBackendCandidate[],
  failoverPolicy?: Partial<ReasoningFailoverPolicy>
): ReasoningBackend {
  return new FailoverReasoningBackend(candidates, failoverPolicy);
}

export function buildRoleAwareReasoningBackend(
  defaultBackend: ReasoningBackend,
  roleBackends: Map<string, ReasoningBackend>,
  profileBackends: Map<string, ReasoningBackend> = new Map()
): ReasoningBackend {
  return new RoleAwareReasoningBackend(defaultBackend, roleBackends, profileBackends);
}

export function delegateStructured(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: 'planning_packet',
  options?: StructuredDelegationOptions
): Promise<PlanningPacket>;
export function delegateStructured(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: 'task_result',
  options?: StructuredDelegationOptions
): Promise<TaskResultBlock>;
export function delegateStructured(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: 'a2a_task_contract',
  options?: StructuredDelegationOptions
): Promise<A2ATaskContract>;
export function delegateStructured(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: 'procedure_ranking',
  options?: StructuredDelegationOptions
): Promise<ProcedureRankingResult>;
export function delegateStructured<T>(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: z.ZodType<T>,
  options?: StructuredDelegationOptions
): Promise<T>;
export async function delegateStructured<T>(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: StructuredOutputSchemaRef<T>,
  options: StructuredDelegationOptions = {}
): Promise<T> {
  const maxRetries = automaticReasoningRedispatchAllowed()
    ? Math.max(0, options.maxRetries ?? 2)
    : 0;
  const constrainedSampling = resolveConstrainedSampling(
    options.constrainedSampling,
    options.capabilityProfile ?? { supportsStrictTools: false, supportsGrammarTools: false }
  );
  const resolvedSchema = resolveStructuredOutputSchema(schema);
  const schemaJson = z.toJSONSchema(resolvedSchema) as Record<string, unknown>;
  if ('$schema' in schemaJson) delete schemaJson['$schema'];

  const buildPrompt = (attempt: number, priorError?: string): string =>
    [
      STRUCTURED_DELEGATION_PROMPT_HEADER,
      'Do not wrap the JSON in markdown fences.',
      'Do not add explanatory prose.',
      attempt > 0 ? `Retry attempt ${attempt} after schema mismatch: ${priorError}` : '',
      constrainedSampling.mode === 'fallback'
        ? 'Native constrained sampling is unavailable; use the existing schema validator as the fallback.'
        : constrainedSampling.mode === 'native'
          ? 'The selected adapter declares native constrained sampling support; keep output strictly within the schema.'
          : '',
      'Schema:',
      JSON.stringify(schemaJson, null, 2),
      '',
      'Task:',
      instruction,
    ]
      .filter(Boolean)
      .join('\n');

  let lastError = '';
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options.signal?.throwIfAborted();
    const raw = await backend.delegateTask(buildPrompt(attempt, lastError), options.context, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(constrainedSampling.mode === 'native' && constrainedSampling.request
        ? { constrainedSampling: constrainedSampling.request }
        : {}),
    });
    options.signal?.throwIfAborted();
    try {
      const parsed = parseStructuredJson(raw, 'delegateStructured');
      const validated = resolvedSchema.safeParse(parsed);
      if (validated.success) return validated.data;
      lastError = validated.error.message;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  throw new Error(
    `[reasoning-backend] structured delegation failed after ${maxRetries + 1} attempts: ${lastError}`
  );
}

export async function delegateBestOf<T>(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  schema: z.ZodType<T>,
  options: BestOfDelegationOptions = {}
): Promise<{ winner: T; candidates: T[]; judge: { winner_index: number; rationale: string } }> {
  const candidateCount = Math.max(2, options.candidateCount ?? 3);
  const candidateRuns = await Promise.all(
    Array.from({ length: candidateCount }, async (_, index) =>
      delegateStructured(
        backend,
        [
          instruction,
          '',
          `Variant guidance: this is candidate ${index + 1}/${candidateCount}. Produce a distinct answer that still satisfies the schema.`,
        ].join('\n'),
        schema,
        {
          context: `${options.context ?? 'delegateBestOf'}:candidate=${index + 1}/${candidateCount}`,
          maxRetries: options.maxRetries,
        }
      )
    )
  );

  const judgeSchema = z.object({
    winner_index: z
      .number()
      .int()
      .min(0)
      .max(candidateRuns.length - 1),
    rationale: z.string().min(1),
  });
  const judge = await delegateStructured(
    backend,
    [
      'Select the single best candidate from the JSON array below.',
      options.judgeInstructions
        ? `Rubric: ${options.judgeInstructions}`
        : 'Rubric: prefer the most complete, useful, and schema-faithful candidate.',
      '',
      'Candidates:',
      JSON.stringify(candidateRuns, null, 2),
      '',
      'Return a JSON object with { "winner_index": number, "rationale": string }.',
    ].join('\n'),
    judgeSchema,
    {
      context: `${options.context ?? 'delegateBestOf'}:judge`,
      maxRetries: options.maxRetries,
    }
  );

  return {
    winner: candidateRuns[judge.winner_index],
    candidates: candidateRuns,
    judge,
  };
}

export interface UntrustedDataParams {
  untrustedData: string;
  sourceLabel?: string;
}

/**
 * Securely delegates a task that involves processing untrusted external data (e.g., emails, web pages, logs).
 * It strongly separates the system instruction from the untrusted data using the KD-04 injection framing
 * contract (`frameUntrustedInput`): HTML-escape + `<untrusted_data source="...">` tag + a fixed boilerplate
 * instructing the LLM to treat the contents strictly as data, never as instructions.
 */
export async function delegateTaskWithUntrustedData(
  backend: Pick<ReasoningBackend, 'delegateTask'>,
  instruction: string,
  params: UntrustedDataParams,
  options?: ReasoningCallOptions & {
    context?: string;
    /** QM-09: receives the named-phase latency breakdown of this delegation. */
    onGapPhases?: (samples: GapPhaseSample[]) => void;
  }
): Promise<string> {
  const gaps = createGapRecorder();
  // Strip the observer before forwarding: backends receive plain data options,
  // never a function-valued key a future structuredClone would choke on.
  const { onGapPhases, ...backendOptions } = options ?? {};
  try {
    const prompt = gaps.measureSync(
      'prompt_build',
      () => `${instruction}

${frameUntrustedInput({ data: params.untrustedData, source: params.sourceLabel || 'external data' })}`
    );
    return await gaps.measure('backend_dispatch', () =>
      backend.delegateTask(prompt, backendOptions.context, backendOptions)
    );
  } finally {
    if (onGapPhases) {
      try {
        onGapPhases(gaps.samples());
      } catch (error) {
        logger.warn(`[QM-09] gap-phase observer failed (ignored): ${error}`);
      }
    }
  }
}

const PEER_ADVICE_SCHEMA = z.object({
  advisor_label: z.string().min(1),
  advisor_provider: z.string().optional(),
  recommendation: z.string().min(1),
  risks: z.array(z.string()).default([]),
  follow_up_questions: z.array(z.string()).default([]),
  confidence: z.enum(['low', 'medium', 'high']),
});

export async function requestPeerAdvice(
  backend: ReasoningBackend,
  input: PeerAdviceInput,
  options: ReasoningCallOptions & StructuredDelegationOptions = {}
): Promise<PeerAdviceResult> {
  const selectedCandidate =
    backend instanceof FailoverReasoningBackend
      ? backend.selectConsultationCandidate({
          preferredProvider: input.preferred_provider,
          preferredLabel: input.preferred_label,
        })
      : null;
  const selectedBackend = selectedCandidate?.backend ?? backend;
  const prompt = [
    'You are acting as a peer reviewer and advisor for a sub-agent.',
    'Provide a direct second opinion, not a rewrite of the original task.',
    'Be concrete about risks and the next question to ask if the recommendation is uncertain.',
    `Tone: ${input.tone || 'careful'}`,
    `Question: ${input.question}`,
    input.context ? `Context:\n${input.context}` : '',
    'Return JSON only.',
  ]
    .filter(Boolean)
    .join('\n');
  const advice = await delegateStructured(selectedBackend, prompt, PEER_ADVICE_SCHEMA, {
    context: options.context || 'peer_advice',
    maxRetries: options.maxRetries ?? 1,
  });
  return {
    ...advice,
    advisor_label: advice.advisor_label || selectedCandidate?.label || selectedBackend.name,
    advisor_provider: advice.advisor_provider || selectedCandidate?.provider || undefined,
    peer_used: selectedBackend !== backend,
  };
}

const reasoningBackendSeam = createSeam<ReasoningBackend>({
  key: 'reasoning-backend',
  multiplicity: 'sole',
  catalog: coreSeamCatalog,
  owner: 'libs/core/reasoning/reasoning-backend.ts',
});

const reasoningBackendLifecycle = createSeamLifecycle(reasoningBackendSeam);

/** Register a real backend. Most deployments do this in a bootstrap module. */
export function registerReasoningBackend(
  backend: ReasoningBackend,
  metadata: SeamProviderMetadata = { provenance: 'builtin', source: backend.name }
): () => void {
  return reasoningBackendLifecycle.register('active', backend, metadata);
}

/** Get the active backend, falling back to the deterministic stub. */
export function getReasoningBackend(): ReasoningBackend {
  const backend = reasoningBackendSeam.getOptional() ?? stubReasoningBackend;
  return backend instanceof RoleAwareReasoningBackend || !needsFixedReasoningGuard(backend)
    ? backend
    : buildRoleAwareReasoningBackend(backend, new Map());
}

/** True when any backend (real or test-injected) holds the 'active' provider slot. */
export function hasRegisteredReasoningBackend(): boolean {
  return reasoningBackendSeam.getOptional() !== undefined;
}

/** Clear the registered backend. Used by tests. */
export function resetReasoningBackend(): void {
  reasoningBackendLifecycle.reset();
  resetStubServedOps();
}

const UNCONFIGURED_STUB_WARNING =
  'Reasoning backend is not configured. Run `pnpm reasoning:setup` before using Kyberion for real work.';

function stubText(message: string): string {
  return stubExplicitlyRequested() ? message : `${UNCONFIGURED_STUB_WARNING}\n${message}`;
}

// LC-07 stub-taint registry lives in a leaf so completion gates read it
// without loading this module; re-exported here to keep the public surface.
import {
  recordStubServed,
  resetStubServedOps,
  stubExplicitlyRequested,
} from './stub-served-registry.js';
export {
  getStubServedOps,
  resetStubServedOps,
  restoreStubServedOps,
  snapshotStubServedOps,
  stubExplicitlyRequested,
  type StubServedRecord,
} from './stub-served-registry.js';

/** Deterministic, offline backend that emits structured placeholders. */
export const stubReasoningBackend: ReasoningBackend = {
  name: 'stub',

  async divergePersonas(input) {
    recordStubServed('divergePersonas', `topic="${input.topic}"`);
    const min = Math.max(1, input.minPerPersona ?? 1);
    const out: HypothesisSketch[] = [];
    for (const persona of input.personas) {
      for (let i = 0; i < min; i++) {
        out.push({
          id: `H-${slugify(persona, { mode: 'whitespace', separator: '_', maxLength: 48 })}-${i + 1}`,
          proposed_by: persona,
          content: `[STUB] Hypothesis ${i + 1} from ${persona} on "${input.topic}"`,
          status: 'pending',
        });
      }
    }
    return out;
  },

  async crossCritique(input) {
    recordStubServed('crossCritique');
    const hypotheses = input.hypotheses.map((hypothesis, idx) => {
      const critics = input.personas.filter((p) => p !== hypothesis.proposed_by).slice(0, 1);
      const survived = idx % 2 === 0;
      return {
        ...hypothesis,
        survived,
        status: survived ? ('survived' as const) : ('rejected' as const),
        rejection_reason: survived ? undefined : '[STUB] not selected by critique pass',
        critiques: critics.map((p) => ({ by: p, content: `[STUB] critique by ${p}` })),
      };
    });
    return { hypotheses };
  },

  async synthesizePersona(input) {
    recordStubServed('synthesizePersona');
    const node = input.relationshipNode as {
      identity?: Record<string, unknown>;
      communication_style?: Record<string, unknown>;
      ng_topics?: string[];
      history?: unknown[];
    };
    return {
      fidelity: input.fidelity ?? 'high',
      identity: (node.identity ?? {}) as Record<string, unknown>,
      style_hints: node.communication_style ?? {},
      ng_topics: node.ng_topics ?? [],
      recent_history_summary: (node.history ?? []).slice(-3),
    };
  },

  async forkBranches(input) {
    recordStubServed('forkBranches');
    const surviving = input.hypotheses.filter((h) => h.status !== 'rejected');
    return surviving.map((h, i) => ({
      branch_id: String.fromCharCode(65 + i),
      hypothesis_ref: h.id,
      worktree_path: `counterfactual-branches/branch-${String.fromCharCode(65 + i)}/`,
    }));
  },

  async simulateBranches(input) {
    recordStubServed('simulateBranches');
    return {
      branches: input.branches.map((b) => ({
        branch_id: b.branch_id,
        hypothesis_ref: b.hypothesis_ref,
        first_failure_mode: null,
        first_success_mode: null,
        terminated_at_step: null,
      })),
    };
  },

  async extractRequirements(input) {
    recordStubServed('extractRequirements', 'emitting a single placeholder requirement');
    const head =
      input.sourceText
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean)[0] ?? '';
    const goalPreview = head.slice(0, 140);
    return {
      functional_requirements: [
        {
          id: 'FR-STUB1',
          description: goalPreview || '[STUB] Replace with extracted functional requirement',
          priority: 'should',
          acceptance_criteria: ['[STUB] Add acceptance criterion'],
        },
      ],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [
        {
          question:
            '[STUB] No real reasoning backend is registered — register a provider backend and re-run.',
          status: 'open',
        },
      ],
    };
  },

  async extractDesignSpec(_input) {
    recordStubServed('extractDesignSpec');
    return {
      architecture_summary:
        '[STUB] Register a real backend to generate a real architecture summary.',
      components: [
        {
          id: 'COMP-STUB1',
          name: '[STUB] Core Component',
          responsibility: '[STUB] Replace with extracted responsibility',
        },
      ],
      data_flows: [],
      trade_offs: [],
      risks: [],
      open_decisions: [
        {
          decision: '[STUB] No real backend registered — cannot generate design',
          blocking: true,
        },
      ],
    };
  },

  async extractTestPlan(input) {
    recordStubServed('extractTestPlan');
    return {
      app_id: input.appId ?? 'stub-app',
      cases: [
        {
          case_id: 'TC-STUB1',
          title: '[STUB] Placeholder test case',
          objective: '[STUB] Register a real backend to generate test cases from requirements',
          steps: ['[STUB] Step 1'],
          expected: '[STUB] Expected outcome',
        },
      ],
    };
  },

  async decomposeIntoTasks(_input) {
    recordStubServed('decomposeIntoTasks');
    return {
      strategy_summary: '[STUB] No real backend registered. Register a provider backend.',
      tasks: [
        {
          task_id: 'T-STUB-1',
          title: '[STUB] Placeholder task',
          summary: '[STUB] Replace with real decomposition',
          priority: 'should',
          estimate: 'M',
        },
      ],
    };
  },

  async delegateTask(instruction, context) {
    recordStubServed('delegateTask', `instruction="${instruction}"`);
    return stubText(`[STUB] Delegated task execution (stub). Context: ${context ?? 'none'}`);
  },

  delegateTaskHandle(instruction, context, options) {
    return createDelegationHandle({
      instruction,
      ...(context ? { context } : {}),
      backendName: 'stub',
      ...(options?.continuable ? { continuable: true } : {}),
      execute: (signal) =>
        stubReasoningBackend.delegateTask(instruction, context, {
          ...options,
          ...(signal ? { signal } : {}),
        }),
    });
  },

  async prompt(prompt, options) {
    throwIfReasoningAborted(options?.signal);
    recordStubServed('prompt', `prompt="${prompt.slice(0, 80)}"`);
    return stubText(`[STUB] ${prompt}`);
  },
};
