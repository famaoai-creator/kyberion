import { setTimeout as delay } from 'node:timers/promises';
import { recordGovernanceAction } from '@agent/core/governance/governance-action-recorder';
import { baseRoleEnvText } from '@agent/core/foundation';
import { TraceContext, finalizeAndPersist, persistTrace } from '@agent/core/analysis/trace';
import { logger } from '@agent/core/core';
import {
  safeExecResult,
  safeExecResultAsync,
  safeExecShellScript,
  safeExecShellScriptAsync,
  safeExistsSync,
  safeMkdir,
  safeWriteFile,
  type SafeShell,
} from '@agent/core/secure-io';
import { retry } from '@agent/core/async-utils';
import { resolveVars, runAssertConditions } from '@agent/core/pipeline/logic-utils';
import { capabilityEntry, pathResolver } from '@agent/core/path-resolver';
import type { ReasoningCallOptions } from '@agent/core/reasoning/reasoning-backend';
import { buildWorkingPrinciplesLines } from '@agent/core/working-principles';
import {
  determineActuatorStepType,
  resolveActuatorOperation,
} from '@agent/core/actuator/actuator-op-registry';
import {
  isActuatorContextPatch,
  isPipelineRunEnvelope,
  stripActuatorContextPatchBrand,
} from '@agent/core/actuator/actuator-sdk';
import { checkActuatorCapabilities } from '@agent/core/actuator/actuator-capability';
import { validateOpInput } from '@agent/core/pipeline/op-input-contracts';
import { getRegisteredEnv } from '@agent/core/foundation/env';
import { nowIso } from '@agent/core/foundation/time';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import type {
  PipelineRunJournalHandle,
  PipelineRunJournalState,
  PipelineRunSuspendedPayload,
} from '@agent/core/pipeline/pipeline-run-journal';

import * as nodePath from 'node:path';
import {
  type PipelineAdfStep,
  type PipelineStepReasoning,
} from '@agent/core/pipeline/pipeline-contract';
import { type PipelineFailure } from './pipeline-result-reporting.js';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPipelinePromptVisibilityContext } from './pipeline-reasoning-visibility.js';
import type { PipelineExecutionMode } from './pipeline-diagnostic-profile.js';

export function registeredEnv(name: string): string | undefined {
  return getRegisteredEnv<string>(name) as string | undefined;
}

/** Resolve the effective step type from role/type. role takes precedence. */
export function resolveStepType(step: PipelineAdfStep): string {
  if (step.role) {
    if (step.role === 'source') return 'capture';
    if (step.role === 'transform') return 'transform';
    if (step.role === 'sink') return 'apply';
    if (step.role === 'gate') return 'control';
  }
  if (step.type) return step.type;
  // No declared role/type: the op registry is the truth for actuator ops —
  // a blind 'apply' default routed transform ops into the wrong dispatch
  // switch (UNKNOWN_OP inside the actuator; found by loop simulation).
  if (typeof step.op === 'string' && step.op.includes(':')) {
    const [domain, action] = step.op.split(':');
    try {
      return determineActuatorStepType(domain, action);
    } catch {
      /* unregistered op — keep the legacy default */
    }
  }
  return 'apply';
}

/** Resolve the export key from produces / params.export_as. produces takes precedence. */
export function resolveExportKey(step: PipelineAdfStep, defaultKey: string): string {
  if (step.produces) {
    return typeof step.produces === 'string' ? step.produces : step.produces.channel;
  }
  return String(step.params?.export_as ?? defaultKey);
}

export type RunStepResult = {
  op: string;
  status: 'success' | 'failed' | 'skipped' | 'recovered';
  error?: string;
};

export function runTsFallbackPipeline(
  fallbackPath: string,
  options: { trustResolved?: boolean; projectTrustApprovalId?: string } = {}
): ReturnType<typeof safeExecResult> {
  const fallbackEntry = pathResolver.rootResolve('scripts/run_pipeline.ts');
  const tsxAvailable = safeExecResult('node', ['--import', 'tsx', '--eval', 'process.exitCode=0'], {
    cwd: pathResolver.rootDir(),
    env: {
      KYBERION_PIPELINE_FALLBACK_ACTIVE: '1',
    },
  });
  if (tsxAvailable.status !== 0) {
    const message =
      'tsx fallback is unavailable. Run `pnpm build` so dist/scripts/run_pipeline.js is available.';
    logger.error(`❌ [PIPELINE] ${message}`);
    throw new Error(message);
  }
  logger.warn(
    `⚠️ [PIPELINE] Running fallback pipeline from source because dist/scripts/run_pipeline.js was not used: ${fallbackPath}`
  );
  const args = ['--import', 'tsx', fallbackEntry, '--input', fallbackPath];
  // A fallback is a new CLI process, so carry the already-resolved decision
  // explicitly. Never widen it: false/omitted stays pre-trust.
  if (options.trustResolved === true) args.push('--trust-project');
  if (options.projectTrustApprovalId) {
    args.push('--project-trust-approval', options.projectTrustApprovalId);
  }
  return safeExecResult('node', args, {
    cwd: pathResolver.rootDir(),
    env: {
      KYBERION_PIPELINE_FALLBACK_ACTIVE: '1',
    },
  });
}

export function recordFallbackOutcome(
  trace: TraceContext,
  fallbackPath: string,
  failure: PipelineFailure,
  outcome: { status: number; error?: unknown }
): boolean {
  const recovered = outcome.status === 0;
  const fallbackError =
    outcome.error instanceof Error ? outcome.error.message : String(outcome.error || '');
  trace.addEvent(recovered ? 'pipeline.fallback_succeeded' : 'pipeline.fallback_failed', {
    fallback_pipeline: fallbackPath,
    primary_error_category: failure.classification.category,
    primary_error_rule_id: failure.classification.ruleId,
    fallback_exit_status: outcome.status,
    ...(fallbackError ? { fallback_error: fallbackError } : {}),
  });
  return recovered;
}

