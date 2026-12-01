import * as nodePath from 'node:path';
import { redactSensitiveValue } from '@agent/core/network';
import { redactActiveSecretsForHostLog } from '@agent/core/secret/secret-guard';
import {
  assertHumanExecutionNotPreviouslyClaimed,
  claimHumanExecutionAuthorization,
  runHumanExecutionAuthorization,
} from '@agent/core/governance/human-execution';
import {
  authorizeDelegatedExecution,
  delegatedExecutionBindingHash,
  hasDelegatedOperationMapping,
  runDelegatedExecution,
  runtimeDelegatedTarget,
  type DelegatedExecutionTarget,
} from '@agent/core/governance/delegated-execution';
import {
  lookupOpCapability,
  resolveCapabilityEffect,
} from '@agent/core/actuator/actuator-manifest-index';
import { logger } from '@agent/core/core';
import {
  withRuntimeExternalOperationAuthority,
  withResolvedOperationInterface,
} from '@agent/core/governance/external-operation-runtime';
import {
  currentRunManifestBinding,
  withoutRunManifestStep,
  withRunManifestStep,
} from '@agent/core/governance/external-operation-runtime';
import { runtimeShapedAuthoredParams } from '@agent/core/pipeline/run-manifest';
import { canonicalActuatorAction } from '@agent/core/pipeline/pipeline-op-aliases';
import { withRunnerResolvedParams } from '@agent/core/actuator/actuator-sdk';
import {
  withExternalOperationApprovalObserver,
  type ExternalOperationApprovalBlock,
} from '@agent/core/governance/external-operation';
import { safeExistsSync, type SafeShell } from '@agent/core/secure-io';
import { retry } from '@agent/core/async-utils';
import { resolveVars } from '@agent/core/pipeline/logic-utils';
import { capabilityEntry } from '@agent/core/path-resolver';
import { buildWorkingPrinciplesLines } from '@agent/core/working-principles';
import {
  isScenarioApprovalGranted,
  resolveActuatorOperation,
  resolveActuatorOperationTimeout,
  resolveScenarioOpOverride,
  type ResolvedActuatorOperation,
} from '@agent/core/actuator/actuator-op-registry';
import type { AdfStep, AdfSkippedStep } from '@agent/core/pipeline/adf-engine';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import { stripGovernanceInputStamps } from '@agent/core/pipeline/op-preflight-stages';
import {
  assertBuiltinOnlyOpPreflight,
  ensureDefaultOpPreflight,
} from '@agent/core/pipeline/op-preflight-defaults';
import { assertDiagnosticHooksAbsent } from './pipeline-diagnostic-profile.js';
import { tryRepairJson } from '@agent/core/json-repair';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import { nowIso } from '@agent/core/foundation/time';
import { type PipelineAdfStep } from '@agent/core/pipeline/pipeline-contract';
import { buildPipelinePromptVisibilityContext } from './pipeline-reasoning-visibility.js';
import {
  assertPipelineExecutionCurrent,
  runWithPipelineAuthority,
  PipelineSuspendedError,
  resolveStepType,
  resolveSemanticActuatorStepKind,
  resolveExportKey,
  buildReasoningPolicyNote,
  resolvePipelineReasoningOptions,
  resolvePipelineFacetNote,
  isReasoningBudgetExceeded,
  resolveParamsRecursive,
  loadActuatorDispatch,
  normalizePipelineOp,
  validatePipelineOpInput,
  resolveLogMessage,
  assertPipelineStepCapabilityAvailable,
  shouldUseSubagentForReasoningStep,
  runInlineSystemAssert,
  runInlineSystemExec,
  runInlineSystemWriteFile,
  runInlineSystemShell,
  runInlineCoreWait,
  runInlineCoreJanitor,
  runInlineCoreMissionHygiene,
  runInlineCoreTransform,
  CONTROL_ACTIONS,
} from './pipeline-execution-part-bootstrap.js';
import type { ReasoningStepPolicy, RunStepsOptions } from './pipeline-execution-part-bootstrap.js';

/**
 * Private context key carrying the ancestry of resolved absolute pipeline
 * paths currently on the `core:run_pipeline` stack.
 *
 * A nested pipeline runs in-process through the injected library runner, so
 * without an ancestry a self-including pipeline (A -> A) or a cycle
 * (A -> B -> A) would recurse until the JS stack is exhausted.  The key is
 * engine-internal: it is stripped from the user-level child context and then
 * re-attached explicitly by `buildNestedPipelineContext`.
 */
export const PIPELINE_ANCESTRY_CONTEXT_KEY = '__pipeline_ancestry';

/**
 * Maximum number of pipelines allowed on the nesting stack, the outermost
 * pipeline included.  A constant rather than an environment knob: no
 * registered env var governs pipeline nesting, and adding one would widen the
 * env registry surface for a guardrail that should not be relaxed per run.
 */
export const MAX_PIPELINE_NESTING_DEPTH = 8;

/**
 * Context keys the engine derives for the pipeline it is currently running.
 *
 * These are produced by `executePipelineFile` / `main` in
 * `pipeline-execution-part-results.ts` (their `autoContext` blocks) plus the
 * trace keys written onto the finished result context.  A nested pipeline must
 * derive its own values — inheriting the parent's would, for example, hand the
 * child the parent's `__pipeline_options` and start timestamp — so they are
 * removed from the context handed down.  `mission_id` is deliberately absent:
 * it is user-level identity, and the child re-derives `mission_dir` /
 * `mission_tier` / `mission_evidence_dir` from it.
 */
export const ENGINE_INTERNAL_CONTEXT_KEYS: ReadonlySet<string> = new Set([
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
]);

