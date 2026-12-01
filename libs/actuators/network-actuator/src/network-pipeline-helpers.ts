import { isRecord, nowIso, parseSafeJsonObjectValue, readJson } from '@agent/core/foundation';
import type { AdfEngineContext, AdfRunResult, AdfStep } from '@agent/core/pipeline/adf-engine';
import { distillHttpResponse } from '@agent/core/observation-distill';
import { executeLlmDecideOp } from '@agent/core/semantic-decide';
import { logger } from '@agent/core/core';
import { secureFetch, SecureFetchError } from '@agent/core/network';
import {
  assertSafeRepositoryPath,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeLstat,
  safeExec,
} from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { isDelegableExternalOperation } from '@agent/core/governance/external-operation-target';
import {
  resolveVars,
  evaluateCondition,
  getPathValue,
  resolveWriteArtifactSpec,
} from '@agent/core/pipeline/logic-utils';
import { retry, getRetryDefaults } from '@agent/core/async-utils';
import { buildUnknownActuatorOpError } from '@agent/core/actuator/actuator-op-registry';
import {
  runAdfActuatorPipeline,
  defineActuatorPipelineBase,
} from '@agent/core/actuator/actuator-sdk';
import {
  DEFAULT_MAX_PIPELINE_STEPS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
} from '@agent/core/contracts/execution-bounds';
import * as path from 'node:path';
import { sendA2AMessage, pollA2AInbox } from './a2a-transport.js';
import {
  runExternalOperation,
  assertExternalOperationBatchResumable,
} from '@agent/core/governance/external-operation';
import { withExternalOperationOccurrence } from '@agent/core/governance/external-operation-occurrence';

/**
 * Network-Actuator v2.2.0 [A2A TRANSPORT ENABLED]
 * Pure ADF-driven engine for all network and A2A interactions.
 */
const { buildStepRetryOptions: buildRetryOptions, assertUnsafeShellAllowed } =
  defineActuatorPipelineBase({
    manifestPath: pathResolver.rootResolve('libs/actuators/network-actuator/manifest.json'),
    retryDefaults: getRetryDefaults('network-actuator:defaults'),
    retryFallbackCategories: ['network', 'rate_limit', 'timeout', 'resource_unavailable'],
  });

type NetworkPipelineParams = Record<string, unknown>;
type NetworkPipelineContext = AdfEngineContext;
type NetworkPipelineOptions = { max_steps?: number; timeout_ms?: number };
type NetworkPipelineStep = Omit<AdfStep, 'params'> & { params: NetworkPipelineParams };

function buildUnknownNetworkOpError(op: string): Error {
  return buildUnknownActuatorOpError('network', op);
}

function resolveNetworkPath(ref: string, allowMissingLeaf = true): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(ref), { allowMissingLeaf });
}

function isExistingRegularFile(filePath: string): boolean {
  if (!safeExistsSync(filePath)) return false;
  try {
    return safeLstat(filePath).isFile();
  } catch {
    return false;
  }
}

function readNetworkContext(filePath: string): Record<string, unknown> {
  if (!isExistingRegularFile(filePath)) {
    throw new Error(`network context must be an existing regular file: ${filePath}`);
  }
  return parseSafeJsonObjectValue(readJson(filePath), 'network context');
}

export type PipelineStep = NetworkPipelineStep;

export interface NetworkAction {
  action: 'pipeline';
  steps: PipelineStep[];
  context?: NetworkPipelineContext;
  options?: NetworkPipelineOptions;
}

function requireParams(value: unknown, label: string): NetworkPipelineParams {
  if (!isRecord(value)) throw new Error(`${label} params must be an object`);
  return value;
}

function readStringParam(params: NetworkPipelineParams, key: string, fallback = ''): string {
  const value = params[key];
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function readNumberParam(params: NetworkPipelineParams, key: string, fallback: number): number {
  const value = params[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readNestedSteps(value: unknown, label: string): AdfStep[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.op !== 'string' ||
      !['capture', 'transform', 'apply', 'control'].includes(String(entry.type))
    ) {
      throw new Error(`${label}[${index}] must be an ADF step`);
    }
    return entry as unknown as AdfStep;
  });
}

function exportKey(params: NetworkPipelineParams, fallback: string): string {
  return readStringParam(params, 'export_as', fallback) || fallback;
}