export function tryPermissionFallback(
  pipeline: Record<string, unknown>,
  failure: PipelineFailure,
  trace: TraceContext,
  options: { trustResolved?: boolean; projectTrustApprovalId?: string } = {}
): boolean {
  const fallbackPath = String(pipeline.fallback_pipeline || '');
  if (
    !fallbackPath ||
    failure.classification.category !== 'permission_denied' ||
    registeredEnv('KYBERION_PIPELINE_FALLBACK_ACTIVE')
  ) {
    return false;
  }

  logger.warn(
    `⚠️ [PIPELINE] Primary first-win failed with permission denial. Running fallback pipeline: ${fallbackPath}`
  );
  trace.addEvent('pipeline.fallback_started', {
    fallback_pipeline: fallbackPath,
    primary_error_category: failure.classification.category,
    primary_error_rule_id: failure.classification.ruleId,
  });

  try {
    const fallbackResult = runTsFallbackPipeline(fallbackPath, options);
    const recovered = recordFallbackOutcome(trace, fallbackPath, failure, fallbackResult);
    if (recovered) {
      logger.success(`✅ [PIPELINE] Fallback succeeded: ${fallbackPath}`);
      return true;
    }
    logger.error(`❌ [PIPELINE] Fallback failed: ${fallbackPath}`);
    if (fallbackResult.stdout.trim()) logger.error(fallbackResult.stdout.trim());
    if (fallbackResult.stderr.trim()) logger.error(fallbackResult.stderr.trim());
  } catch (error: any) {
    recordFallbackOutcome(trace, fallbackPath, failure, {
      status: 1,
      error: error?.message ?? String(error),
    });
    logger.error(`❌ [PIPELINE] Fallback failed: ${fallbackPath}`);
  }
  return false;
}

export function finalizePipelineTrace(
  trace: TraceContext,
  recovered = false,
  opts?: { dir?: string; localOnly?: boolean }
) {
  if (!recovered) return finalizeAndPersist(trace, opts);
  const finalized = trace.finalize();
  // A recovered run retains the failed primary child span, but its final outcome is successful.
  finalized.rootSpan.status = 'ok';
  return { trace: finalized, path: persistTrace(finalized, opts) };
}

export interface NormalizedStepBudget {
  cost_cap_tokens?: number;
  max_prompt_chars?: number;
  max_response_chars?: number;
  max_combined_chars?: number;
  approval_required?: boolean;
  approval_ref?: string;
}

export interface ReasoningStepPolicy {
  effort?: 'low' | 'medium' | 'high';
  budget?: NormalizedStepBudget;
  reasoning?: PipelineStepReasoning;
}