function readPipelineAncestry(ctx: Record<string, unknown>): string[] {
  const raw = ctx[PIPELINE_ANCESTRY_CONTEXT_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Strip engine-derived context from the data handed to a nested pipeline so
 * the child computes its own engine context instead of inheriting the
 * parent's.  Everything else — the user-level channels the parent produced —
 * is forwarded unchanged.
 *
 * The engine-internal set is enumerable, so it is listed explicitly above; the
 * `__` prefix is additionally treated as the engine's private namespace so a
 * future internal key cannot silently start leaking into children.
 */
export function sanitizeNestedPipelineContext(
  ctx: Record<string, unknown>
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (ENGINE_INTERNAL_CONTEXT_KEYS.has(key)) continue;
    if (key.startsWith('__')) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

/**
 * Extend the nesting ancestry with the child pipeline about to be executed,
 * rejecting cycles and runaway depth before the child is dispatched.
 *
 * Throws a `[PIPELINE_NESTING_CYCLE]` / `[PIPELINE_NESTING_DEPTH]` error whose
 * message spells out the offending chain.
 */
export function resolveNestedPipelineAncestry(
  ctx: Record<string, unknown>,
  rootDir: string,
  parentPath: string | undefined,
  childPath: string
): string[] {
  const ancestry = readPipelineAncestry(ctx);
  if (ancestry.length === 0 && parentPath) {
    ancestry.push(nodePath.resolve(rootDir, parentPath));
  }
  const resolvedChild = nodePath.resolve(rootDir, childPath);
  const display = (absolute: string) => nodePath.relative(rootDir, absolute) || absolute;
  if (ancestry.includes(resolvedChild)) {
    throw new Error(
      `[PIPELINE_NESTING_CYCLE] core:run_pipeline would re-enter a pipeline already running: ` +
        `${[...ancestry, resolvedChild].map(display).join(' -> ')}`
    );
  }
  const nextAncestry = [...ancestry, resolvedChild];
  if (nextAncestry.length > MAX_PIPELINE_NESTING_DEPTH) {
    throw new Error(
      `[PIPELINE_NESTING_DEPTH] core:run_pipeline exceeded the maximum nesting depth of ` +
        `${MAX_PIPELINE_NESTING_DEPTH}: ${nextAncestry.map(display).join(' -> ')}`
    );
  }
  return nextAncestry;
}

/**
 * Build the context for a nested pipeline: user-level parent data, explicit
 * `params.context` overrides, and the nesting ancestry.
 */
export function buildNestedPipelineContext(
  ctx: Record<string, unknown>,
  overrides: Record<string, unknown> | undefined,
  ancestry: readonly string[]
): Record<string, unknown> {
  return {
    ...sanitizeNestedPipelineContext(ctx),
    ...(overrides || {}),
    [PIPELINE_ANCESTRY_CONTEXT_KEY]: [...ancestry],
  };
}

export function resolveEngineStepType(step: PipelineAdfStep): 'apply' | 'control' {
  const normalizedOp = normalizePipelineOp(step.op);
  const [domain, action] = normalizedOp.split(':');
  return domain === 'core' && CONTROL_ACTIONS.has(action) ? 'control' : 'apply';
}

/**
 * Authored position of a prepared step in the Run Manifest step-path scheme
 * ("3", "2.pipeline.0", "1.on_error.fallback.0") plus its authored —
 * unresolved, pre-preparation — params (pipeline-run-manifest-model §3.3).
 * Symbol-keyed so object spread carries it while JSON (journals, action
 * input, repair payloads) can never carry or forge it.
 */
const MANIFEST_STEP = Symbol('kyberion.pipeline.manifest-step');

export interface ManifestStepTag {
  entryId: string;
  authored: { params?: Record<string, unknown>; produces?: unknown };
}

export function manifestStepTag(step: unknown): ManifestStepTag | undefined {
  return step && typeof step === 'object'
    ? ((step as Record<symbol, unknown>)[MANIFEST_STEP] as ManifestStepTag | undefined)
    : undefined;
}

/**
 * Entry prefix of a nested body of `parent` (`<parent entry>.<bodyKey>`), or
 * undefined when the parent has no authored position or the body is not part
 * of the authored file (an include fragment).
 */
export function nestedManifestPrefix(
  parent: unknown,
  bodyKey: string | undefined
): string | undefined {
  const tag = manifestStepTag(parent);
  return tag && bodyKey ? `${tag.entryId}.${bodyKey}` : undefined;
}

/**
 * Engine-ready steps. `entryPrefix` ('' for the authored top level) tags each
 * step with its manifest entry id; undefined leaves steps untagged (bodies the
 * manifest does not cover keep per-step approval).
 */
export function prepareEngineSteps(steps: PipelineAdfStep[], entryPrefix?: string): AdfStep[] {
  return steps.map((step, stepIndex) => {
    const normalizedOp = normalizePipelineOp(step.op);
    const [domain, action] = normalizedOp.split(':');
    const declaredTimeoutMs =
      domain && action ? resolveActuatorOperationTimeout(domain, action) : undefined;
    const params = { ...(step.params || {}) };
    // A caller-supplied budget remains authoritative.  The governed op
    // declaration supplies a safe default so actuator-owned runners and
    // system commands do not silently run without a budget.
    if (declaredTimeoutMs !== undefined && params.timeout_ms === undefined) {
      params.timeout_ms = declaredTimeoutMs;
    }
    const entryId =
      entryPrefix === undefined
        ? undefined
        : entryPrefix
          ? `${entryPrefix}.${stepIndex}`
          : String(stepIndex);
    const prepared = {
      ...step,
      id: step.id || `generated-step-${stepIndex + 1}`,
      params,
      ...(declaredTimeoutMs !== undefined && step.timeout_ms === undefined
        ? { timeout_ms: declaredTimeoutMs }
        : {}),
      type: resolveEngineStepType(step),
      // The engine's native on_error handling reads step.on_error.fallback
      // directly (bypassing this function), so fallback steps need their
      // type resolved here too, or they hit the engine as untyped steps.
      ...(step.on_error?.fallback
        ? {
            on_error: {
              ...step.on_error,
              fallback: prepareEngineSteps(
                step.on_error.fallback,
                entryId === undefined ? undefined : `${entryId}.on_error.fallback`
              ) as unknown as PipelineAdfStep[],
            },
          }
        : {}),
    };
    // The authored params are the step's own, before the timeout default and
    // before any template resolution.
    if (entryId !== undefined) {
      const tag: ManifestStepTag = {
        entryId,
        authored: { params: step.params, produces: step.produces },
      };
      (prepared as Record<symbol, unknown>)[MANIFEST_STEP] = tag;
    } else if (manifestStepTag(prepared)) {
      // A re-prepared step outside an authored body never keeps a position.
      delete (prepared as Record<symbol, unknown>)[MANIFEST_STEP];
    }
    return prepared;
  }) as unknown as AdfStep[];
}

export function parseFragmentJson(fragmentRaw: string, fragmentRef: string): any {
  try {
    return parseSafeJsonInput(fragmentRaw, `pipeline fragment ${fragmentRef}`);
  } catch {
    /* fall through */
  }
  const repaired = tryRepairJson(fragmentRaw);
  if (repaired !== null) {
    logger.warn(`[pipeline] Auto-repaired malformed JSON in fragment: ${fragmentRef}`);
    return repaired;
  }
  throw new Error(
    `core:include: fragment at ${fragmentRef} contains invalid JSON that could not be repaired`
  );
}

async function domainOps() {
  return import('./pipeline-domain-ops.js');
}

export function isSkip(value: unknown): value is AdfSkippedStep {
  return Boolean(value) && typeof value === 'object' && (value as any).skipped === true;
}

export async function dispatchReasoningLeaf(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  stepPolicy: ReasoningStepPolicy,
  opts: RunStepsOptions
): Promise<Record<string, unknown>> {
  const { getReasoningBackend } = await import('@agent/core/reasoning/reasoning-backend');
  const { installReasoningBackends } = await import('@agent/core/reasoning/reasoning-bootstrap');
  const { getReasoningRuntimeInstructions, renderRuntimeInstructions } =
    await import('@agent/core/reasoning/reasoning-runtime-instructions');
  installReasoningBackends();
  const backend = getReasoningBackend();
  const resolvedInstruction =
    typeof params.instruction === 'string'
      ? resolveVars(params.instruction, ctx)
      : params.instruction;
  const resolvedContext = Array.isArray(params.context)
    ? params.context.map((item) => (typeof item === 'string' ? resolveVars(item, ctx) : item))
    : typeof params.context === 'string'
      ? resolveVars(params.context, ctx)
      : params.context || ctx;
  const routeOptions = await resolvePipelineReasoningOptions(
    stepPolicy,
    ctx,
    String(params._step_id || params.step_id || 'reasoning'),
    undefined
  );
  const facetNote = await resolvePipelineFacetNote(params, ctx);
  const promptVisibility = buildPipelinePromptVisibilityContext(ctx);
  const reasoningCallOptions = {
    effort: stepPolicy.effort,
    budget: stepPolicy.budget,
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
  const prompt = `Instruction: ${resolvedInstruction || 'Analyze the context.'}\nContext: ${JSON.stringify(resolvedContext)}${facetNote ? `\n\n${facetNote}` : ''}\n\n${workingPrinciples}${runtimeNote ? `\n\n${runtimeNote}` : ''}${buildReasoningPolicyNote(stepPolicy)}`;
  const preCallBudgetError = isReasoningBudgetExceeded(stepPolicy, prompt, '');
  if (preCallBudgetError) {
    throw new Error(
      `Reasoning budget exceeded${stepPolicy.budget?.approval_required ? '; approval required' : ''}: ${preCallBudgetError}`
    );
  }
  const runReasoning = (signal?: AbortSignal) => {
    const callOptions = { ...reasoningCallOptions, ...(signal ? { signal } : {}) };
    if (shouldUseSubagentForReasoningStep(params))
      return backend.delegateTask(
        [String(resolvedInstruction || 'Analyze the context.'), workingPrinciples, runtimeNote]
          .filter(Boolean)
          .join('\n\n'),
        JSON.stringify(resolvedContext),
        callOptions as any
      );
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
  const rawResponse =
    opts.assertExecutionCurrent || opts.executionSignal
      ? await runWithPipelineAuthority(opts, runReasoning)
      : await runReasoning();
  const postCallBudgetError = isReasoningBudgetExceeded(
    stepPolicy,
    prompt,
    String(rawResponse || '')
  );
  if (postCallBudgetError) {
    throw new Error(
      `Reasoning budget exceeded${stepPolicy.budget?.approval_required ? '; approval required' : ''}: ${postCallBudgetError}`
    );
  }
  const reasoningExportKey =
    typeof params.export_as === 'string' && params.export_as ? params.export_as : 'last_reasoning';
  return { ...ctx, [reasoningExportKey]: rawResponse };
}

/**
 * HA-04: route each child-script tool call back through the normal typed-op
 * dispatch. The child receives only the returned value; its intermediate
 * context never becomes the parent pipeline context.
 */
export async function dispatchProgrammaticToolCall(
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  rootDir: string,
  shellBin: SafeShell,
  opts: RunStepsOptions,
  stepPolicy: ReasoningStepPolicy
): Promise<Record<string, unknown>> {
  const resolveList = (value: unknown): unknown[] =>
    Array.isArray(value)
      ? value.map((item) => (typeof item === 'string' ? resolveVars(item, ctx) : item))
      : [];
  const allowedOps = resolveList(params.allowed_ops ?? params.allowedOps);
  const grantedOps = resolveList(params.granted_ops ?? params.grantedOps ?? ctx.__ptc_granted_ops);
  const { executeProgrammaticToolCall } = await import('@agent/core/programmatic-tool-calling');
  const execute = (signal?: AbortSignal) =>
    executeProgrammaticToolCall({
      signal,
      request: {
        code: String(params.code || ''),
        allowed_ops: allowedOps.map(String),
        granted_ops: grantedOps.map(String),
        ...(params.max_calls === undefined ? {} : { max_calls: Number(params.max_calls) }),
        ...(params.timeout_ms === undefined ? {} : { timeout_ms: Number(params.timeout_ms) }),
        ...(params.max_stdout_chars === undefined
          ? {}
          : { max_stdout_chars: Number(params.max_stdout_chars) }),
      },
      invoke: async ({ op, params: callParams, call_index }) => {
        const normalizedOp = normalizePipelineOp(op);
        if (normalizedOp === 'core:ptc' || normalizedOp === 'core:programmatic_tool_call') {
          throw new Error('[PTC_POLICY] Nested PTC calls are not allowed.');
        }
        const exportKey = `__ptc_result_${call_index}`;
        const callStep = {
          id: `ptc-call-${call_index}`,
          op: normalizedOp,
          type: resolveStepType({ op: normalizedOp, params: callParams }),
          params: { ...callParams, export_as: exportKey },
        } as PipelineAdfStep;
        const nextContext = await dispatchLeafOp(
          callStep,
          ctx,
          rootDir,
          shellBin,
          { ...opts, executionSignal: signal },
          stepPolicy
        );
        return Object.hasOwn(nextContext, exportKey) ? nextContext[exportKey] : null;
      },
      on_call: (event) => {
        opts.trace?.addEvent('ptc.op_call', {
          op: event.op,
          call_index: event.call_index,
          status: event.status,
          ...(event.error ? { error: event.error.slice(0, 500) } : {}),
        });
      },
    });
  const result =
    opts.assertExecutionCurrent || opts.executionSignal
      ? await runWithPipelineAuthority(opts, execute)
      : await execute();
  const exportKey = String(params.export_as || 'ptc_stdout');
  return { ...ctx, [exportKey]: result.stdout };
}

/**
 * Approval grants are durable capabilities, not context-shaped hints. A leaf
 * step may proceed only when its declared approval_ref points at a decision
 * emitted by this pipeline and the persisted request binds that decision to
 * the exact effect step.
 */
export async function hasBoundApproval(
  step: PipelineAdfStep,
  ctx: Record<string, unknown>,
  exact?: { target: DelegatedExecutionTarget; runId: string }
): Promise<boolean> {
  // ES-02: a scenario run may approve an op only when a fixture serves it,
  // so this never admits a real side effect. Unregistered -> false.
  if (typeof step.op === 'string' && step.op.includes(':')) {
    const [scenarioDomain, scenarioAction] = normalizePipelineOp(step.op).split(':');
    if (isScenarioApprovalGranted(scenarioDomain, scenarioAction)) return true;
  }
  const approvalRef =
    typeof step.budget?.approval_ref === 'string' ? step.budget.approval_ref.trim() : '';
  if (!approvalRef || !step.id) return false;
  const candidate = ctx[approvalRef];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const decision = candidate as Record<string, unknown>;
  if (
    decision.status !== 'approved' ||
    typeof decision.approval_request_id !== 'string' ||
    typeof decision.storage_channel !== 'string' ||
    typeof decision.step_id !== 'string' ||
    decision.target_step_id !== step.id
  ) {
    return false;
  }
  try {
    const { assertApprovalUsable, loadApprovalRequest } =
      await import('@agent/core/governance/approval-store');
    const request = loadApprovalRequest(decision.storage_channel, decision.approval_request_id);
    if (!(
      (request?.status === 'approved' || request?.status === 'applied') &&
      request.requestedByContext?.stepId === decision.step_id &&
      request.requestedByContext?.targetStepId === step.id
    )) {
      return false;
    }
    // Separation of duties: an unusable approval binds nothing (refusal audited).
    assertApprovalUsable(request, { consumer: 'pipeline_bound_approval' });
    if (
      exact &&
      (request.requestedByContext?.pipelineRunId !== exact.runId ||
        request.requestedByContext?.executionBindingHash !==
          delegatedExecutionBindingHash(exact.target))
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

/** Human approvals and charter delegations retain distinct provenance. */
export async function hasBoundExecutionAuthorization(
  step: PipelineAdfStep,
  ctx: Record<string, unknown>,
  opts?: RunStepsOptions
): Promise<boolean> {
  const params = resolveParamsRecursive(
    (step.params || {}) as Record<string, unknown>,
    ctx
  ) as Record<string, unknown>;
  const target = runtimeDelegatedTarget(normalizePipelineOp(step.op), params, step.id || step.op);
  const strict =
    opts?.delegatedExecution === 'require' ||
    Boolean(target && hasDelegatedOperationMapping(target.operationId));
  if (
    (!strict || (target && opts?.runId)) &&
    (await hasBoundApproval(
      step,
      ctx,
      strict ? { target: target!, runId: opts!.runId! } : undefined
    ))
  )
    return true;
  if (strict && target && opts?.runId && opts.resumeState?.suspended?.step_id === step.id) {
    // An external-operation suspension is held by its own governed request —
    // the human-execution contract (execution_binding_hash, human_only
    // accountability) cannot evaluate it. Re-dispatch and let the external
    // gate admit the settled or veto-elapsed record, or re-suspend.
    if (!opts.resumeState.suspended.approval_correlation_id)
      await awaitHumanExecutionAuthorization(step, target, opts);
    else
      opts.trace?.addEvent('delegated_execution.authorization', {
        step_id: step.id,
        mode: 'external_operation_redispatch',
        approval_request_id: opts.resumeState.suspended.approval_request_id,
        approval_correlation_id: opts.resumeState.suspended.approval_correlation_id,
        allowed: true,
      });
    return true;
  }
  if (target && authorizeDelegatedExecution(target).allowed) return true;
  if (strict && target && opts?.runId && step.budget?.approval_required) {
    await awaitHumanExecutionAuthorization(step, target, opts);
    return true;
  }
  return false;
}

function effectNeedsAuthorization(op: string, params: Record<string, unknown>): boolean {
  if (['core:transform', 'core:ptc', 'system:exec', 'system:shell'].includes(op)) return true;
  // These engine-owned operations compose work or wait; every nested effect
  // is checked again with the restrictive execution option inherited.
  if (['core:run_pipeline', 'core:wait', 'system:log'].includes(op)) return false;
  // A generic service capture can invoke a POST preset.
  if (op.startsWith('service:')) return true;
  const capability = lookupOpCapability(op);
  return !capability || resolveCapabilityEffect(capability, params) !== 'read';
}

async function runLeafEffect<T>(
  step: PipelineAdfStep,
  ctx: Record<string, unknown>,
  opts: RunStepsOptions,
  actualParams: Record<string, unknown>,
  effect: () => Promise<T>
): Promise<T> {
  // The existing receipt-only diagnostic has its own exact human-approved
  // pipeline/input proof; revalidate that proof rather than minting a second grant.
  if (opts.executionMode === 'front_desk_diagnostic') {
    if (!opts.validateDiagnosticEffect) throw new Error('Diagnostic effect validator required');
    opts.validateDiagnosticEffect();
    return effect();
  }
  const executeCurrentEffect = () => {
    assertPipelineExecutionCurrent(opts);
    return effect();
  };
  const params = resolveParamsRecursive(actualParams, ctx) as Record<string, unknown>;
  const target = runtimeDelegatedTarget(normalizePipelineOp(step.op), params, step.id || step.op);
  const strict =
    opts.delegatedExecution === 'require' ||
    Boolean(target && hasDelegatedOperationMapping(target.operationId));
  if (
    (!strict || (target && opts.runId)) &&
    (await hasBoundApproval(
      step,
      ctx,
      strict ? { target: target!, runId: opts.runId! } : undefined
    ))
  ) {
    if (!strict) return executeCurrentEffect();
    const ref = step.budget?.approval_ref;
    const decision =
      typeof ref === 'string' ? (ctx[ref] as Record<string, unknown> | undefined) : undefined;
    // Scenario approvals are admitted only when a fixture intercepts the op.
    if (!decision) return executeCurrentEffect();
    return requestHumanExecutionAuthorization(step, target!, opts, executeCurrentEffect, {
      channel: String(decision.storage_channel),
      requestId: String(decision.approval_request_id),
    });
  }
  if (target && hasDelegatedOperationMapping(target.operationId)) {
    const authorization = authorizeDelegatedExecution(target);
    opts.trace?.addEvent('delegated_execution.authorization', {
      operation_id: target.operationId,
      permit_id: authorization.permitId,
      allowed: authorization.allowed,
      reason: authorization.reason,
    });
    if (authorization.allowed) return runDelegatedExecution(target, executeCurrentEffect);
    return requestHumanExecutionAuthorization(step, target, opts, executeCurrentEffect);
  }
  if (
    opts.delegatedExecution === 'require' &&
    effectNeedsAuthorization(normalizePipelineOp(step.op), params)
  ) {
    if (!target)
      throw new Error(
        `[DELEGATED_EXECUTION_REQUIRED] ${step.op} needs a trusted task or mission identity`
      );
    return requestHumanExecutionAuthorization(step, target, opts, executeCurrentEffect);
  }
  return executeCurrentEffect();
}

/** Suspend the original run before effects; human approval is a separate one-shot capability. */
export async function requestHumanExecutionAuthorization<T>(
  step: PipelineAdfStep,
  target: DelegatedExecutionTarget,
  opts: RunStepsOptions,
  effect: () => Promise<T>,
  explicit?: { channel: string; requestId: string }
): Promise<T> {
  const suspended = opts.resumeState?.suspended;
  if (!explicit && suspended?.step_id === step.id && suspended.approval_correlation_id) {
    // This step is held by an external-operation request, not a human-execution
    // one — re-dispatch so the external gate evaluates the settled record.
    opts.trace?.addEvent('delegated_execution.authorization', {
      step_id: step.id,
      mode: 'external_operation_redispatch',
      approval_request_id: suspended.approval_request_id,
      approval_correlation_id: suspended.approval_correlation_id,
      allowed: true,
    });
    return effect();
  }
  const { record, channel } = await awaitHumanExecutionAuthorization(step, target, opts, explicit);
  const { recordApprovalApplyResult } = await import('@agent/core/governance/approval-store');
  assertPipelineExecutionCurrent(opts);
  const claimed = claimHumanExecutionAuthorization(target, { channel, requestId: record.id });
  // An exception leaves the durable claim intact, requiring reconciliation.
  const result = await runHumanExecutionAuthorization(
    target,
    { channel, requestId: record.id, claimId: claimed.applyClaim.claimId },
    effect
  );
  recordApprovalApplyResult('mission_controller', {
    channel,
    requestId: record.id,
    claimId: claimed.applyClaim.claimId,
    applyResult: {
      result: 'success',
      appliedBy: target.agentId,
      appliedAt: nowIso(),
    },
  });
  return result;
}

async function awaitHumanExecutionAuthorization(
  step: PipelineAdfStep,
  target: DelegatedExecutionTarget,
  opts: RunStepsOptions,
  explicit?: { channel: string; requestId: string }
): Promise<{
  record: import('@agent/core/governance/approval-store').ApprovalRequestRecord;
  channel: string;
}> {
  const { isDelegatedExecutionReplayBlocked, delegatedExecutionIdentity } =
    await import('@agent/core/governance/delegated-execution');
  if (isDelegatedExecutionReplayBlocked(target))
    throw new Error(
      '[EXECUTION_RECONCILIATION_REQUIRED] Original effect was claimed; human approval cannot authorize replay'
    );
  if (!opts.runId || !step.id)
    throw new Error(
      '[EXECUTION_IDENTITY_REQUIRED] Durable run and step identity required for approval'
    );
  const {
    assertApprovalUsable,
    createApprovalRequest,
    isApprovalRequestExpired,
    loadApprovalRequest,
    validateHumanFinalDecision,
  } = await import('@agent/core/governance/approval-store');
  const binding = delegatedExecutionBindingHash(target);
  const suspended = opts.resumeState?.suspended;
  // An external-operation suspension (approval_correlation_id set) is not a
  // human-execution request — never select it as the resume target; a caller
  // that genuinely needs human execution opens its own request.
  const selected =
    explicit ??
    (suspended?.step_id === step.id && !suspended.approval_correlation_id
      ? { channel: suspended.storage_channel, requestId: suspended.approval_request_id }
      : undefined);
  assertHumanExecutionNotPreviouslyClaimed(target);
  const existing = selected ? loadApprovalRequest(selected.channel, selected.requestId) : undefined;
  if (selected) {
    if (
      !existing ||
      existing.requestedByContext?.pipelineRunId !== opts.runId ||
      existing.requestedByContext?.targetStepId !== step.id ||
      existing.requestedByContext?.executionBindingHash !== binding ||
      existing.scope?.tenant_slug !== target.tenantSlug ||
      existing.accountability?.finalDecision !== 'human_only' ||
      existing.accountability.payloadHash !== binding
    )
      throw new Error('[EXECUTION_APPROVAL_CHANGED] Resume target differs from original approval');
    if (isApprovalRequestExpired(existing))
      throw new Error(
        '[EXECUTION_APPROVAL_EXPIRED] Original request expired; reconcile before requesting a new operation'
      );
    if (existing.status === 'approved') {
      if (existing.decidedByType !== 'human')
        throw new Error('[EXECUTION_HUMAN_REQUIRED] A human must decide this request');
      assertApprovalUsable(existing, { consumer: 'pipeline_effect' });
      validateHumanFinalDecision({
        accountability: existing.accountability,
        decidedByType: existing.decidedByType,
        authenticated: existing.authenticated,
        authMethod: existing.decidedAuthMethod,
        payloadHash: binding,
        effectBinding: existing.accountability?.effectBinding,
        mode: 'enforce',
        channel: existing.channel,
      });
      return { record: existing, channel: selected.channel };
    }
    if (existing.status !== 'pending')
      throw new Error(
        `[EXECUTION_APPROVAL_UNUSABLE] Original request is ${existing.status}; reconcile without replay`
      );
    throw new PipelineSuspendedError({
      ...suspended,
      step_id: step.id,
      approval_request_id: existing.id,
      storage_channel: selected.channel,
      on_timeout: 'abort',
      execution_binding_hash: binding,
    });
  }
  const channel = `pipeline-execution-${target.tenantSlug}`;
  const timeoutAt = new Date(Date.now() + 86_400_000).toISOString();
  const record = createApprovalRequest('mission_controller', {
    channel,
    threadTs: `${opts.runId}:${step.id}`,
    correlationId: `pipeline:${opts.runId}:${step.id}`,
    requestedBy: `pipeline:${opts.runId}`,
    kind: 'mission_gate',
    expiresAt: timeoutAt,
    scope: {
      tier:
        opts.runJournal?.state().started?.library_execution?.payload_scope.tier ?? 'confidential',
      tenant_slug: target.tenantSlug,
      organization_id: target.source.organizationId,
      project_id: target.source.projectId,
      mission_id: target.source.missionId,
      task_id: target.source.taskId,
    },
    requestedByContext: {
      surface: 'system',
      actorId: `pipeline:${opts.runId}`,
      actorRole: target.callerRole ?? 'pipeline',
      missionId: target.source.missionId,
      stepId: step.id,
      targetStepId: step.id,
      pipelineRunId: opts.runId,
      executionBindingHash: binding,
      executionIdentity: delegatedExecutionIdentity(target),
    },
    source: { agentId: target.agentId, missionId: target.source.missionId },
    accountability: {
      finalDecision: 'human_only',
      payloadHash: binding,
      effectBinding: `pipeline:${opts.runId}:${step.id}:${binding}`,
    },
    draft: {
      title: `Approve operation: ${target.operationId}`,
      severity: 'high',
      summary: `Tenant ${target.tenantSlug}; resume original run ${opts.runId}, step ${step.id}.`,
      // Approval presentation is host-side redaction, not a tenant credential
      // lookup. An unbound tenant must still be able to request authorization.
      details: redactActiveSecretsForHostLog(
        JSON.stringify(redactSensitiveValue(target.params), null, 2)
      ),
    },
    justification: {
      reason: 'Operation exceeds verified delegated authority',
      requestedEffects: [target.operationId],
      evidence: [`execution-binding:${binding}`],
    },
  });
  throw new PipelineSuspendedError({
    step_id: step.id,
    approval_request_id: record.id,
    storage_channel: channel,
    on_timeout: 'abort',
    timeout_at: timeoutAt,
    execution_binding_hash: binding,
    reason: 'Human authorization required for this exact operation; resume the original run',
  });
}

/** All non-control ops (system:*, core:wait/run_janitor/transform/ptc, reasoning:*, actuator dispatch). */
type InlineOpDispatchContext = {
  step: PipelineAdfStep;
  domain: string;
  action: string;
  params: Record<string, unknown>;
  ctx: Record<string, unknown>;
  rootDir: string;
  shellBin: SafeShell;
  opts: RunStepsOptions;
  stepPolicy: ReasoningStepPolicy;
};

type InlineOpHandler = (dctx: InlineOpDispatchContext) => unknown;

const INLINE_OP_HANDLERS: Record<string, InlineOpHandler> = {
  'core:ptc': async (dctx) => {
    const { params, ctx, opts, rootDir, shellBin, stepPolicy } = dctx;

    return dispatchProgrammaticToolCall(params, ctx, rootDir, shellBin, opts, stepPolicy);
  },
  'core:programmatic_tool_call': async (dctx) => {
    const { params, ctx, opts, rootDir, shellBin, stepPolicy } = dctx;

    return dispatchProgrammaticToolCall(params, ctx, rootDir, shellBin, opts, stepPolicy);
  },
  'core:run_pipeline': async (dctx) => {
    const { params, ctx, opts, rootDir } = dctx;

    if (!opts.runPipelineFile) {
      throw new Error(
        'core:run_pipeline requires the library pipeline runner; direct nested process spawning is not allowed'
      );
    }
    const inputPath = String(params.input ?? params.pipeline ?? params.path ?? '').trim();
    if (!inputPath) throw new Error('core:run_pipeline requires an input path');
    // Guard the in-process nesting stack before dispatching: a cycle or an
    // unbounded chain would otherwise recurse until the JS stack is exhausted.
    const ancestry = resolveNestedPipelineAncestry(ctx, rootDir, opts.pipelinePath, inputPath);
    // The child receives user-level data only; engine-derived context
    // (`__pipeline_options`, `repo_root`, `run_utc_now`, mission paths, ...)
    // is stripped so the nested pipeline computes its own.
    //
    // Out of scope here: `executePipelineFile` re-fires `session_start` /
    // `before_agent_start` lifecycle hooks for every nested run, so a hook
    // observes one event per pipeline rather than one per outermost run.
    // That re-firing semantics is intentionally left unchanged.
    const nestedContext = buildNestedPipelineContext(
      ctx,
      params.context && typeof params.context === 'object' && !Array.isArray(params.context)
        ? (params.context as Record<string, unknown>)
        : undefined,
      ancestry
    );
    const nested = await opts.runPipelineFile(inputPath, {
      context: nestedContext,
      quiet: opts.quiet,
      hasHuman: opts.hasHuman,
    });
    if (nested.status === 'suspended') {
      const childRunId =
        typeof nested.context.pipeline_run_id === 'string'
          ? nested.context.pipeline_run_id
          : 'see child journal';
      throw new Error(
        `[PIPELINE_NESTED_SUSPENDED] Child pipeline awaits a human decision (${childRunId}); parent effects remain held. Reconcile the child dependency before resuming the parent.`
      );
    }
    const exportKey = String(params.export_as || 'pipeline_result');
    return {
      ...ctx,
      [exportKey]: {
        status: nested.status || 'succeeded',
        results: nested.results,
        context: nested.context,
      },
    };
  },
  'system:log': async (dctx) => {
    const { params, ctx } = dctx;

    logger.info(resolveLogMessage(params, ctx));
    return ctx;
  },
  'system:assert': async (dctx) => {
    const { params, ctx } = dctx;

    return runInlineSystemAssert(params, ctx);
  },
  'system:exec': async (dctx) => {
    const { params, ctx, rootDir, opts } = dctx;

    return runInlineSystemExec(params, ctx, rootDir, opts);
  },
  'system:write_file': async (dctx) => {
    const { params, ctx, rootDir } = dctx;

    return runInlineSystemWriteFile(params, ctx, rootDir);
  },
  'system:shell': async (dctx) => {
    const { params, ctx, rootDir, shellBin, opts } = dctx;

    return runInlineSystemShell(params, ctx, rootDir, shellBin, opts);
  },
  'core:wait': async (dctx) => {
    const { params, ctx, opts } = dctx;

    return runInlineCoreWait(params, ctx, opts);
  },
  'core:run_janitor': async (dctx) => {
    const { step, params, ctx } = dctx;

    return runInlineCoreJanitor(step, params, ctx);
  },
  'core:run-janitor': async (dctx) => {
    const { step, params, ctx } = dctx;

    return runInlineCoreJanitor(step, params, ctx);
  },
  'core:run_mission_hygiene': async (dctx) => {
    const { step, params, ctx } = dctx;

    return runInlineCoreMissionHygiene(step, params, ctx);
  },
  'core:parse_proposal_brief': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineProposalBriefParse(step, params, ctx);
  },
  'core:validate_productivity_dry_run': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineProductivityDryRunValidation(step, params, ctx);
  },
  'core:calculate_productivity_score': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineProductivityScore(step, params, ctx);
  },
  'core:grant_voice_consent': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineVoiceConsentGrant(step, params, ctx);
  },
  'core:run_vitest': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineVitest(step, params, ctx);
  },
  'core:apply_onboarding': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOnboardingApply(step, params, ctx);
  },
  'core:run_campaign_suite': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCampaignSuite(step, params, ctx);
  },
  'core:run_ai_audit': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineAiAudit(step, params, ctx);
  },
  'core:run_first_win_lifecycle': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineFirstWinLifecycle(step, params, ctx);
  },
  'core:run_dependency_vulnerability_scan': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineDependencyVulnerabilityScan(step, params, ctx);
  },
  'core:run_usage_weekly_report': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineUsageWeeklyReport(step, params, ctx);
  },
  'core:run_health_degradation_watch': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineHealthDegradationWatch(step, params, ctx);
  },
  'core:run_browser_operator_recheck': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineBrowserOperatorRecheck(step, params, ctx);
  },
  'core:run_meeting_readiness_check': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineMeetingReadinessCheck(step, params, ctx);
  },
  'core:run_ops_health_probe': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOpsHealthProbe(step, params, ctx);
  },
  'core:run_knowledge_hygiene_probe': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineKnowledgeHygieneProbe(step, params, ctx);
  },
  'core:run_ui_ux_governance': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineUiUxGovernanceAudit(step, params, ctx);
  },
  'core:run_tenant_drift_watch': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineTenantDriftWatch(step, params, ctx);
  },
  'core:organization_digest': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationDigest(step, params, ctx);
  },
  'core:continuous_operations_report': async ({ step, params, ctx }) => {
    const { runContinuousOperationsReport } =
      await import('../continuous/continuous_operations_report.js');
    const ref = String(resolveVars(params.config_ref, ctx));
    const report = await runContinuousOperationsReport(ref, ctx);
    return { ...ctx, [resolveExportKey(step, 'continuous_operations_report')]: report };
  },
  'core:continuous_operations': async ({ step, params, ctx }) => {
    const { runContinuousOperationsCycleFromRef } =
      await import('../continuous/continuous_operations_cycle.js');
    const apply = resolveVars(params.apply ?? false, ctx);
    if (typeof apply !== 'boolean')
      throw new Error('core:continuous_operations apply must be boolean');
    const report = await runContinuousOperationsCycleFromRef(
      String(resolveVars(params.config_ref, ctx)),
      { apply }
    );
    if (report.inventory.some((row) => row.disposition === 'error')) {
      throw new Error(
        'core:continuous_operations admission failed: ' + JSON.stringify(report.inventory)
      );
    }
    return { ...ctx, [resolveExportKey(step, 'continuous_operations')]: report };
  },
  'core:organization_operation_tick': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationOperationTick(step, params, ctx);
  },
  'core:organization_kr_measure': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationKrMeasure(step, params, ctx);
  },
  'core:organization_standup': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationStandup(step, params, ctx);
  },
  'core:organization_retro': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationRetro(step, params, ctx);
  },
  'core:organization_improvement_scan': async ({ step, params, ctx }) => {
    const { runOrganizationImprovementScanOp } =
      await import('../organization/organization_improvement_scan.js');
    const tier = String(resolveVars(params.tier ?? 'confidential', ctx));
    const organizationId = String(resolveVars(params.organization_id ?? '', ctx));
    if (!organizationId)
      throw new Error('core:organization_improvement_scan requires organization_id');
    const apply = resolveVars(params.apply ?? false, ctx) === true;
    const result = await runOrganizationImprovementScanOp(
      {
        organizationId,
        tier: tier as 'personal' | 'confidential' | 'public',
        ...(params.tenant_slug ? { tenantSlug: String(resolveVars(params.tenant_slug, ctx)) } : {}),
        ...(params.window_days !== undefined
          ? { windowDays: Number(resolveVars(params.window_days, ctx)) }
          : {}),
        ...(params.max_candidates !== undefined
          ? { maxCandidates: Number(resolveVars(params.max_candidates, ctx)) }
          : {}),
      },
      ctx,
      {},
      { apply }
    );
    return { ...ctx, [resolveExportKey(step, 'improvement_scan')]: result };
  },
  'core:accountability_report': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineAccountabilityReport(step, params, ctx);
  },
  'core:customer_decision_reminders': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCustomerDecisionReminders(step, params, ctx);
  },
  'core:customer_decision_learning': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCustomerDecisionLearning(step, params, ctx);
  },
  'core:pr_shadow_observe': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlinePrShadowObserve(step, params, ctx);
  },
  'core:decision_digest': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineDecisionDigest(step, params, ctx);
  },
  'core:approval_store_hygiene': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineApprovalStoreHygiene(step, params, ctx);
  },
  'core:credential_usage_monthly': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCredentialUsageMonthly(step, params, ctx);
  },
  'core:organization_record_run': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOrganizationRecordRun(step, params, ctx);
  },
  'core:run_auto_checkpoint': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineAutoCheckpoint(step, params, ctx);
  },
  'core:run_backup_create': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineBackupCreate(step, params, ctx);
  },
  'core:run_backup_restore_drill': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineBackupRestoreDrill(step, params, ctx);
  },
  'core:run_software_quality_report': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineSoftwareQualityReport(step, params, ctx);
  },
  'core:run_soak_endurance': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineSoakEndurance(step, params, ctx);
  },
  'core:run_soak_restart_e2e': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineSoakRestartE2E(step, params, ctx);
  },
  'core:run_marketing_video_dry_run': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineMarketingVideoDryRun(step, params, ctx);
  },
  'core:run_compliance_scan': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineComplianceScan(step, params, ctx);
  },
  'core:run_promote_procedure': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlinePromoteProcedure(step, params, ctx);
  },
  'core:run_i18n_hardcoding': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineI18nHardcoding(step, params, ctx);
  },
  'core:run_catalog_integrity': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCatalogIntegrity(step, params, ctx);
  },
  'core:run_translation_coverage': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineTranslationCoverage(step, params, ctx);
  },
  'core:run_doc_examples_check': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineDocExamplesCheck(step, params, ctx);
  },
  'core:run_registry_manager': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineRegistryManager(step, params, ctx);
  },
  'core:run_mission_create': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineMissionCreate(step, params, ctx);
  },
  'core:run_mission_start_from_issues': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineMissionStartFromIssues(step, params, ctx);
  },
  'core:capture_avatar_photo': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineCaptureAvatarPhoto(step, params, ctx);
  },
  'core:generate_avatar': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineGenerateAvatar(step, params, ctx);
  },
  'core:register_avatar': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineRegisterAvatar(step, params, ctx);
  },
  'core:run_oauth_setup': async (dctx) => {
    const { step, params, ctx } = dctx;

    return (await domainOps()).runInlineOAuthSetup(step, params, ctx);
  },
  'core:transform': async (dctx) => {
    const { step, params, ctx } = dctx;

    return runInlineCoreTransform(step, params, ctx);
  },
  'reasoning:analyze': async (dctx) => {
    const { step, params, ctx, stepPolicy, opts } = dctx;

    return dispatchReasoningLeaf(
      { ...params, _facets: step.facets, _step_id: step.id || step.op },
      ctx,
      stepPolicy,
      opts
    );
  },
  'reasoning:transform': async (dctx) => {
    const { step, params, ctx, stepPolicy, opts } = dctx;

    return dispatchReasoningLeaf(
      { ...params, _facets: step.facets, _step_id: step.id || step.op },
      ctx,
      stepPolicy,
      opts
    );
  },
  'reasoning:synthesize': async (dctx) => {
    const { step, params, ctx, stepPolicy, opts } = dctx;

    return dispatchReasoningLeaf(
      { ...params, _facets: step.facets, _step_id: step.id || step.op },
      ctx,
      stepPolicy,
      opts
    );
  },
};