function contextKey(params: NetworkPipelineParams, fallback: string): string {
  return readStringParam(params, 'from', fallback) || fallback;
}

function nestedFailure(result: AdfRunResult<NetworkPipelineContext>): string {
  return (
    result.results.find((entry) => entry.status === 'failed')?.error || 'nested pipeline failed'
  );
}

function readHeaders(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, String(entry ?? '')])
  );
}

export async function handleAction(input: NetworkAction) {
  if (input.action !== 'pipeline') {
    throw new Error(
      `Unsupported action: ${input.action}. Network-Actuator v2.2 is pure pipeline-driven.`
    );
  }
  return await executePipeline(input.steps || [], input.context || {}, input.options);
}

// AR-01 Task 2: the hand-rolled step loop is replaced by the canonical
// shared ADF engine, so control-op / vars / condition semantics and
// step budgets match every other runner. One deliberate semantic change:
// nested control failures now propagate instead of being silently absorbed
// (the old loop took res.context regardless of nested status — AR-06's
// no-silent-failure rule says that was a bug, not a feature).
async function executePipeline(
  steps: PipelineStep[],
  initialCtx: NetworkPipelineContext = {},
  options: NetworkPipelineOptions = {}
) {
  const countExternal = (items: PipelineStep[]): number =>
    items.reduce((count, step) => {
      const params = isRecord(step.params) ? step.params : {};
      if (step.op === 'shell' || step.op === 'a2a_send') return count + 1;
      if (step.op === 'fetch') {
        const method =
          params.method === undefined ? 'GET' : String(params.method).trim().toUpperCase();
        return count + (method === 'GET' || method === 'HEAD' ? 0 : 1);
      }
      const nested = (value: unknown) =>
        Array.isArray(value) ? countExternal(value as PipelineStep[]) : 0;
      if (step.op === 'if') return count + Math.max(nested(params.then), nested(params.else));
      if (step.op === 'while') {
        const effects = nested(params.pipeline);
        return (
          count +
          (effects && (typeof params.max_iterations !== 'number' || params.max_iterations > 1)
            ? Math.max(2, effects)
            : effects)
        );
      }
      return count;
    }, 0);
  assertExternalOperationBatchResumable(() => countExternal(steps));
  let occurrence = 0;
  const MAX_STEPS = options.max_steps || DEFAULT_MAX_PIPELINE_STEPS;
  const TIMEOUT = options.timeout_ms || DEFAULT_PIPELINE_TIMEOUT_MS;

  let ctx: NetworkPipelineContext = { ...initialCtx, timestamp: nowIso() };

  const contextPath = initialCtx.context_path
    ? resolveNetworkPath(String(initialCtx.context_path))
    : undefined;
  if (contextPath && safeExistsSync(contextPath)) {
    const saved = readNetworkContext(contextPath);
    ctx = { ...ctx, ...saved };
  }

  const result = await runAdfActuatorPipeline({
    actuatorId: 'network',
    steps,
    context: ctx,
    options: { maxSteps: MAX_STEPS, timeoutMs: TIMEOUT },
    handlers: {
      capture: (op, params, currentCtx) =>
        withExternalOperationOccurrence(`network:${occurrence++}`, () =>
          opCapture(op, params, currentCtx)
        ),
      transform: opTransform,
      apply: async (op, params, currentCtx) => {
        await withExternalOperationOccurrence(`network:${occurrence++}`, () =>
          opApply(op, params, currentCtx)
        );
        return currentCtx;
      },
      control: opControl,
    },
  });
  ctx = result.context;

  if (initialCtx.context_path) {
    safeWriteFile(
      resolveNetworkPath(String(initialCtx.context_path)),
      JSON.stringify(ctx, null, 2)
    );
  }

  return result;
}