export function normalizeStepBudget(raw: unknown): NormalizedStepBudget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const budget = raw as Record<string, unknown>;
  const normalized: NormalizedStepBudget = {};
  const coercePositiveInt = (value: unknown): number | undefined => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    const rounded = Math.floor(value);
    return rounded > 0 ? rounded : undefined;
  };
  const costCapTokens = coercePositiveInt(budget.cost_cap_tokens ?? budget.costCapTokens);
  const maxPromptChars = coercePositiveInt(budget.max_prompt_chars ?? budget.maxPromptChars);
  const maxResponseChars = coercePositiveInt(budget.max_response_chars ?? budget.maxResponseChars);
  const maxCombinedChars = coercePositiveInt(budget.max_combined_chars ?? budget.maxCombinedChars);
  if (costCapTokens !== undefined) normalized.cost_cap_tokens = costCapTokens;
  if (maxPromptChars !== undefined) normalized.max_prompt_chars = maxPromptChars;
  if (maxResponseChars !== undefined) normalized.max_response_chars = maxResponseChars;
  if (maxCombinedChars !== undefined) normalized.max_combined_chars = maxCombinedChars;
  if (budget.approval_required === true || budget.approvalRequired === true) {
    normalized.approval_required = true;
  }
  if (typeof budget.approval_ref === 'string' && budget.approval_ref.trim()) {
    normalized.approval_ref = budget.approval_ref.trim();
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeReasoningPolicy(step: PipelineAdfStep): ReasoningStepPolicy {
  return {
    effort:
      step.effort === 'low' || step.effort === 'medium' || step.effort === 'high'
        ? step.effort
        : undefined,
    budget: normalizeStepBudget(step.budget),
    reasoning: step.reasoning,
  };
}

export function summarizeReasoningPolicy(
  policy: ReasoningStepPolicy
): Record<string, string | number | boolean> {
  const summary: Record<string, string | number | boolean> = {};
  if (policy.effort) summary.step_effort = policy.effort;
  if (policy.budget?.cost_cap_tokens !== undefined)
    summary.budget_cost_cap_tokens = policy.budget.cost_cap_tokens;
  if (policy.budget?.max_prompt_chars !== undefined)
    summary.budget_max_prompt_chars = policy.budget.max_prompt_chars;
  if (policy.budget?.max_response_chars !== undefined)
    summary.budget_max_response_chars = policy.budget.max_response_chars;
  if (policy.budget?.max_combined_chars !== undefined)
    summary.budget_max_combined_chars = policy.budget.max_combined_chars;
  if (policy.budget?.approval_required) summary.budget_approval_required = true;
  return summary;
}

export function buildReasoningPolicyNote(policy: ReasoningStepPolicy): string {
  const parts: string[] = [];
  if (policy.effort) parts.push(`effort=${policy.effort}`);
  if (policy.budget?.cost_cap_tokens !== undefined)
    parts.push(`cost_cap_tokens=${policy.budget.cost_cap_tokens}`);
  if (policy.budget?.max_prompt_chars !== undefined)
    parts.push(`max_prompt_chars=${policy.budget.max_prompt_chars}`);
  if (policy.budget?.max_response_chars !== undefined)
    parts.push(`max_response_chars=${policy.budget.max_response_chars}`);
  if (policy.budget?.max_combined_chars !== undefined)
    parts.push(`max_combined_chars=${policy.budget.max_combined_chars}`);
  if (policy.budget?.approval_required) parts.push('approval_required=true');
  if (policy.reasoning?.profile) parts.push(`profile=${policy.reasoning.profile}`);
  if (policy.reasoning?.provider) parts.push(`provider=${policy.reasoning.provider}`);
  if (policy.reasoning?.model) parts.push(`model=${policy.reasoning.model}`);
  if (policy.reasoning?.permission_mode)
    parts.push(`permission=${policy.reasoning.permission_mode}`);
  return parts.length > 0 ? `\n\n[policy ${parts.join(' ')}]` : '';
}

export async function resolvePipelineReasoningOptions(
  policy: ReasoningStepPolicy,
  ctx: Record<string, unknown>,
  stepId: string,
  trace?: TraceContext
): Promise<ReasoningCallOptions> {
  const reasoning = policy.reasoning;
  const resolvedPersona =
    (typeof ctx.persona === 'string' ? ctx.persona : undefined) ||
    (typeof ctx.assigned_persona === 'string' ? ctx.assigned_persona : undefined) ||
    baseRoleEnvText() ||
    'default';
  // `unknown` is the "no identity resolved" sentinel, not a persona; treating it
  // as one leaks into the reasoning role and fails every `reasoning:*` step in an
  // un-onboarded environment.
  const persona = resolvedPersona === 'unknown' ? 'default' : resolvedPersona;
  const { resolveStepReasoningRoute, isReasoningRole } =
    await import('@agent/core/reasoning/reasoning-route-resolver');
  const route = resolveStepReasoningRoute({
    stepId,
    persona,
    ...(reasoning ? { step: reasoning } : {}),
    ...(reasoning?.tags ? { tags: reasoning.tags } : {}),
    ...(typeof ctx.__pipeline_reasoning_profile === 'string'
      ? { pipelineProfile: ctx.__pipeline_reasoning_profile }
      : {}),
    env: process.env,
  });
  trace?.addEvent('reasoning.route_selected', {
    step_id: stepId,
    profile: route.profile || 'default',
    mode: route.mode || 'default',
    ...(route.model ? { model: route.model } : {}),
    permission_mode: route.permission_mode,
    source: route.source,
    provenance: route.provenance.join(','),
  });
  return {
    ...(route.profile ? { route_profile: route.profile } : {}),
    ...(route.model ? { model: route.model } : {}),
    ...(reasoning?.model_tier ? { model_tier: reasoning.model_tier } : {}),
    ...(route.capability_profile ? { profile: route.capability_profile } : {}),
    permission_mode: route.permission_mode,
    ...(persona !== 'default' && isReasoningRole(persona) ? { role: persona } : {}),
  } satisfies ReasoningCallOptions;
}

export async function resolvePipelineFacetNote(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<string> {
  const raw = params._facets ?? params.facets;
  if (!raw || typeof raw !== 'object') return '';
  const { getReasoningPayloadScope } = await import('@agent/core/reasoning/reasoning-egress-scope');
  const { renderFacets, resolveFacets } = await import('@agent/core/facet-registry');
  const { resolveIdentityContext } = await import('@agent/core/authority');
  const request = raw as {
    persona?: string;
    policies?: string[];
    instructions?: string[];
    output_contract?: string;
  };
  const tierValue =
    ctx.__knowledge_tier ??
    ctx.knowledge_tier ??
    registeredEnv('KYBERION_KNOWLEDGE_TIER') ??
    'public';
  const tier = tierValue === 'personal' || tierValue === 'confidential' ? tierValue : 'public';
  const requestedTenantSlug =
    typeof ctx.tenant_slug === 'string'
      ? ctx.tenant_slug
      : typeof ctx.tenant_id === 'string'
        ? ctx.tenant_id
        : undefined;
  const payloadScope = getReasoningPayloadScope();
  const identityTenant = resolveIdentityContext().tenantSlug;
  const authorizedTenant = payloadScope?.tenant_slug || identityTenant;
  if (requestedTenantSlug && authorizedTenant && requestedTenantSlug !== authorizedTenant) {
    throw new Error(
      `[FACET_SCOPE_DENIED] requested tenant '${requestedTenantSlug}' does not match the authorized tenant scope`
    );
  }
  if (requestedTenantSlug && !authorizedTenant) {
    throw new Error(
      '[FACET_SCOPE_DENIED] tenant facet resolution requires an authorized tenant scope'
    );
  }
  return renderFacets(
    resolveFacets(request, { tier, ...(authorizedTenant ? { tenantSlug: authorizedTenant } : {}) })
  );
}

export async function runPipelineReportPhase(
  step: PipelineAdfStep,
  ctx: Record<string, unknown>,
  trace?: TraceContext
): Promise<Record<string, unknown>> {
  const reports = step.report
    ? (Array.isArray(step.report) ? step.report : [step.report])
        .slice()
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];
  if (reports.length === 0) return ctx;
  const { getReasoningBackend } = await import('@agent/core/reasoning/reasoning-backend');
  const { executeReportContract } = await import('@agent/core/report-contract');
  const backend = getReasoningBackend();
  let workingCtx = ctx;
  for (const contract of reports) {
    let reportSucceeded = false;
    trace?.startSpan(`phase.report.${step.id || step.op}`, {
      phase: 'report',
      schema_ref: contract.schema_ref,
      ...(contract.use_judge ? { use_judge: true } : {}),
      order: contract.order ?? 0,
    });
    try {
      const report = await executeReportContract(
        backend,
        contract,
        [
          `Summarize the completed perform phase for step ${step.id || step.op}.`,
          'The report phase is read-only. Do not request or perform external side effects.',
          `Perform context:\n${JSON.stringify(workingCtx)}`,
        ].join('\n\n')
      );
      const exportKey = contract.export_as || 'last_report';
      trace?.addEvent('report.completed', {
        step_id: step.id || step.op,
        schema_ref: contract.schema_ref,
        export_as: exportKey,
        order: contract.order ?? 0,
        ...(contract.use_judge ? { use_judge: true } : {}),
      });
      workingCtx = { ...workingCtx, [exportKey]: report };
      reportSucceeded = true;
    } catch (error) {
      trace?.addEvent('report.failed', {
        step_id: step.id || step.op,
        schema_ref: contract.schema_ref,
        error: error instanceof Error ? error.message : String(error),
      });
      trace?.endSpan('error', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      if (reportSucceeded) trace?.endSpan('ok');
    }
  }
  return workingCtx;
}

export function isReasoningBudgetExceeded(
  policy: ReasoningStepPolicy,
  prompt: string,
  responseText: string
): string | null {
  const promptChars = prompt.length;
  const responseChars = responseText.length;
  const combinedChars = promptChars + responseChars;
  if (
    policy.budget?.max_prompt_chars !== undefined &&
    promptChars > policy.budget.max_prompt_chars
  ) {
    return `prompt budget exceeded (${promptChars}/${policy.budget.max_prompt_chars} chars)`;
  }
  if (
    policy.budget?.max_response_chars !== undefined &&
    responseChars > policy.budget.max_response_chars
  ) {
    return `response budget exceeded (${responseChars}/${policy.budget.max_response_chars} chars)`;
  }
  if (
    policy.budget?.max_combined_chars !== undefined &&
    combinedChars > policy.budget.max_combined_chars
  ) {
    return `combined budget exceeded (${combinedChars}/${policy.budget.max_combined_chars} chars)`;
  }
  return null;
}

export interface FlowValidationError {
  stepId: string;
  missing: string[];
}

/**
 * Pre-execution validation: checks that every channel listed in `consumes`
 * was produced by a preceding step (or is present in the initial context).
 * Returns an array of errors (empty = valid).
 */
export function validateFlow(
  steps: PipelineAdfStep[],
  initialCtx: Record<string, unknown> = {}
): FlowValidationError[] {
  const available = new Set<string>(Object.keys(initialCtx));
  const errors: FlowValidationError[] = [];

  for (const step of steps) {
    const id = step.id ?? step.op;
    const consumed = step.consumes
      ? Array.isArray(step.consumes)
        ? step.consumes
        : [step.consumes]
      : [];
    const missing = consumed.filter((ch) => !available.has(ch));
    if (missing.length > 0) errors.push({ stepId: id, missing });

    // Register what this step produces for downstream steps
    if (step.produces) {
      const ch = typeof step.produces === 'string' ? step.produces : step.produces.channel;
      available.add(ch);
    } else if (step.params?.export_as && typeof step.params.export_as === 'string') {
      available.add(step.params.export_as);
    }
    // Gate steps don't block channel availability — nested steps are handled separately
  }
  return errors;
}

export function formatFlowValidationErrors(errors: FlowValidationError[]): string {
  return errors
    .map(
      (error) => `Step "${error.stepId}" consumes unknown channel(s): ${error.missing.join(', ')}`
    )
    .join('; ');
}

export type DispatchFunc = (
  op: string,
  params: any,
  ctx: Record<string, unknown>,
  type?: string,
  trace?: TraceContext,
  policy?: ReasoningStepPolicy,
  authority?: Pick<RunStepsOptions, 'assertExecutionCurrent' | 'executionSignal'>
) => Promise<{ handled: boolean; ctx: Record<string, unknown> }>;

export const dispatchCache: Record<string, DispatchFunc> = {};
export const moduleCache: Record<string, any> = {};

/** A trusted caller fence, never sourced from pipeline JSON or context. */
export function assertPipelineExecutionCurrent(options: {
  assertExecutionCurrent?: () => void;
  executionSignal?: AbortSignal;
}): void {
  try {
    options.executionSignal?.throwIfAborted();
    options.assertExecutionCurrent?.();
  } catch (error) {
    const stopped = new Error(
      'Pipeline execution ownership/deadline refused: ' +
        (error instanceof Error ? error.message : String(error))
    );
    (stopped as Error & { adfControlFlow: string }).adfControlFlow = 'preflight';
    throw stopped;
  }
}

export interface RunStepsOptions {
  assertExecutionCurrent?: () => void;
  executionSignal?: AbortSignal;
  /** Trusted restrictive mode; never read from ADF/context. */
  executionMode?: PipelineExecutionMode;
  /** Current diagnostic approval/configuration check immediately before the write. */
  validateDiagnosticEffect?: () => void;
  trace?: TraceContext;
  _includeStack?: ReadonlySet<string>;
  pipelinePath?: string;
  quiet?: boolean;
  /** Trusted execution-boundary signal for human-gated operations. */
  hasHuman?: boolean;
  /** Trusted task/Dot admission mode; unrecognized effects need a human. */
  delegatedExecution?: 'require';
  /** Explicit project-trust decision for pipeline/template loading. */
  trustResolved?: boolean;
  /** Durable human approval for the exact project-local resource being loaded. */
  projectTrustApprovalId?: string;
  /** The run's declared payload scope — approval records must bind this so
   * resume validation (which compares record scope to the journal snapshot)
   * agrees. Falls back to the ambient scope when unset. */
  payloadScope?: { tier: string; tenant_slug?: string };
  runJournal?: PipelineRunJournalHandle;
  resumeState?: PipelineRunJournalState;
  runId?: string;
  /** Prevent an invalid flow from re-entering the repair gate indefinitely. */
  _adfRepairAttempted?: boolean;
  /** Execute a nested validated pipeline without spawning run_pipeline. */
  runPipelineFile?: (
    inputPath: string,
    options?: {
      context?: Record<string, unknown>;
      quiet?: boolean;
      hasHuman?: boolean;
      trustResolved?: boolean;
      projectTrustApprovalId?: string;
    }
  ) => Promise<{
    status?: string;
    results: unknown[];
    context: Record<string, unknown>;
  }>;
}

export function resolvePipelineHumanPresence(): boolean | undefined {
  if (registeredEnv('KYBERION_NON_INTERACTIVE') === '1') return false;
  if (process.stdin.isTTY && process.stdout.isTTY) return true;
  return undefined;
}

export class PipelineSuspendedError extends Error {
  readonly adfControlFlow = 'suspend' as const;
  readonly suspension: PipelineRunSuspendedPayload;

  constructor(suspension: PipelineRunSuspendedPayload) {
    super(`[PIPELINE_SUSPENDED] awaiting approval ${suspension.approval_request_id}`);
    this.name = 'PipelineSuspendedError';
    this.suspension = suspension;
  }
}

export function resolveParamsRecursive(params: any, ctx: any): any {
  if (Array.isArray(params)) {
    return params.map((item) => resolveParamsRecursive(item, ctx));
  }
  if (params && typeof params === 'object') {
    return Object.fromEntries(
      Object.entries(params).map(([key, value]) => [key, resolveParamsRecursive(value, ctx)])
    );
  }
  return resolveVars(params, ctx);
}

// Marks a genuine step failure inside an actuator's internal multi-step
// engine (handleAction returned status:'failed' rather than throwing).
export class ActuatorStepFailedError extends Error {}

/**
 * Select the context a `reasoning:*` step reasons over, honouring a declared
 * falsy value.
 *
 * Same falsy-fallback class as `runInlineCoreTransform`: params are
 * template-resolved before dispatch, so `context: "{{loop.count}}"` reaches
 * this point as the number 0 and the previous `params.context || ctx` swapped
 * that valid, deliberately narrow context for the entire pipeline context
 * object — the model then saw every channel in the run instead of the one
 * value the author scoped it to. Only an absent (or null) `context` means
 * "reason over the whole context".
 */
export function resolveReasoningContextParam(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): unknown {
  if (Array.isArray(params.context)) {
    return params.context.map((item) => (typeof item === 'string' ? resolveVars(item, ctx) : item));
  }
  if (typeof params.context === 'string') return resolveVars(params.context, ctx);
  return params.context ?? ctx;
}

/**
 * ADF engine routing collapses capture/transform into `apply` via
 * `prepareEngineSteps` / `resolveEngineStepType`. Recover the catalog kind so
 * payload mapping still targets `last_capture` / `last_transform`.
 */
export function resolveSemanticActuatorStepKind(
  domain: string,
  op: string,
  engineType: string | undefined
): string | undefined {
  if (engineType === 'capture' || engineType === 'transform' || engineType === 'control') {
    return engineType;
  }
  try {
    return determineActuatorStepType(domain, op);
  } catch {
    return engineType;
  }
}

/**
 * Map normalized actuator SDK output onto pipeline context.
 * Expects payload / context-patch (never a run envelope — SDK strips those).
 */
export function mapActuatorDispatchOutputToContext(
  ctx: Record<string, unknown>,
  output: unknown,
  type: string | undefined,
  params: Record<string, unknown>
): Record<string, unknown> {
  if (isPipelineRunEnvelope(output)) {
    throw new Error(
      '[ACTUATOR_OUTPUT_ENVELOPE] Catalog dispatch returned a pipeline run envelope; normalize at the SDK boundary'
    );
  }
  if (isActuatorContextPatch(output)) {
    return { ...ctx, ...stripActuatorContextPatchBrand(output) };
  }
  const explicitExport =
    typeof params.export_as === 'string' && params.export_as.trim()
      ? params.export_as.trim()
      : undefined;
  if (explicitExport || type === 'capture' || type === 'transform') {
    const exportKey = explicitExport || (type === 'transform' ? 'last_transform' : 'last_capture');
    return { ...ctx, [exportKey]: output };
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    return { ...ctx, ...(output as Record<string, unknown>) };
  }
  return { ...ctx, [explicitExport || 'last_actuator_result']: output };
}

export async function loadActuatorDispatch(
  domain: string,
  resolvedOperation?: ReturnType<typeof resolveActuatorOperation>
): Promise<DispatchFunc> {
  if (resolvedOperation?.handler) {
    const handler = resolvedOperation.handler;
    return (op, params, ctx, type, trace, policy) =>
      handler(op, params, ctx, type as any, trace, policy);
  }
  if (dispatchCache[domain]) return dispatchCache[domain];

  if (domain === 'reasoning') {
    dispatchCache[domain] = async (op, params, ctx, type, _trace?, policy?, authority?) => {
      const { getReasoningBackend } = await import('@agent/core/reasoning/reasoning-backend');
      const { getReasoningRuntimeInstructions, renderRuntimeInstructions } =
        await import('@agent/core/reasoning/reasoning-runtime-instructions');
      const backend = getReasoningBackend();
      if (REASONING_LEAF_OPS.has(op)) {
        const resolvedInstruction =
          typeof params.instruction === 'string'
            ? resolveVars(params.instruction, ctx)
            : params.instruction;
        const resolvedContext = resolveReasoningContextParam(params, ctx);
        const reasoningPolicy =
          (params._reasoning_policy as ReasoningStepPolicy | undefined) ?? policy;
        const routeOptions = await resolvePipelineReasoningOptions(
          reasoningPolicy || {},
          ctx,
          String(params.step_id || params.op || 'reasoning'),
          _trace
        );
        const facetNote = await resolvePipelineFacetNote(params, ctx);
        const promptVisibility = buildPipelinePromptVisibilityContext(ctx);
        const reasoningCallOptions = {
          effort: reasoningPolicy?.effort,
          budget: reasoningPolicy?.budget,
          ...routeOptions,
          ...(promptVisibility ? { prompt_visibility: promptVisibility } : {}),
        };
        const runtimeNote = renderRuntimeInstructions(
          getReasoningRuntimeInstructions(backend, reasoningCallOptions)
        );
        const workingPrinciples = buildWorkingPrinciplesLines(
          typeof (reasoningCallOptions as { role?: unknown }).role === 'string'
            ? (reasoningCallOptions as unknown as { role: string }).role
            : undefined
        ).join('\n');
        const prompt = `Instruction: ${resolvedInstruction || 'Analyze the context.'}\nContext: ${JSON.stringify(resolvedContext)}${facetNote ? `\n\n${facetNote}` : ''}\n\n${workingPrinciples}${runtimeNote ? `\n\n${runtimeNote}` : ''}${buildReasoningPolicyNote(reasoningPolicy || {})}`;
        const preCallBudgetError = isReasoningBudgetExceeded(reasoningPolicy || {}, prompt, '');
        if (preCallBudgetError) {
          throw new Error(
            `Reasoning budget exceeded${reasoningPolicy?.budget?.approval_required ? '; approval required' : ''}: ${preCallBudgetError}`
          );
        }
        const invoke = (signal?: AbortSignal) => {
          const callOptions = { ...reasoningCallOptions, ...(signal ? { signal } : {}) };
          if (shouldUseSubagentForReasoningStep(params)) {
            return backend.delegateTask(
              [String(resolvedInstruction || 'Analyze the context.'), workingPrinciples, runtimeNote]
                .filter(Boolean)
                .join('\n\n'),
              JSON.stringify(resolvedContext),
              callOptions as any
            );
          }
          return retry(
            () => {
              signal?.throwIfAborted();
              return backend.prompt(prompt, callOptions as any);
            },
            {
              maxRetries: 2,
              initialDelayMs: 3000,
              maxDelayMs: 15000,
              factor: 2,
              shouldRetry: (err: Error) =>
                !signal?.aborted &&
                (err.message.includes('timed out') ||
                  err.message.includes('INVALID_STREAM') ||
                  err.message.includes('empty response') ||
                  err.message.includes('missing "response"')),
              onRetry: (err: Error, attempt: number) =>
                logger.warn(
                  `  [REASONING] Retry ${attempt}/2 for reasoning:analyze — ${err.message.slice(0, 120)}`
                ),
            }
          );
        };
        const rawResponse = authority?.assertExecutionCurrent || authority?.executionSignal
          ? await runWithPipelineAuthority(authority, invoke)
          : await invoke();
        const postCallBudgetError = isReasoningBudgetExceeded(
          reasoningPolicy || {},
          prompt,
          String(rawResponse || '')
        );
        if (postCallBudgetError) {
          throw new Error(
            `Reasoning budget exceeded${reasoningPolicy?.budget?.approval_required ? '; approval required' : ''}: ${postCallBudgetError}`
          );
        }
        return {
          handled: true,
          ctx: { ...ctx, [params.export_as || 'last_reasoning']: rawResponse },
        };
      }
      return { handled: false, ctx };
    };
    return dispatchCache[domain];
  }

  const { resolveProviderCapabilityId, invokeProviderCapability } =
    await import('@agent/core/provider/provider-bridge');

  dispatchCache[domain] = async (op, params, ctx, type, trace?) => {
    // SA-05 Task 1: actuator dispatch feeds kill-switch anomaly tracking.
    recordGovernanceAction(
      baseRoleEnvText() || 'unknown',
      'actuator_dispatch',
      `${domain}:${op}`,
      false
    );
    const resolvedId = resolveProviderCapabilityId(domain, op);
    if (resolvedId) {
      const result = await invokeProviderCapability({
        capabilityId: resolvedId,
        args: params.args,
        payload: params.payload || params.instruction || params.prompt,
        context: ctx,
      });
      let parsed: unknown = result;
      try {
        parsed = parseSafeJsonInput(result, 'pipeline provider output');
      } catch (err) {
        logger.warn(`[run_pipeline] provider output was not safe JSON; preserving text: ${err}`);
      }
      return {
        handled: true,
        ctx: { ...ctx, [params.export_as || 'last_provider_result']: parsed },
      };
    }

    let result = { handled: false, ctx };

    try {
      if (!moduleCache[domain]) {
        let entry = resolvedOperation
          ? pathResolver.rootResolve(resolvedOperation.modulePath)
          : capabilityEntry(`${domain}-actuator`);
        if (!safeExistsSync(entry)) {
          const directEntry = capabilityEntry(domain);
          if (safeExistsSync(directEntry)) {
            entry = directEntry;
          } else {
            logger.info(`  [SYS_PIPELINE] Debug: domain=${domain}, entry=${entry}`);
          }
        }
        moduleCache[domain] = await import(pathToFileURL(entry).href);
      }
      const mod = moduleCache[domain];

      const actuator =
        mod.actuator && typeof mod.actuator.dispatch === 'function' ? mod.actuator : undefined;
      if (!actuator) throw new Error(`Actuator ${domain} does not expose the SDK ABI`);

      const sdkResult = await actuator.dispatch(op, params, ctx);
      if (!sdkResult.ok) {
        throw new ActuatorStepFailedError(
          sdkResult.error || `Actuator operation failed: ${domain}:${op}`
        );
      }
      const output = sdkResult.output;
      // Semantic kind comes from the op registry when the ADF engine has
      // already collapsed capture/transform → apply.
      const semanticType = resolveSemanticActuatorStepKind(domain, op, type);
      result = {
        handled: true,
        ctx: mapActuatorDispatchOutputToContext(ctx, output, semanticType, params),
      };
    } catch (err) {
      throw err; // Ensure error propagates out of dispatch
    }
    return result;
  };
  return dispatchCache[domain];
}

/** Reasoning leaf ops served directly by the reasoning backend. */
const REASONING_LEAF_OPS = new Set(['analyze', 'transform', 'synthesize']);

export { normalizePipelineOp } from '@agent/core/pipeline/pipeline-op-aliases';

export function validatePipelineOpInput(
  domain: string,
  action: string,
  params: Record<string, unknown>
) {
  if (domain === 'core' || domain === 'reasoning') return;
  const validation = validateOpInput(domain as any, action, params);
  if (!validation.valid) {
    const errors = 'errors' in validation ? validation.errors : ['invalid input'];
    throw new Error(`[INVALID_OP_INPUT] ${domain}:${action}: ${errors.join('; ')}`);
  }
}

export function resolveLogMessage(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): string {
  const template = params.message ?? params.template ?? params.text ?? '';
  return formatLogPayload(resolveVars(template, ctx));
}

/**
 * Render a resolved `system:log` payload for humans and log files.
 *
 * `resolveVars` preserves the type of a whole-value template, so
 * `message: "{{artifact}}"` resolves to the artifact object rather than a
 * string. `String(object)` collapsed that to `[object Object]` and silently
 * dropped the payload, so objects and arrays are serialized as pretty JSON
 * instead. `null`/`undefined` render as the empty string, matching the
 * behaviour of an unresolved template.
 */
function formatLogPayload(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

export function resolveActuatorManifestPath(
  domain: string
): { actuatorId: string; manifestPath: string } | null {
  const candidates = [`${domain}-actuator`, domain];
  for (const actuatorId of candidates) {
    const manifestPath = pathResolver.rootResolve(
      path.join('libs/actuators', actuatorId, 'manifest.json')
    );
    if (safeExistsSync(manifestPath)) return { actuatorId, manifestPath };
  }
  return null;
}

export async function assertPipelineStepCapabilityAvailable(
  domain: string,
  action: string
): Promise<void> {
  const manifest = resolveActuatorManifestPath(domain);
  if (!manifest) return;
  const status = await checkActuatorCapabilities(manifest.actuatorId, manifest.manifestPath);
  const capability = status.capabilities.find((entry) => entry.op === action);
  if (!capability || capability.available) return;
  const prereqText = capability.prerequisites?.length
    ? ` Prerequisites: ${capability.prerequisites.join(' | ')}`
    : '';
  throw new Error(
    `capability ${domain}:${action} unavailable: ${capability.reason || 'runtime prerequisite missing'}.${prereqText}`
  );
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function matchesArtifactPattern(filePath: string, pattern: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const basename = path.posix.basename(normalizedPath);
  const matcher = globToRegExp(pattern.replace(/\\/g, '/'));
  return matcher.test(normalizedPath) || matcher.test(basename);
}

export function resolveFragmentPath(ref: string): string {
  if (path.isAbsolute(ref)) {
    throw new Error(`core:include: absolute paths are not allowed: ${ref}`);
  }
  const normalized = ref.startsWith('./') ? ref.slice(2) : ref;
  const pipelinesDir = path.join(pathResolver.rootDir(), 'pipelines');
  const relativeRef = normalized.startsWith('pipelines/')
    ? normalized.slice('pipelines/'.length)
    : normalized;
  const resolved = path.resolve(pipelinesDir, relativeRef);
  const rel = path.relative(pipelinesDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`core:include: path must be within pipelines/: ${ref}`);
  }
  return resolved;
}

export function shouldUseSubagentForReasoningStep(params: Record<string, unknown>): boolean {
  if (params.use_subagent === true) return true;
  const mode = String(params.execution_mode || params.mode || '');
  return mode === 'subagent' || mode === 'delegate';
}

export function coercePositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? Math.floor(value) : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function runParallelBatches<T>(
  items: T[],
  concurrency: number,
  runner: (item: T, index: number) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, Math.floor(concurrency));
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      await runner(items[current], current);
    }
  });
  await Promise.all(workers);
}