export async function dispatchLeafOp(
  step: PipelineAdfStep,
  ctx: Record<string, unknown>,
  rootDir: string,
  shellBin: SafeShell,
  opts: RunStepsOptions,
  stepPolicy: ReasoningStepPolicy
): Promise<Record<string, unknown>> {
  ensureDefaultOpPreflight();
  if (opts.executionMode) assertBuiltinOnlyOpPreflight();
  const normalizedOp = normalizePipelineOp(step.op);
  const [domain, action] = normalizedOp.split(':');
  const rawParams = (step.params || {}) as Record<string, unknown>;
  const _producedChannel = step.produces
    ? typeof step.produces === 'string'
      ? step.produces
      : step.produces.channel
    : undefined;
  let params =
    _producedChannel && !rawParams.export_as
      ? { ...rawParams, export_as: _producedChannel }
      : rawParams;

  const approvalGranted = await hasBoundExecutionAuthorization(step, ctx, opts);
  const preflight = await runOpPreflight({
    op: normalizedOp,
    params,
    context: ctx,
    source: 'pipeline',
    requiresApproval: step.budget?.approval_required === true,
    approvalGranted,
    ...(opts.hasHuman !== undefined ? { hasHuman: opts.hasHuman } : {}),
  });
  opts.trace?.addEvent('op.preflight', {
    op: normalizedOp,
    decision: preflight.decision,
    listener_count: preflight.listener_ids.length,
    guard_count: preflight.guard_ids.length,
  });
  if (preflight.decision === 'ask' && opts.delegatedExecution === 'require') {
    const target = runtimeDelegatedTarget(
      normalizedOp,
      resolveParamsRecursive(params, ctx) as Record<string, unknown>,
      step.id || step.op
    );
    if (target) await awaitHumanExecutionAuthorization(step, target, opts);
  }
  if (preflight.decision !== 'allow') {
    throw new Error(
      `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || `Operation ${normalizedOp} was not admitted.`}`
    );
  }
  // Governance stamps (_effect/_resource_ref/_egress_taint) are stage
  // metadata — strip them before the op contract sees the input; keep the
  // stamped copy for the post-op observation stage.
  const governedParams = preflight.input;
  params = stripGovernanceInputStamps(governedParams);
  // Pipeline params may contain typed whole-value templates (for example
  // `{{items}}` or `{{dry_run}}`). Resolve them before applying the op
  // contract so the validator sees the value the actuator will receive.
  params = resolveParamsRecursive(params, ctx) as Record<string, unknown>;
  if (opts.executionMode) {
    assertBuiltinOnlyOpPreflight();
    assertDiagnosticHooksAbsent();
    if (!opts.validateDiagnosticEffect) throw new Error('Diagnostic effect validator required');
    opts.validateDiagnosticEffect();
    assertDiagnosticHooksAbsent();
    if (
      normalizedOp !== 'system:write_file' ||
      Object.keys(params).length !== 2 ||
      params.path !== ctx.front_desk_output_path ||
      params.content !== ctx.front_desk_artifact_content
    )
      throw new Error('Diagnostic bound write inputs changed during preflight');
  }

  // ES-02: a registered scenario runner serves (or fails closed) leaf ops
  // before any inline, composite (ptc / run_pipeline) or real actuator
  // dispatch, so an op a fixture was approved for is always fixture-served.
  // Unregistered -> null.
  assertPipelineExecutionCurrent(opts);
  const scenarioOperation = resolveScenarioOpOverride(domain, action);
  if (scenarioOperation) {
    if (opts.executionMode)
      throw new Error('Diagnostic scenario overrides require normal governed execution');
    validatePipelineOpInput(domain, action, params);
    return dispatchResolvedActuatorOperation(
      step,
      domain,
      action,
      params,
      ctx,
      opts,
      stepPolicy,
      scenarioOperation
    );
  }

  const inlineHandler = INLINE_OP_HANDLERS[`${domain}:${action}`];
  if (inlineHandler) {
    return runLeafEffect(
      step,
      ctx,
      opts,
      params,
      async () =>
        (await inlineHandler({
          step,
          domain,
          action,
          params,
          ctx,
          rootDir,
          shellBin,
          opts,
          stepPolicy,
        })) as Record<string, unknown>
    );
  }

  // Emit capability.missing before dispatch so the trace records the gap
  // even if the subsequent import throws and the step is classified generically.
  if (opts.trace) {
    const mainEntry = capabilityEntry(`${domain}-actuator`);
    const altEntry = capabilityEntry(domain);
    if (!safeExistsSync(mainEntry) && !safeExistsSync(altEntry)) {
      opts.trace.addEvent('capability.missing', {
        actuator: domain,
        step_op: step.op,
        tried_entries: `${mainEntry}, ${altEntry}`,
      });
    }
  }
  validatePipelineOpInput(domain, action, params);
  await assertPipelineStepCapabilityAvailable(domain, action);
  const resolvedOperation = resolveActuatorOperation(domain, action);
  return dispatchResolvedActuatorOperation(
    step,
    domain,
    action,
    params,
    ctx,
    opts,
    stepPolicy,
    resolvedOperation
  );
}