async function opControl(
  op: string,
  rawParams: unknown,
  ctx: NetworkPipelineContext,
  runSteps: (
    steps: AdfStep[],
    seedCtx?: NetworkPipelineContext
  ) => Promise<AdfRunResult<NetworkPipelineContext>>,
  _resolve: (value: unknown) => unknown
) {
  const params = requireParams(rawParams, `network:${op}`);
  const runNested = async (steps: unknown, seedCtx: NetworkPipelineContext) => {
    const res = await runSteps(readNestedSteps(steps, `network:${op} nested steps`), seedCtx);
    if (res.status === 'failed') {
      throw new Error(nestedFailure(res));
    }
    return res.context;
  };

  const handlers: Record<string, () => Promise<any>> = {
    if: async () => {
      if (evaluateCondition(params.condition, ctx)) {
        return await runNested(params.then, ctx);
      } else if (params.else) {
        return await runNested(params.else, ctx);
      }
      return ctx;
    },
    while: async () => {
      let iterations = 0;
      const maxIter = readNumberParam(params, 'max_iterations', 100);
      while (evaluateCondition(params.condition, ctx) && iterations < maxIter) {
        ctx = await runNested(params.pipeline, ctx);
        iterations++;
      }
      return ctx;
    },
  };
  const handler = handlers[op];
  if (!handler) throw buildUnknownNetworkOpError(op);
  return handler();
}

async function opCapture(op: string, rawParams: unknown, ctx: NetworkPipelineContext) {
  const params = requireParams(rawParams, `network:${op}`);
  const handlers: Record<string, () => Promise<any>> = {
    fetch: async () => {
      const method = readStringParam(params, 'method', 'GET').trim().toUpperCase();
      const request = {
        method,
        url: resolveVars(params.url, ctx),
        headers: readHeaders(params.headers),
        data: params.data,
        params: params.query,
        timeout: readNumberParam(params, 'timeout', 20000),
      };
      const readOnly = method === 'GET' || method === 'HEAD';
      const fetch = () => secureFetch(request);
      const response = await runExternalOperation(
        {
          operationId: readOnly ? 'network:fetch_read' : 'network:fetch',
          effect: { params: request },
          networkDestination: request.url,
          requiresApproval: !readOnly,
          delegable: !readOnly,
        },
        () => (readOnly ? retry(fetch, buildRetryOptions(params)) : fetch()),
        (result) =>
          isRecord(result) &&
          (result.ok === false ||
            result.success === false ||
            ['error', 'failed', 'denied'].includes(String(result.status)))
            ? 'failed'
            : 'succeeded'
      );
      return { ...ctx, [exportKey(params, 'last_capture')]: response };
    },
    exposure_check: async () => {
      // Batch reachability probe (external-asset inventory Phase 3): each item
      // is {service_id, endpoint}; per-item try/catch keeps one dead endpoint
      // from aborting the run — the failure IS the check result.
      const rawItems = params.items;
      if (!Array.isArray(rawItems)) throw new Error('network:exposure_check requires items: array');
      const maxItems = readNumberParam(params, 'max_items', 100);
      const timeout = readNumberParam(params, 'timeout', 8000);
      const method = readStringParam(params, 'method', 'GET').trim().toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        throw new Error('network:exposure_check method must be GET or HEAD');
      }
      const checkId = readStringParam(params, 'check_id', 'A-1-reachability');
      const checks: Array<Record<string, unknown>> = [];
      let malformed = 0;
      for (const raw of rawItems.slice(0, maxItems)) {
        if (!isRecord(raw) || typeof raw.endpoint !== 'string' || !raw.endpoint.trim()) {
          malformed += 1;
          continue;
        }
        const serviceId = String(raw.service_id || 'unknown');
        const endpoint = /^https?:\/\//i.test(raw.endpoint)
          ? raw.endpoint
          : `https://${raw.endpoint}`;
        let result: string;
        let evidence: string;
        try {
          await runExternalOperation(
            {
              operationId: 'network:exposure_check',
              effect: { params: { url: endpoint, method, timeout } },
              networkDestination: endpoint,
              requiresApproval: false,
              delegable: isDelegableExternalOperation('network:exposure_check'),
            },
            () => secureFetch({ url: endpoint, method, timeout }),
            () => 'succeeded'
          );
          result = 'reachable';
          evidence = `${method} ok`;
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            'adfControlFlow' in err &&
            err.adfControlFlow === 'preflight'
          )
            throw err;
          const status = err instanceof SecureFetchError ? err.httpStatus : undefined;
          if (typeof status === 'number') {
            // Any HTTP response proves the endpoint is exposed.
            result = 'reachable';
            evidence = `HTTP ${status}`;
          } else {
            result = 'unreachable';
            evidence = (err instanceof Error ? err.message : String(err)).slice(0, 160);
          }
        }
        checks.push({
          service_id: serviceId,
          check_id: checkId,
          result,
          evidence,
          endpoint,
          checked_at: nowIso(),
        });
      }
      return {
        ...ctx,
        [exportKey(params, 'exposure_checks')]: {
          checks,
          truncated: rawItems.length > maxItems,
          attempted: checks.length,
          skipped_malformed: malformed,
        },
      };
    },
    shell: async () => {
      assertUnsafeShellAllowed();
      const cmd = String(resolveVars(params.cmd, ctx) ?? '');
      const output = await runExternalOperation(
        {
          operationId: 'network:shell',
          effect: { params: { cmd } },
          requiresApproval: true,
          delegable: isDelegableExternalOperation('network:shell'),
        },
        async () => safeExec(cmd).trim(),
        () => 'succeeded'
      );
      return { ...ctx, [exportKey(params, 'last_capture')]: output };
    },
    a2a_poll: async () => {
      const messages = await pollA2AInbox(readStringParam(params, 'method', 'local'));
      return { ...ctx, [exportKey(params, 'inbox_messages')]: messages };
    },
  };
  const handler = handlers[op];
  if (!handler) throw buildUnknownNetworkOpError(op);
  return handler();
}