export { formatPipelineFailure } from './pipeline-result-reporting.js';

// ── AR-01 Phase A: leaf inline-op handlers ─────────────────────────────────
// Extracted verbatim from the runSteps dispatch chain (design note in
// AR-01 plan doc). Each takes the step params + context and returns the
// updated context; control-flow ops (if/foreach/include/accumulate) stay
// inline until Phase C delegates the loop to the canonical engine.

export async function runWithPipelineAuthority<T>(
  options: Pick<RunStepsOptions, 'assertExecutionCurrent' | 'executionSignal'>,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  assertPipelineExecutionCurrent(options);
  const signal = options.executionSignal
    ? AbortSignal.any([options.executionSignal, controller.signal])
    : controller.signal;
  const monitor = options.assertExecutionCurrent ? setInterval(() => {
    if (signal.aborted) return;
    try {
      assertPipelineExecutionCurrent(options);
    } catch (error) {
      controller.abort(error);
    }
  }, 1_000) : undefined;
  try {
    const result = await run(signal);
    controller.signal.throwIfAborted();
    assertPipelineExecutionCurrent(options);
    return result;
  } catch (error) {
    if (options.executionSignal?.aborted) assertPipelineExecutionCurrent(options);
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearInterval(monitor);
  }
}

export async function runInlineSystemExec(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  rootDir: string,
  options: Pick<RunStepsOptions, 'assertExecutionCurrent' | 'executionSignal'> = {}
): Promise<Record<string, unknown>> {
  const resolvedParams = resolveParamsRecursive(params, ctx) as Record<string, unknown>;
  const command = String(resolvedParams.command ?? resolvedParams.cmd ?? '');
  if (!command) {
    throw new Error('system:exec requires "command" param');
  }
  const args = Array.isArray(resolvedParams.args)
    ? resolvedParams.args.map((value) => String(value))
    : [];
  const env = Object.fromEntries(
    Object.entries((resolvedParams.env || {}) as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === 'string' ? String(value) : String(value),
    ])
  ) as Record<string, string>;
  const cwdValue =
    typeof resolvedParams.cwd === 'string' && resolvedParams.cwd.trim().length > 0
      ? String(resolvedParams.cwd)
      : rootDir;
  // `timeout_ms: 0` deliberately falls through to secure-io's default deadline
  // rather than being forwarded. secure-io reads 0 as a 0ms deadline (an
  // immediate kill), not as "no timeout", so honouring the falsy value here
  // would turn every such step into an instant failure.
  const timeoutMs =
    typeof resolvedParams.timeout_ms === 'number' ? resolvedParams.timeout_ms : undefined;
  const commandOptions = {
    cwd: nodePath.isAbsolute(cwdValue) ? cwdValue : nodePath.resolve(rootDir, cwdValue),
    env,
    ...(timeoutMs ? { timeoutMs } : {}),
    input:
      typeof resolvedParams.input === 'string'
        ? String(resolveVars(resolvedParams.input, ctx))
        : undefined,
  };
  const execResult = options.assertExecutionCurrent || options.executionSignal
    ? await runWithPipelineAuthority(options, (signal) =>
        safeExecResultAsync(command, args, { ...commandOptions, signal })
      )
    : safeExecResult(command, args, commandOptions);
  const exportValue = {
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    status: execResult.status,
  };
  if (resolvedParams.export_as && typeof resolvedParams.export_as === 'string') {
    ctx = { ...ctx, [resolvedParams.export_as]: exportValue };
  }
  const allowError = resolvedParams.allow_error === true || resolvedParams.allowError === true;
  if (!allowError && execResult.status !== 0) {
    throw new Error(
      execResult.stderr.trim() ||
        execResult.stdout.trim() ||
        `system:exec exited with status ${execResult.status}`
    );
  }
  return ctx;
}