/**
 * Mark the leaf dispatch with its manifest entry and AUTHORED params so the
 * external-operation gate can match it against the run's manifest charter
 * (§3.2). Untagged steps (forwarded, include fragments, tool calls) and runs
 * without a binding dispatch unchanged.
 */
export function withManifestStep<T>(
  step: PipelineAdfStep,
  domain: string,
  action: string,
  body: () => T
): T {
  if (!currentRunManifestBinding()) return body();
  const tag = manifestStepTag(step);
  // An untagged dispatch nested in a tagged one (e.g. inside its actuator)
  // must not be matched against the outer step's grant.
  if (!tag) return withoutRunManifestStep(body);
  const operationId = `${domain}:${canonicalActuatorAction(domain, action)}`;
  return withRunManifestStep(
    {
      entryId: tag.entryId,
      authoredParams: runtimeShapedAuthoredParams(operationId, tag.authored),
    },
    body
  );
}

async function dispatchResolvedActuatorOperation(
  step: PipelineAdfStep,
  domain: string,
  action: string,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
  opts: RunStepsOptions,
  stepPolicy: ReasoningStepPolicy,
  resolvedOperation: ResolvedActuatorOperation | null
): Promise<Record<string, unknown>> {
  if (opts.trace) {
    opts.trace.addEvent('actuator.resolved', {
      domain,
      action,
      ...(resolvedOperation
        ? {
            actuator_id: resolvedOperation.actuatorId,
            module_path: resolvedOperation.modulePath,
            manifest_path: resolvedOperation.manifestPath,
            resolution_source: resolvedOperation.source,
            ...(resolvedOperation.timeoutMs !== undefined
              ? { timeout_ms: resolvedOperation.timeoutMs }
              : {}),
            ...(resolvedOperation.pluginId ? { plugin_id: resolvedOperation.pluginId } : {}),
          }
        : { resolution_source: 'filesystem-convention' }),
    });
  }
  const effectiveType = resolveStepType(step);
  const dispatch = await loadActuatorDispatch(domain, resolvedOperation);
  assertPipelineExecutionCurrent(opts);
  const observed: { block?: ExternalOperationApprovalBlock } = {};
  const throwObservedApproval = () => {
    const block = observed.block;
    if (!block) return;
    const approval = block.approval;
    if (
      approval.requestId &&
      (approval.requestStatus === 'created' ||
        approval.requestStatus === 'pending' ||
        approval.requestStatus === 'veto_window') &&
      opts.runId
    ) {
      throw new PipelineSuspendedError({
        step_id: step.id || step.op,
        approval_request_id: approval.requestId,
        storage_channel: block.channel,
        approval_correlation_id: block.correlationId,
        on_timeout: 'deny',
        reason: approval.message,
      });
    }
    // A denied/rejected/expired/no-human decision is a terminal governance
    // result, never a broken contract for the autonomous repair loop.
    const denied = new Error(
      approval.message || '[EXTERNAL_APPROVAL_REQUIRED] External admission blocked'
    );
    (denied as Error & { adfControlFlow: string }).adfControlFlow = 'preflight';
    throw denied;
  };
  const result = await withResolvedOperationInterface(resolvedOperation, () =>
    runLeafEffect(step, ctx, opts, params, async () => {
      let admittedResult: Awaited<ReturnType<typeof dispatch>>;
      try {
        admittedResult = await withExternalOperationApprovalObserver(
          (block) => {
            observed.block ??= block;
          },
          () =>
            withRuntimeExternalOperationAuthority(
              {
                runId: opts.runId,
                stepId: step.id || step.op,
                hasHuman: opts.hasHuman,
              },
              () =>
                withManifestStep(step, domain, action, () =>
                  // `params` were resolved above: the actuator must not resolve them again.
                  withRunnerResolvedParams(() =>
                    dispatch(
                      action,
                      {
                        ...params,
                        _reasoning_policy: stepPolicy,
                        _facets: step.facets,
                        _step_id: step.id || step.op,
                      },
                      ctx,
                      effectiveType,
                      opts.trace,
                      stepPolicy
                    )
                  )
                )
            )
        );
      } catch (error) {
        throwObservedApproval();
        throw error;
      }
      throwObservedApproval();
      return admittedResult;
    })
  );
  if (!result.handled) {
    throw new Error(`Unsupported pipeline op: ${step.op}`);
  }

  // CRITICAL: Safety check for source (capture) ops that declared a channel.
  // Resolve export key via produces > params.export_as > default.
  // Use registry semantics — prepareEngineSteps collapses capture → apply.
  // Legacy ad-hoc captures (e.g. file:exists → `exists`) land via context patch
  // without last_capture; only enforce when produces / export_as asked for a key.
  const semanticType = resolveSemanticActuatorStepKind(domain, action, effectiveType);
  if (semanticType === 'capture') {
    const exportKey = resolveExportKey(step, 'last_capture');
    const declaredChannel =
      Boolean(step.produces) ||
      (typeof params.export_as === 'string' && params.export_as.trim().length > 0);
    if (declaredChannel && result.ctx?.[exportKey] === undefined) {
      logger.warn(
        `  [SYS_PIPELINE] Source op ${step.op} returned no data for channel: ${exportKey}.`
      );
      throw new Error(
        `Source op ${step.op} returned no data for channel "${exportKey}". Check that the query, path, or topic is valid and that the current persona has read access. Run \`pnpm kyberion doctor\` to verify credential and capability prerequisites.`
      );
    }
  }

  return result.ctx;
}

