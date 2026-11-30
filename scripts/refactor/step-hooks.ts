import {
  assertPipelineExecutionCurrent,
  loadActuatorDispatch,
  runWithPipelineAuthority,
  type RunStepsOptions,
  type ReasoningStepPolicy,
} from '../pipeline/pipeline-execution-part-bootstrap.js';
import { logger } from '@agent/core/core';
import { safeExecShellScriptResult, safeExecShellScriptResultAsync } from '@agent/core/secure-io';
import { secureFetch } from '@agent/core/network';
import type { StepHook } from '@agent/core/pipeline/pipeline-contract';
import { isRecord } from '@agent/core/foundation/primitives';

type HookDecision = 'continue' | 'skip' | 'abort';
type DispatchFunc = (
  op: string,
  params: any,
  ctx: Record<string, unknown>,
  type?: string
) => Promise<{ handled: boolean; ctx: Record<string, unknown> }>;
type DispatchLoader = (domain: string) => Promise<DispatchFunc>;

export function runPipelineStepHooks(
  hooks: StepHook[],
  context: Record<string, unknown>,
  phase: 'before' | 'after',
  opts: RunStepsOptions,
  stepPolicy: ReasoningStepPolicy
): Promise<HookDecision> {
  const run = (signal?: AbortSignal) =>
    runStepHooks(
      hooks,
      context,
      phase,
      async (domain) => {
        const dispatch = await loadActuatorDispatch(domain);
        return (op, params, ctx) =>
          dispatch(op, params, ctx, undefined, opts.trace, stepPolicy, { executionSignal: signal });
      },
      () => assertPipelineExecutionCurrent(opts),
      signal
    );
  return opts.assertExecutionCurrent || opts.executionSignal
    ? runWithPipelineAuthority(opts, run)
    : run();
}

export async function runStepHooks(
  hooks: StepHook[],
  ctx: Record<string, unknown>,
  phase: 'before' | 'after',
  loadActuatorDispatch: DispatchLoader,
  assertExecutionCurrent?: () => void,
  signal?: AbortSignal
): Promise<HookDecision> {
  for (const hook of hooks) {
    assertExecutionCurrent?.();
    const rejected = await runOneHook(
      hook,
      ctx,
      phase,
      loadActuatorDispatch,
      assertExecutionCurrent,
      signal
    );
    signal?.throwIfAborted();
    assertExecutionCurrent?.();
    if (!rejected) continue;

    const decision = hook.on_reject ?? 'abort';
    const label = hook.label ?? `${phase}:${hook.type}`;
    if (decision === 'warn') {
      logger.warn(`[pipeline:hook] ${label} rejected but on_reject=warn; continuing`);
      continue;
    }
    if (phase === 'after' && decision === 'skip') {
      logger.warn(
        `[pipeline:hook] ${label} rejected with on_reject=skip after step; treating as continue`
      );
      continue;
    }
    return decision;
  }

  return 'continue';
}

async function runOneHook(
  hook: StepHook,
  ctx: Record<string, unknown>,
  phase: 'before' | 'after',
  loadActuatorDispatch: DispatchLoader,
  assertExecutionCurrent?: () => void,
  signal?: AbortSignal
): Promise<boolean> {
  const label = hook.label ?? `${phase}:${hook.type}`;
  try {
    if (hook.type === 'actuator_op') {
      return await runActuatorHook(hook, ctx, loadActuatorDispatch, assertExecutionCurrent);
    }
    if (hook.type === 'http') {
      return await runHttpHook(hook, ctx, signal);
    }
    if (hook.type === 'command') {
      return await runCommandHook(hook, ctx, signal);
    }
    throw new Error(`unsupported hook type: ${(hook as any).type}`);
  } catch (err: any) {
    signal?.throwIfAborted();
    if (err?.adfControlFlow === 'preflight') throw err;
    const hookTarget = (hook as any).url || (hook as any).cmd || (hook as any).op || '';
    const targetSuffix = hookTarget ? ` → ${hookTarget}` : '';
    logger.warn(
      `[pipeline:hook] ${label} failed (${phase} ${hook.type}${targetSuffix}): ${err.message || err}`
    );
    return true;
  }
}

async function runActuatorHook(
  hook: StepHook,
  ctx: Record<string, unknown>,
  loadActuatorDispatch: DispatchLoader,
  assertExecutionCurrent?: () => void
): Promise<boolean> {
  if (!hook.op) throw new Error('actuator hook requires op');
  const [domain, action] = hook.op.split(':', 2);
  if (!domain || !action) throw new Error(`invalid actuator hook op: ${hook.op}`);

  const dispatch = await loadActuatorDispatch(domain);
  assertExecutionCurrent?.();
  const params = resolveParamsRecursive(hook.params ?? {}, ctx);
  const result = await dispatch(action, params, ctx);
  if (!result.handled) throw new Error(`actuator hook was not handled: ${hook.op}`);
  const resultCtx = result.ctx ?? {};

  return (
    resultCtx.decision === 'rejected' ||
    resultCtx.decision === 'abort' ||
    resultCtx.approved === false
  );
}

async function runHttpHook(hook: StepHook, ctx: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
  if (!hook.url) throw new Error('http hook requires url');
  const response = await secureFetch<unknown>({
    url: String(resolveVars(hook.url, ctx)),
    method: hook.method ?? 'GET',
    data: resolveParamsRecursive(hook.body, ctx),
    headers: resolveParamsRecursive(hook.headers, ctx),
    ...(signal ? { signal } : {}),
  });

  if (!isRecord(response)) return false;
  return (
    response.decision === 'abort' || response.decision === 'rejected' || response.approved === false
  );
}

async function runCommandHook(hook: StepHook, ctx: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> {
  if (!hook.cmd) throw new Error('command hook requires cmd');
  const cmd = String(resolveVars(hook.cmd, ctx));
  const result = signal
    ? await safeExecShellScriptResultAsync('bash', cmd, { login: true, signal })
    : safeExecShellScriptResult('bash', cmd, { login: true });
  if (result.status === 0) return false;
  if (result.status === 2) return true;
  throw new Error(result.stderr || result.error?.message || `command exited with ${result.status}`);
}

function resolveParamsRecursive(value: any, ctx: Record<string, unknown>): any {
  if (Array.isArray(value)) return value.map((item) => resolveParamsRecursive(item, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveParamsRecursive(entry, ctx)])
    );
  }
  return resolveVars(value, ctx);
}

function resolveVars(value: any, ctx: Record<string, unknown>): any {
  if (typeof value !== 'string') return value;

  const exact = value.match(/^{{\s*([^}]+)\s*}}$/);
  if (exact) return readPath(ctx, exact[1].trim());

  return value.replace(/{{\s*([^}]+)\s*}}/g, (_, key: string) => {
    const resolved = readPath(ctx, key.trim());
    return resolved === undefined || resolved === null ? '' : String(resolved);
  });
}

function readPath(source: Record<string, unknown>, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((current, segment) => {
    if (current && typeof current === 'object' && segment in current) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, source);
}