export async function runInlineSystemWriteFile(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  rootDir: string
): Promise<Record<string, unknown>> {
  const enrichedCtx = { ...ctx, $now: nowIso() };
  const resolvedParams = resolveParamsRecursive(params, enrichedCtx);
  const writePath = nodePath.resolve(rootDir, String(resolvedParams.path ?? ''));
  const rawContent = resolvedParams.content;
  const contentStr =
    typeof rawContent === 'string'
      ? rawContent
      : rawContent !== undefined
        ? JSON.stringify(rawContent, null, 2)
        : '';
  const dir = nodePath.dirname(writePath);
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  safeWriteFile(writePath, contentStr);
  if (params.export_as && typeof params.export_as === 'string') {
    ctx = { ...ctx, [params.export_as]: contentStr };
  }
  return ctx;
}

export async function runInlineSystemShell(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  rootDir: string,
  shellBin: SafeShell,
  options: Pick<RunStepsOptions, 'assertExecutionCurrent' | 'executionSignal'> = {}
): Promise<Record<string, unknown>> {
  // Accept "command" as well as "cmd" (system:exec already does this) — 3
  // pipelines authored with "command" silently ran an empty shell command
  // that trivially "succeeded" while doing nothing, because this only ever
  // read "cmd". Fixed in the pipeline JSON too; kept forgiving here so a
  // future author can't fall into the same silent no-op.
  const cmd = String(resolveVars((params.cmd ?? params.command) || '', ctx));
  const env = Object.fromEntries(
    Object.entries((params.env || {}) as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === 'string' ? String(resolveVars(value, ctx)) : String(value),
    ])
  ) as Record<string, string>;
  // As in runInlineSystemExec: a falsy `timeout_ms` is not forwarded, because
  // secure-io treats 0 as an immediate-kill deadline rather than "unlimited".
  const timeoutMs = typeof params.timeout_ms === 'number' ? params.timeout_ms : undefined;
  const commandOptions = {
    cwd: rootDir,
    env,
    ...(timeoutMs ? { timeoutMs } : {}),
  };
  const output = (
    options.assertExecutionCurrent || options.executionSignal
      ? await runWithPipelineAuthority(options, (signal) =>
          safeExecShellScriptAsync(shellBin, cmd, { ...commandOptions, signal })
        )
      : safeExecShellScript(shellBin, cmd, commandOptions)
  ).trim();
  let parsedOutput: unknown = output;
  if (output) {
    try {
      parsedOutput = parseSafeJsonInput(output, 'pipeline shell output');
    } catch {
      parsedOutput = output;
    }
  }
  if (params.export_as && typeof params.export_as === 'string') {
    ctx = { ...ctx, [params.export_as]: parsedOutput };
  }
  // Track BlackHole mic routing state for SIGINT cleanup.
  if (cmd.includes('blackhole_audio_router.py')) {
    const { markRouterActive, markRouterInactive } =
      await import('../lib/blackhole-routing-guard.js');
    if (cmd.includes('setup_routing')) {
      const pythonBin = cmd.split(/\s+/)[0];
      const defaultMicDevice = String(ctx.default_mic_device || 'MacBook Pro Microphone');
      markRouterActive(pythonBin, defaultMicDevice, rootDir);
    } else if (cmd.includes('reset_routing')) {
      markRouterInactive();
    }
  }
  return ctx;
}