async function opTransform(op: string, rawParams: unknown, ctx: NetworkPipelineContext) {
  const params = requireParams(rawParams, `network:${op}`);
  const handlers: Record<string, () => Promise<any>> = {
    json_query: async () => {
      const data = ctx[contextKey(params, 'last_capture')];
      const result = getPathValue(data, readStringParam(params, 'path'));
      return { ...ctx, [exportKey(params, 'last_capture')]: result };
    },
    distill_response: async () => {
      // AR-07: deterministic distillation of a fetched response (JSON shape /
      // HTML title+links / text preview, bounded) so llm_decide never sees
      // the raw body.
      const source = ctx[contextKey(params, 'last_capture')];
      const distillate = distillHttpResponse(source, {
        maxPreviewChars: readNumberParam(params, 'max_preview_chars', 2000),
        maxJsonKeys: readNumberParam(params, 'max_json_keys', 30),
        maxLinks: readNumberParam(params, 'max_links', 15),
      });
      return { ...ctx, [exportKey(params, 'response_distillate')]: distillate };
    },
    llm_decide: async () => {
      // AR-07: one in-loop decision about the distilled response.
      return executeLlmDecideOp({
        params,
        ctx,
        resolve: (value: unknown) => (typeof value === 'string' ? resolveVars(value, ctx) : value),
        defaultFromKey: 'response_distillate',
      });
    },
    regex_extract: async () => {
      const input = String(ctx[contextKey(params, 'last_capture')] || '');
      const match = input.match(new RegExp(readStringParam(params, 'pattern'), 'm'));
      return { ...ctx, [exportKey(params, 'last_capture')]: match ? match[1] || match[0] : null };
    },
  };
  const handler = handlers[op];
  if (!handler) throw buildUnknownNetworkOpError(op);
  return handler();
}

async function opApply(op: string, rawParams: unknown, ctx: NetworkPipelineContext) {
  const params = requireParams(rawParams, `network:${op}`);
  const handlers: Record<string, () => Promise<any>> = {
    write_file: async () => handlers['write_artifact']!(),
    write_artifact: async () => {
      const spec = resolveWriteArtifactSpec(params, ctx, (value) => resolveVars(value, ctx));
      const outPath = resolveNetworkPath(String(spec.path));
      const content =
        typeof spec.content === 'string'
          ? spec.content
          : spec.content === undefined
            ? ''
            : JSON.stringify(spec.content, null, 2);
      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });
      safeWriteFile(outPath, content);
    },
    a2a_send: async () => {
      const message = resolveVars(params.message, ctx);
      await sendA2AMessage(message, {
        method: readStringParam(params, 'method', 'local'),
        encrypt: params.encrypt !== false,
        target_public_key: params.target_public_key
          ? resolveNetworkPath(String(resolveVars(params.target_public_key, ctx)))
          : undefined,
      });
    },
    log: async () => {
      logger.info(`[NETWORK_LOG] ${resolveVars(params.message || 'Action completed', ctx)}`);
    },
  };
  const handler = handlers[op];
  if (handler) await handler();
}