/**
 * Recursively re-locate a step by `id` through every nested-step location the
 * engine itself recurses into (core:if then/else, core:while/loop_until/
 * retry_until_quality's pipeline body, core:foreach/parallel_foreach/
 * accumulate's do body, on_error.fallback). Matches by id ONLY — never by
 * op — because multiple steps commonly share the same op (e.g. several
 * system:shell/system:log steps in one pipeline), and matching by op alone
 * can silently substitute an unrelated step (found via live loop simulation:
 * a repair targeting a nested system:shell step re-matched an earlier,
 * already-succeeded top-level system:shell step instead).
 */
export function findStepByIdRecursive(steps: unknown, id: string): PipelineAdfStep | undefined {
  if (!Array.isArray(steps)) return undefined;
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as PipelineAdfStep & { on_error?: { fallback?: PipelineAdfStep[] } };
    if (s.id === id) return s;
    const params = (s.params || {}) as Record<string, unknown>;
    const found =
      findStepByIdRecursive(params.then, id) ||
      findStepByIdRecursive(params.else, id) ||
      findStepByIdRecursive(params.pipeline, id) ||
      findStepByIdRecursive(params.do, id) ||
      findStepByIdRecursive(s.on_error?.fallback, id);
    if (found) return found;
  }
  return undefined;
}