/**
 * `system:assert` — fail-fast input/precondition gate for config and operator
 * flows. Conditions use the governed structured-condition contract evaluated
 * by evaluateCondition (the same evaluator `when` edges use): each entry is
 * either a structured condition object ({from, operator, value?}) or a bare
 * context-path string meaning "truthy". String expression syntax ("a != b")
 * is rejected by that evaluator on purpose — conditions must be structured.
 */
export async function runInlineSystemAssert(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return runAssertConditions(params, ctx);
}

export const DEFAULT_CORE_WAIT_MS = 1000;

/**
 * Select a `core:wait` duration that honours an explicitly declared 0.
 *
 * `dispatchLeafOp` template-resolves a step's params before this handler runs,
 * so `duration_ms: "{{backoff_ms}}"` arrives here as a number — including the
 * number 0, which the previous `params.duration_ms || params.ms || 1000`
 * fallback silently replaced with the 1000ms default (the same falsy-fallback
 * class fixed in `runInlineCoreTransform`). A zero-length wait is a legitimate
 * request: it yields to the event loop without stalling the run.
 *
 * Values that are not a finite, non-negative duration are still treated as
 * "not supplied" so the next alias — and finally the default — applies:
 * `''` (what `resolveVars` returns for an unresolved template), `null`,
 * booleans, and non-numeric strings all keep their pre-existing behaviour of
 * falling through rather than degenerating into a 0ms or NaN wait.
 */
export function resolveWaitDurationMs(value: unknown): number | undefined {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

export async function runInlineCoreWait(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  options: Pick<RunStepsOptions, 'assertExecutionCurrent' | 'executionSignal'> = {}
): Promise<Record<string, unknown>> {
  const ms =
    resolveWaitDurationMs(resolveVars(params.duration_ms, ctx)) ??
    resolveWaitDurationMs(resolveVars(params.ms, ctx)) ??
    DEFAULT_CORE_WAIT_MS;
  const wait = async (duration: number) => {
    if (!options.executionSignal) {
      await new Promise((resolve) => setTimeout(resolve, duration));
      return;
    }
    try {
      await delay(duration, undefined, { signal: options.executionSignal });
    } catch (error) {
      assertPipelineExecutionCurrent(options);
      throw error;
    }
  };
  if (!options.assertExecutionCurrent) {
    await wait(ms);
    return ctx;
  }
  const deadline = performance.now() + ms;
  let remaining = ms;
  do {
    await wait(Math.min(remaining, 1_000));
    assertPipelineExecutionCurrent(options);
    remaining = deadline - performance.now();
  } while (remaining > 0);
  return ctx;
}

export async function runInlineCoreJanitor(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const dryRunParam = resolveVars(params.dry_run ?? params.dryRun ?? true, ctx);
  const dryRun = dryRunParam === true || dryRunParam === 'true';
  const { runJanitor } = await import('@agent/core/storage-janitor');
  const report = runJanitor({ dryRun });
  const exportKey = resolveExportKey(step, 'janitor_report');
  ctx = { ...ctx, [exportKey]: report };
  return ctx;
}

export async function runInlineCoreMissionHygiene(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { collectMissionHygieneReport, formatMissionHygieneLine } =
    await import('@agent/core/mission/mission-hygiene');
  const { sweepEmptyMissionDirs } = await import('@agent/core/storage-janitor');
  const { missionSystem } = await import('@agent/core/mission/mission-system');
  const staleDays = Number(resolveVars(params.stale_days ?? '', ctx)) || undefined;
  const abandonedDays = Number(resolveVars(params.abandoned_days ?? '', ctx)) || undefined;
  const report = collectMissionHygieneReport({
    ...(staleDays ? { staleDays } : {}),
    ...(abandonedDays ? { abandonedDays } : {}),
  });
  const emptyDirs = sweepEmptyMissionDirs({ dryRun: true });
  // Purge preview also scans knowledge/personal/missions — a personal-tier
  // read the shared `run_pipeline` role is deliberately denied. Keep the
  // report honest instead of failing the whole weekly audit.
  let purgePreview: unknown = null;
  try {
    purgePreview = await missionSystem.purgeMissions(true);
  } catch (err: unknown) {
    purgePreview = {
      error: err instanceof Error ? err.message : String(err),
      note: 'personal-tier scan is outside run_pipeline authority — run `pnpm mission purge` interactively for the full preview',
    };
  }
  const result = {
    line: formatMissionHygieneLine(report),
    report,
    empty_mission_dirs: emptyDirs.candidates,
    purge_preview: purgePreview,
  };
  const exportKey = resolveExportKey(step, 'mission_hygiene_report');
  ctx = { ...ctx, [exportKey]: result };
  return ctx;
}

export async function runInlineCoreTransform(
  step: PipelineAdfStep,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { Buffer } = await import('node:buffer');
  const vm = await import('node:vm');
  const util = await import('node:util');
  // A declared `input` is honoured even when it resolves to a falsy value.
  // `dispatchLeafOp` template-resolves params before this handler runs, so a
  // `{{loop.count}}` of 0 arrives here as the number 0; a `||` fallback would
  // silently swap that valid input for the whole context object and turn the
  // script's `Number(input)` into NaN. Only an absent input means "whole ctx".
  const input = resolveVars(params.input ?? ctx, ctx);
  const script = String(params.script || 'input');
  // Compile the declared contract body as a function (parameters instead of
  // string interpolation) so pipeline scripts can use `return` naturally.
  const consoleShim = {
    log: (...args: any[]) =>
      logger.info(
        `[TRANSFORM-LOG] ${args.map((a) => (typeof a === 'object' ? util.inspect(a) : a)).join(' ')}`
      ),
  };
  const parsingContext = vm.createContext({});
  // codeql[js/bad-code-sanitization] — the transform op's contract is to run
  // pipeline-authored scripts inside vm.compileFunction with parameters (no
  // string interpolation into generated code) and a sandboxed context.
  const transform = vm.compileFunction(script, ['input', 'ctx', 'Buffer', 'console'], {
    parsingContext,
  });
  const result = await transform(input, { ...ctx }, Buffer, consoleShim);
  const transformKey = resolveExportKey(step, 'last_transform');
  ctx = { ...ctx, [transformKey]: result };
  return ctx;
}

// ── AR-01 Phase C: delegate the control loop to the canonical engine ──────
// Everything below replaces the private `runSteps` loop with a set of
// engine handlers/hooks passed to `executeAdfSteps`. Design memo in the
// AR-01 plan doc. Three load-bearing decisions:
//
// 1. Routing is NOT based on step.type/role (resolveStepType almost never
//    returns 'control' — it's an actuator-dispatch hint, not a control-flow
//    classifier). Routing to the engine's control handler is based purely on
//    the normalized op matching one of the 6 known control actions.
// 2. on_error is handled natively by the engine (same handleStepError it
//    always used) instead of a duplicate implementation here — a step with
//    on_error skips autonomous-repair entirely and goes straight to the
//    engine's recovery path, so repair can never re-run a fallback that
//    on_error already attempted. Steps without on_error still get
//    repair+retry via runWithRepair, handler-internal (invisible to the
//    engine), matching Phase B's design.
// 3. Nested control-op bodies use the engine's own `runNestedSteps` (shared
//    hooks + shared step budget), so beforeStep/afterStep fire for nested
//    steps automatically — the final `results` array is built entirely from
//    those hook firings, which is what gives flattening (nested entries,
//    then the parent's own entry) for free with no manual result-splicing.
//
// Intentional semantic changes vs. the pre-Phase-C loop (documented, not
// covered by an existing test):
//  - All 6 control ops now propagate a failed nested/item run by throwing,
//    so the control step's own entry accurately reports 'failed' instead of
//    silently showing 'success' while a failed entry sits buried inside the
//    flattened results (this was already the actual behavior for
//    accumulate/parallel_foreach; foreach/if/while are now consistent).
//  - core:include no longer bypasses on_error/repair via a special
//    early-return; a fragment failure is a normal thrown error like any
//    other control op.

export const CONTROL_ACTIONS = new Set([
  'if',
  'switch',
  'while',
  'loop_until',
  'retry_until_quality',
  'foreach',
  'parallel_foreach',
  'team_lead',
  'parallel_calls',
  'accumulate',
  'judge_route',
  'await_decision',
  'await_state',
  'include',
]);

/** Engine routing only: does NOT replace resolveStepType's actuator-dispatch hint. */
