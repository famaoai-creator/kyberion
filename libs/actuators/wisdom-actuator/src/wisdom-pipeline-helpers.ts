import { buildRetiredActuatorOpError } from '@agent/core/actuator/actuator-op-registry';
import { isRecord, nowIso } from '@agent/core/foundation';
import { KNOWLEDGE_TIER_RANK } from '@agent/core/foundation/knowledge-tier';
import type { AdfRunResult, AdfStep } from '@agent/core/pipeline/adf-engine';
import { logger } from '@agent/core/core';
import {
  safeReadFile,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  assertSafeRepositoryPath,
} from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { resolveMissionDir } from '@agent/core/owner-scope';
import { resolveVars, evaluateCondition, getPathValue } from '@agent/core/pipeline/logic-utils';
import { retry, getRetryDefaults } from '@agent/core/async-utils';

import { classifyError } from '@agent/core/error-classifier';
import {
  runAdfActuatorPipeline,
  defineActuatorPipelineBase,
} from '@agent/core/actuator/actuator-sdk';
import {
  DEFAULT_MAX_PIPELINE_STEPS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
} from '@agent/core/contracts/execution-bounds';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import { ensureDefaultOpPreflight } from '@agent/core/pipeline/op-preflight-defaults';
import {
  rebuildPublicHistorySearchIndexFromLocalSources,
  searchHistory,
} from '@agent/core/history-search-index';
import {
  loadSkillResourceDescriptor,
  readSkillResourceForModel,
} from '@agent/core/plugin/skill-resource-loader';
import type { ScopeContext } from '@agent/core/scope-context';
import type { TierLevel } from '@agent/core/types';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as yaml from 'js-yaml';
import { dispatchWisdomOperation } from './decision-ops.js';
import { createWisdomDispatcher } from './wisdom-dispatcher.js';
import { getWisdomOperationSpec } from './op-catalog.js';
import { forwardWisdomBoundaryOperation } from './compatibility/cross-actuator-forwarders.js';
import {
  assertKnowledgePackage,
  assertKnowledgePackageOriginScope,
  assertKnowledgePackageTrusted,
  createKnowledgePackage,
  normalizeKnowledgePackageAgentId,
  normalizeKnowledgeTier,
  resolveIngestAssetProvenance,
} from './knowledge/knowledge-package.js';
import type { WisdomContext } from './contracts/wisdom-context.js';
import { makeWisdomReceipt, type WisdomReceipt } from './contracts/wisdom-result.js';
import { assertKnowledgeSearchMode, validateWisdomRequest } from './contracts/wisdom-request.js';
import {
  parseWisdomJsonObject,
  parseWisdomReconcileStrategy,
  readWisdomJsonAtPath,
} from './wisdom-persisted-json.js';

const KNOWLEDGE_TIER_PATTERN = /^(personal|confidential|public)$/;
const DEFAULT_WISDOM_RETRY = getRetryDefaults('wisdom-actuator:defaults');
const operationRetryState = new AsyncLocalStorage<Map<string, number>>();

const RECONCILE_ALLOWED_OPS = new Set([
  'history_search',
  'knowledge_search',
  'knowledge_read',
  'query',
  'distill',
  'inject_prior_knowledge',
  'knowledge_inject',
  'knowledge_export',
  'knowledge_import',
]);

function assertWisdomReconcileSteps(steps: PipelineStep[]): void {
  for (const step of steps) {
    if (step.type === 'control') {
      const nested =
        step.op === 'if'
          ? [
              ...((step.params.then as PipelineStep[] | undefined) || []),
              ...((step.params.else as PipelineStep[] | undefined) || []),
            ]
          : (step.params.pipeline as PipelineStep[] | undefined) || [];
      assertWisdomReconcileSteps(nested);
      continue;
    }
    if (!RECONCILE_ALLOWED_OPS.has(step.op)) {
      throw new Error(
        `[RECONCILE_SCOPE_VIOLATION] reconcile cannot execute non-knowledge op: ${step.type}:${step.op}`
      );
    }
  }
}

const { buildRetryOptions } = defineActuatorPipelineBase({
  manifestPath: pathResolver.rootResolve('libs/actuators/wisdom-actuator/manifest.json'),
  retryDefaults: DEFAULT_WISDOM_RETRY,
  retryFallbackCategories: ['resource_unavailable', 'timeout'],
});

export async function runWithOperationRetry<T>(op: string, task: () => Promise<T>): Promise<T> {
  const idempotency = getWisdomOperationSpec(op)?.idempotency;
  const state = operationRetryState.getStore();
  const attempt = async () => {
    if (state) state.set(op, (state.get(op) || 0) + 1);
    return task();
  };
  if (idempotency !== 'read' && idempotency !== 'idempotent_write') return attempt();
  return retry(attempt, buildRetryOptions());
}

function withRetryAttempts(receipt: WisdomReceipt, op: string, before: number): WisdomReceipt {
  const state = operationRetryState.getStore();
  const attempts = Math.max(1, (state?.get(op) || 0) - before);
  return receipt.retry ? { ...receipt, retry: { ...receipt.retry, attempts } } : receipt;
}

function failureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.match(/^\[([^\]]+)\]/)?.[1] || 'OPERATION_FAILED';
}

function retryableCategory(category: string): boolean {
  return ['network', 'rate_limit', 'resource_unavailable', 'timeout'].includes(category);
}

function makeFailureReceipt(
  kind: 'capture' | 'transform' | 'apply',
  op: string,
  error: unknown,
  context: WisdomContext
): WisdomReceipt {
  const spec = getWisdomOperationSpec(op);
  const classification = classifyError(error);
  const message = error instanceof Error ? error.message : String(error);
  return makeWisdomReceipt({
    requestedOp: op,
    canonicalOp: spec?.canonical_op || op,
    executionKind: spec?.execution_kind || 'deterministic',
    status: 'failed',
    error: {
      code: failureCode(error),
      message,
      retryable: retryableCategory(classification.category),
    },
    compatibility:
      spec?.deprecated || spec?.forward_to
        ? {
            ...(spec.forward_to ? { compatibility_alias: `wisdom:${op}` } : {}),
            ...(spec.deprecated ? { deprecated_alias: op } : {}),
            ...(spec.forward_to
              ? { forwarded_to: `${spec.forward_to.actuator}:${spec.forward_to.op}` }
              : {}),
            deprecated: true,
          }
        : undefined,
    securityScope:
      context.security_scope && typeof context.security_scope === 'object'
        ? (context.security_scope as WisdomReceipt['security_scope'])
        : undefined,
    retry: {
      attempts: 1,
      idempotency_class: spec?.idempotency || 'non_idempotent',
      automatic_retry: spec?.idempotency === 'read' || spec?.idempotency === 'idempotent_write',
    },
    traceSummary: {
      owner: spec?.owner || 'wisdom',
      step_kind: kind,
      forwarded: Boolean(spec?.forward_to),
      error_category: classification.category,
    },
  });
}

export interface PipelineStep {
  type: 'capture' | 'transform' | 'apply' | 'control';
  op: string;
  params: Record<string, unknown>;
}

export interface WisdomDirectAction {
  action:
    | 'knowledge_search'
    | 'knowledge_read'
    | 'history_search'
    | 'knowledge_inject'
    | 'knowledge_export'
    | 'knowledge_import';
  params: Record<string, unknown>;
}

export interface WisdomAction {
  action: 'pipeline' | 'reconcile' | WisdomDirectAction['action'];
  params?: Record<string, unknown>;
  steps?: PipelineStep[];
  strategy_path?: string;
  context?: WisdomContext;
  options?: {
    max_steps?: number;
    timeout_ms?: number;
    compatibility_mode?: boolean;
  };
}

export async function handleAction(input: WisdomAction) {
  validateWisdomRequest(input);
  if (input.action === 'reconcile') {
    ensureDefaultOpPreflight();
    const preflight = await runOpPreflight({
      op: 'wisdom:reconcile',
      params: {
        ...(input.strategy_path ? { strategy_path: input.strategy_path } : {}),
        ...(input.options ? { options: input.options } : {}),
      },
      context: input.context,
      source: 'actuator',
    });
    if (preflight.decision !== 'allow') {
      throw new Error(
        `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || 'Operation wisdom:reconcile was not admitted.'}`
      );
    }
    const strategyPath =
      typeof preflight.input.strategy_path === 'string'
        ? preflight.input.strategy_path
        : input.strategy_path;
    const options =
      preflight.input.options && typeof preflight.input.options === 'object'
        ? (preflight.input.options as WisdomAction['options'])
        : input.options;
    return await performReconcile({ ...input, strategy_path: strategyPath, options });
  }
  if (input.action === 'pipeline') {
    return await executePipeline(input.steps || [], input.context || {}, input.options);
  }
  const spec = getWisdomOperationSpec(input.action);
  if (!spec)
    throw (
      buildRetiredActuatorOpError('wisdom', String(input.action)) ??
      new Error(`[UNKNOWN_OP] Unknown direct wisdom action: ${input.action}`)
    );
  return await executePipeline(
    [{ type: spec.kind, op: input.action, params: input.params || {} }],
    input.context || {},
    input.options
  );
}

// AR-01 Task 2: hand-rolled loop replaced by the canonical engine
// (runAdfActuatorPipeline). Nested control failures now propagate instead of being
// silently absorbed (AR-06 no-silent-failure).
export async function executePipeline(
  steps: PipelineStep[],
  initialCtx: WisdomContext = {},
  options: WisdomAction['options'] = {}
) {
  const MAX_STEPS = options.max_steps || DEFAULT_MAX_PIPELINE_STEPS;
  const TIMEOUT = options.timeout_ms || DEFAULT_PIPELINE_TIMEOUT_MS;
  const contextPath =
    typeof initialCtx.context_path === 'string' ? initialCtx.context_path : undefined;
  const contextFilePath = contextPath
    ? assertSafeRepositoryPath(pathResolver.rootResolve(contextPath), { allowMissingLeaf: true })
    : undefined;

  let ctx: WisdomContext = { ...initialCtx, today: nowIso().split('T')[0] };
  const receipts: WisdomReceipt[] = [];
  const dispatcher = createWisdomDispatcher(
    {
      capture: (op, params, currentCtx) =>
        opCapture(op, params, currentCtx, options.compatibility_mode),
      transform: (op, params, currentCtx) =>
        opTransform(op, params, currentCtx, options.compatibility_mode),
      apply: (op, params, currentCtx) =>
        opApply(op, params, currentCtx, options.compatibility_mode),
    },
    {
      fallback: async (_kind, op, params, currentCtx) => {
        const decision = await dispatchWisdomOperation(op, params, currentCtx, {
          compatibilityMode: options.compatibility_mode,
        });
        if (!decision.handled)
          throw (
            buildRetiredActuatorOpError('wisdom', op) ??
            new Error(`[UNKNOWN_OP] Unknown wisdom operation: ${op}`)
          );
        return decision.ctx;
      },
    }
  );

  if (contextFilePath && safeExistsSync(contextFilePath)) {
    const saved = await retry(async () => {
      const parsed = parseWisdomJsonObject(
        readWisdomJsonAtPath(contextFilePath, 'wisdom pipeline context')
      );
      if (!parsed) {
        throw new Error(`[WISDOM_CONTEXT_SHAPE_INVALID] expected an object: ${contextFilePath}`);
      }
      return parsed;
    }, buildRetryOptions());
    ctx = { ...ctx, ...saved };
  }

  const result = await operationRetryState.run(new Map<string, number>(), async () => {
    return await runAdfActuatorPipeline({
      actuatorId: 'wisdom',
      steps,
      context: ctx,
      options: { maxSteps: MAX_STEPS, timeoutMs: TIMEOUT },
      handlers: {
        capture: async (op, params, currentCtx) => {
          const before = operationRetryState.getStore()?.get(op) || 0;
          try {
            const result = await dispatcher.dispatch('capture', op, params, currentCtx);
            receipts.push(withRetryAttempts(result.receipt, op, before));
            return result.context;
          } catch (error) {
            receipts.push(makeFailureReceipt('capture', op, error, currentCtx));
            throw error;
          }
        },
        transform: async (op, params, currentCtx) => {
          const before = operationRetryState.getStore()?.get(op) || 0;
          try {
            const result = await dispatcher.dispatch('transform', op, params, currentCtx);
            receipts.push(withRetryAttempts(result.receipt, op, before));
            return result.context;
          } catch (error) {
            receipts.push(makeFailureReceipt('transform', op, error, currentCtx));
            throw error;
          }
        },
        apply: async (op, params, currentCtx) => {
          const before = operationRetryState.getStore()?.get(op) || 0;
          try {
            const result = await dispatcher.dispatch('apply', op, params, currentCtx);
            receipts.push(withRetryAttempts(result.receipt, op, before));
            return result.context;
          } catch (error) {
            receipts.push(makeFailureReceipt('apply', op, error, currentCtx));
            throw error;
          }
        },
        control: opControl,
      },
    });
  });
  ctx = result.context;

  if (contextFilePath) {
    await retry(async () => {
      safeWriteFile(contextFilePath, JSON.stringify(ctx, null, 2));
      return undefined;
    }, buildRetryOptions());
  }

  return { ...result, receipts };
}

async function opControl(
  op: string,
  params: unknown,
  ctx: WisdomContext,
  runSteps: (steps: AdfStep[], seedCtx?: WisdomContext) => Promise<AdfRunResult<WisdomContext>>,
  _resolve: (value: unknown) => unknown
): Promise<WisdomContext> {
  if (!isRecord(params)) {
    throw new Error(`[INVALID_PARAMS] ${op} control params must be an object`);
  }
  const runNested = async (steps: unknown, seedCtx: WisdomContext) => {
    const nestedSteps = asAdfSteps(steps, op);
    const res = await runSteps(nestedSteps, seedCtx);
    if (res.status === 'failed') {
      throw new Error(
        res.results.find((entry) => entry.status === 'failed')?.error || 'nested pipeline failed'
      );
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
      const maxIter =
        typeof params.max_iterations === 'number' && params.max_iterations >= 0
          ? params.max_iterations
          : 100;
      while (evaluateCondition(params.condition, ctx) && iterations < maxIter) {
        ctx = await runNested(params.pipeline, ctx);
        iterations++;
      }
      return ctx;
    },
  };
  const handler = handlers[op];
  if (!handler)
    throw buildRetiredActuatorOpError('wisdom', op) ?? new Error(`[UNKNOWN_OP] Unknown op: ${op}`);
  return handler();
}

function asAdfSteps(value: unknown, op: string): AdfStep[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (step): step is AdfStep =>
        isRecord(step) &&
        typeof step.op === 'string' &&
        (step.type === 'capture' ||
          step.type === 'transform' ||
          step.type === 'apply' ||
          step.type === 'control')
    )
  ) {
    throw new Error(`[INVALID_PARAMS] ${op} control requires an array of ADF steps`);
  }
  return value;
}

async function opCapture(
  op: string,
  params: any,
  ctx: any,
  _compatibilityMode = false
): Promise<WisdomContext | undefined> {
  const forwarded = await forwardWisdomBoundaryOperation(op, params, ctx, {
    compatibilityMode: _compatibilityMode,
    defaultExportKey: 'last_capture',
  });
  if (forwarded) return forwarded;

  const handlers: Record<string, () => Promise<any>> = {
    history_search: async () => {
      if (params.refresh_public_index === true) {
        rebuildPublicHistorySearchIndexFromLocalSources();
      }
      const query = params.query === undefined ? '' : resolveVars(params.query, ctx);
      const sessionId =
        params.session_id === undefined ? undefined : resolveVars(params.session_id, ctx);
      const report = searchHistory({
        query: String(query || ''),
        mode: params.mode,
        sessionId: sessionId ? String(sessionId) : undefined,
        // This op is intentionally bound to the shared public index. A
        // tier-specific collector must expose a separate governed entrypoint.
        tiers: ['public'],
        maxResults: params.max_results,
        includeScheduled: params.include_scheduled,
        includeSubagent: false,
      });
      return { ...ctx, [params.export_as || 'history_search_results']: report };
    },
    knowledge_search: async () => {
      assertKnowledgeSearchMode(params);
      const { buildScopedIndex, queryKnowledgeHybrid, queryKnowledgeByConcept, DEFAULT_SCOPE } =
        await import('@agent/core/knowledge-index');
      const securityScope =
        ctx.security_scope && typeof ctx.security_scope === 'object'
          ? (ctx.security_scope as Record<string, unknown>)
          : undefined;
      const requestedTier = params.tier ? normalizeKnowledgeTier(params.tier) : undefined;
      const allowedTiers = Array.isArray(securityScope?.read_tiers)
        ? securityScope.read_tiers.filter((tier): tier is 'personal' | 'confidential' | 'public' =>
            KNOWLEDGE_TIER_PATTERN.test(String(tier))
          )
        : requestedTier
          ? [requestedTier]
          : DEFAULT_SCOPE.tiers;
      if (requestedTier && !allowedTiers.includes(requestedTier)) {
        throw new Error(
          `[KNOWLEDGE_SCOPE_VIOLATION] requested tier ${requestedTier} is outside the read scope`
        );
      }
      const about = params.about === undefined ? undefined : String(resolveVars(params.about, ctx));
      if (about !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(about)) {
        throw new Error(
          '[INVALID_PARAMS] params.about must be a registered product concept ID, such as approval-request'
        );
      }
      const selectedTiers = requestedTier ? [requestedTier] : allowedTiers;
      const readTiers =
        about === undefined ? selectedTiers : selectedTiers.filter((tier) => tier !== 'personal');
      if (about !== undefined && !readTiers.length && selectedTiers.includes('personal')) {
        throw new Error(
          '[INVALID_PARAMS] concept lookup supports public and confidential tiers. Use params.query for personal knowledge'
        );
      }
      if (
        readTiers.some((tier) => tier !== 'public') &&
        !(securityScope?.tenant_slug || securityScope?.tenant_id)
      ) {
        throw new Error(
          '[KNOWLEDGE_SCOPE_REQUIRED] tenant_slug is required for non-public knowledge search'
        );
      }
      // Knowledge directories are named by slug; tenant_id is only an alias.
      const tenantKey = String(
        securityScope?.tenant_slug || securityScope?.tenant_id || ctx.tenant_id || ''
      ).trim();
      const optionalId = (key: string) => {
        const value = String(securityScope?.[key] || '').trim();
        return value ? { [key]: value } : {};
      };
      // Pass the participant's containment chain so the confidential scan
      // covers its own organization/project/mission path, never siblings.
      const scopeContext =
        tenantKey &&
        (readTiers.includes('confidential') ||
          (readTiers.includes('personal') && allowedTiers.includes('confidential')))
          ? {
              tier: 'confidential' as const,
              tenant_slug: tenantKey,
              ...optionalId('organization_id'),
              ...optionalId('project_id'),
              ...optionalId('mission_id'),
              ...optionalId('task_id'),
              ...optionalId('session_id'),
            }
          : undefined;
      const scope = {
        tiers: readTiers,
        ...(tenantKey && readTiers.some((tier) => tier !== 'public')
          ? { customerId: tenantKey }
          : {}),
        ...(scopeContext ? { scopeContext } : {}),
      };
      const scopeKey = JSON.stringify(scope);
      const index =
        about !== undefined
          ? await buildScopedIndex(scope, undefined, { linkedCardsOnly: true })
          : ctx._knowledgeIndex && ctx._knowledgeIndexScopeKey === scopeKey
            ? ctx._knowledgeIndex
            : await buildScopedIndex(scope);
      const query = String(resolveVars(params.query ?? '', ctx));
      const queryOptions = {
        maxResults: Number(params.limit || params.max_results || 5),
        scope:
          securityScope?.mission_id || securityScope?.project_id
            ? String(securityScope.mission_id || securityScope.project_id)
            : undefined,
      };
      const results =
        about === undefined
          ? await queryKnowledgeHybrid(index, query, queryOptions)
          : queryKnowledgeByConcept(
              index,
              { kind: 'product', id: about },
              { ...queryOptions, scopeContext }
            );
      const normalized = results.map((entry) => ({
        source_ref: entry.source,
        tier: entry.tier || 'public',
        scope: {
          ...(securityScope?.tenant_id ? { tenant_id: securityScope.tenant_id } : {}),
          ...(securityScope?.project_id ? { project_id: securityScope.project_id } : {}),
          ...(securityScope?.mission_id ? { mission_id: securityScope.mission_id } : {}),
        },
        title: entry.topic,
        tags: entry.tags || [],
        score: entry.confidence,
        retrieval_reason:
          about !== undefined
            ? 'scoped direct concept lookup'
            : entry.embeddingBackend
              ? 'scoped hybrid lexical-semantic retrieval'
              : 'scoped lexical retrieval fallback',
        provenance: {
          source_ref: entry.source,
          matched_chunk_index: entry.matchedChunkIndex,
          embedding_backend: entry.embeddingBackend,
          doc_authority: entry.doc_authority,
          knowledge_scope: entry.scope,
        },
        hint: entry.hint,
      }));
      return {
        ...ctx,
        ...(about === undefined
          ? { _knowledgeIndex: index, _knowledgeIndexScopeKey: scopeKey }
          : {}),
        [params.export_as || 'found_knowledge']: normalized,
      };
    },
    knowledge_read: async () => {
      const rawPath = params.path ?? params.skill_path;
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new Error('[INVALID_PARAMS] knowledge_read requires params.path');
      }
      const securityScope =
        ctx.security_scope && typeof ctx.security_scope === 'object'
          ? (ctx.security_scope as Record<string, unknown>)
          : undefined;
      const missionId =
        typeof securityScope?.mission_id === 'string' ? securityScope.mission_id.trim() : '';
      if (!missionId) {
        throw new Error('[KNOWLEDGE_READ_SCOPE_REQUIRED] security_scope.mission_id is required');
      }
      const readTiers = Array.isArray(securityScope?.read_tiers)
        ? securityScope.read_tiers.filter((tier): tier is TierLevel =>
            KNOWLEDGE_TIER_PATTERN.test(String(tier))
          )
        : [];
      const tier: TierLevel = readTiers.includes('personal')
        ? 'personal'
        : readTiers.includes('confidential')
          ? 'confidential'
          : 'public';
      const scope: ScopeContext = {
        tier,
        mission_id: missionId,
        ...(typeof securityScope?.tenant_slug === 'string'
          ? { tenant_slug: securityScope.tenant_slug }
          : typeof securityScope?.tenant_id === 'string'
            ? { tenant_slug: securityScope.tenant_id }
            : {}),
        ...(typeof securityScope?.organization_id === 'string'
          ? { organization_id: securityScope.organization_id }
          : {}),
        ...(typeof securityScope?.project_id === 'string'
          ? { project_id: securityScope.project_id }
          : {}),
        ...(typeof securityScope?.task_id === 'string' ? { task_id: securityScope.task_id } : {}),
      };
      const descriptor = loadSkillResourceDescriptor(String(resolveVars(rawPath, ctx)), undefined, {
        trustResolved: ctx.trust_resolved === true,
      });
      const repoRelative = path.relative(pathResolver.rootResolve(''), descriptor.path);
      const isInsideRepo = repoRelative !== '..' && !repoRelative.startsWith(`..${path.sep}`);
      const normalizedResourcePath = repoRelative.replaceAll(path.sep, '/');
      const isGovernedSkillRoot =
        normalizedResourcePath.startsWith('plugins/') ||
        normalizedResourcePath.startsWith('skills/');
      if (!isInsideRepo || !isGovernedSkillRoot) {
        throw new Error(`[KNOWLEDGE_READ_RESOURCE_SCOPE] ${descriptor.path}`);
      }
      if (descriptor.provenance.trust === 'untrusted') {
        throw new Error(`[KNOWLEDGE_READ_UNTRUSTED_RESOURCE] ${descriptor.path}`);
      }
      // The prompt-visibility record belongs to the existing mission wherever
      // it lives (read_tiers describe the reader, not the mission); an unknown
      // mission fails closed instead of landing in a tier guessed from them.
      const missionPath = resolveMissionDir(missionId);
      const result = readSkillResourceForModel(descriptor, {
        missionPath,
        missionId,
        ...(typeof securityScope?.task_id === 'string' ? { taskId: securityScope.task_id } : {}),
        ...(typeof ctx.context_pack_id === 'string' ? { contextPackId: ctx.context_pack_id } : {}),
        scope,
        trustResolved: ctx.trust_resolved === true,
      });
      const exportAs = String(params.export_as || 'knowledge_read');
      const visibleReceipt = {
        ...result.promptVisibilityRecord,
        knowledge_refs: result.promptVisibilityRecord.knowledge_refs.map((ref) =>
          pathResolver.toRepoRelative(ref)
        ),
      };
      const visibleProvenance = {
        ...descriptor.provenance,
        base_dir: pathResolver.toRepoRelative(descriptor.provenance.base_dir),
      };
      return {
        ...ctx,
        [exportAs]: result.body,
        [`${exportAs}_receipt`]: visibleReceipt,
        [`${exportAs}_provenance`]: visibleProvenance,
      };
    },
    query: async () => {
      const { buildScopedIndex, queryKnowledgeHybrid, DEFAULT_SCOPE } =
        await import('@agent/core/knowledge-index');
      const scope = ctx._knowledge_scope ?? DEFAULT_SCOPE;
      const scopeKey = JSON.stringify(scope);
      if (!ctx._knowledgeIndex || ctx._knowledgeIndexScopeKey !== scopeKey) {
        ctx._knowledgeIndex = await buildScopedIndex(scope);
        ctx._knowledgeIndexScopeKey = scopeKey;
      }
      const hints = await queryKnowledgeHybrid(
        ctx._knowledgeIndex,
        resolveVars(params.topic, ctx),
        {
          actuator: params.actuator,
          op: params.op,
          maxResults: params.max_results || 5,
        }
      );
      ctx = { ...ctx, [params.export_as || 'last_hints']: hints };
      return ctx;
    },
  };
  const handler = handlers[op];
  if (!handler) return undefined;
  return handler();
}

async function opTransform(
  op: string,
  params: any,
  ctx: any,
  compatibilityMode = false
): Promise<WisdomContext> {
  const handlers: Record<string, () => Promise<any>> = {
    regex_extract: async () => {
      const input = String(ctx[params.from || 'last_capture'] || '');
      const regex = new RegExp(params.pattern, params.count_all ? 'gm' : 'm');
      if (params.count_all) {
        return { ...ctx, [params.export_as]: (input.match(regex) || []).length };
      }
      const match = input.match(regex);
      return { ...ctx, [params.export_as]: match ? match[1] || match[0] : null };
    },
    regex_replace: async () => {
      const input = String(ctx[params.from || 'last_capture'] || '');
      return {
        ...ctx,
        [params.export_as || 'last_transform']: input.replace(
          new RegExp(params.pattern, 'g'),
          resolveVars(params.template, ctx)
        ),
      };
    },
    yaml_update: async () => {
      const content = String(ctx[params.from || 'last_capture'] || '');
      const fmMatch = content.match(/^---\n([\s\S]*?)\n---/m);
      if (!fmMatch) return ctx;
      const fm = parseWisdomJsonObject(yaml.load(fmMatch[1]));
      const field = typeof params.field === 'string' ? params.field.trim() : '';
      if (!fm || !field || ['__proto__', 'constructor', 'prototype'].includes(field)) {
        throw new Error('[WISDOM_YAML_SHAPE_INVALID] frontmatter must be a safe object');
      }
      fm[field] = resolveVars(params.value, ctx);
      const newFm = yaml.dump(fm, { lineWidth: -1 }).trim();
      return {
        ...ctx,
        [params.export_as || 'last_transform']: content.replace(
          /^---\n[\s\S]*?\n---/m,
          `---\n${newFm}\n---`
        ),
      };
    },
    json_query: async () => {
      const data = ctx[params.from || 'last_capture_data'];
      const result = getPathValue(data, params.path);
      return { ...ctx, [params.export_as]: result };
    },
    array_count: async () => {
      const list = ctx[params.from] || [];
      const count = list.filter((item: any) => {
        return !params.where || Object.entries(params.where).every(([k, v]) => item[k] === v);
      }).length;
      return { ...ctx, [params.export_as]: count };
    },
  };
  const handler = handlers[op];
  if (!handler) return undefined;
  return handler();
}

async function opApply(
  op: string,
  params: any,
  ctx: any,
  compatibilityMode = false
): Promise<WisdomContext | undefined> {
  const forwarded = await forwardWisdomBoundaryOperation(op, params, ctx, {
    compatibilityMode,
    defaultExportKey: 'last_apply_result',
  });
  if (forwarded) return forwarded;

  const handlers: Record<string, () => Promise<any>> = {
    ontology_candidate_extract: async () => {
      const { runIngestedOntologyCandidateExtraction } =
        await import('./reasoning/reasoning-ops.js');
      const assetId = resolveVars(params.asset_id, ctx);
      const version = resolveVars(params.version, ctx);
      if (
        typeof assetId !== 'string' ||
        !/^ing-[a-f0-9]{16}$/u.test(assetId) ||
        (typeof version !== 'string' && typeof version !== 'number') ||
        !/^[1-9][0-9]*$/u.test(String(version)) ||
        !Number.isSafeInteger(Number(version))
      ) {
        throw new Error(
          '[INVALID_PARAMS] ontology_candidate_extract requires an asset ID and positive version'
        );
      }
      const result = await runIngestedOntologyCandidateExtraction({
        assetId,
        version: Number(version),
      });
      return { ...ctx, [params.export_as || 'ontology_candidate']: result };
    },

    knowledge_inject: async () => {
      await runWithOperationRetry('knowledge_inject', async () => {
        const kPath = resolveVars(params.knowledge_path, ctx);
        const missionId = resolveVars(params.mission_id, ctx);
        const missionPath = (pathResolver as any).findMissionPath(missionId);
        if (!missionPath) throw new Error(`Mission ${missionId} not found.`);

        const safeMissionPath = assertSafeRepositoryPath(missionPath);
        const sourcePath = assertSafeRepositoryPath(pathResolver.knowledge(kPath), {
          allowMissingLeaf: true,
        });
        const fileName = path.basename(sourcePath);
        const targetPath = assertSafeRepositoryPath(
          path.join(safeMissionPath, `evidence/injected_${fileName}`),
          { allowMissingLeaf: true }
        );

        if (safeExistsSync(sourcePath)) {
          const data = safeReadFile(sourcePath, { encoding: 'utf8' }) as string;
          safeWriteFile(targetPath, data);
          logger.success(`💉 [Wisdom] Injected knowledge ${kPath} into mission ${missionId}`);
        } else {
          throw new Error(`Knowledge source not found: ${sourcePath}`);
        }
      });
    },
    log: async () => {
      logger.info(`[WISDOM_LOG] ${resolveVars(params.message || 'Action completed', ctx)}`);
    },
    knowledge_export: async () => {
      await runWithOperationRetry('knowledge_export', async () => {
        const sourceFile = assertSafeRepositoryPath(
          pathResolver.knowledge(resolveVars(params.path, ctx)),
          { allowMissingLeaf: true }
        );
        if (!safeExistsSync(sourceFile))
          throw new Error(`Knowledge source not found: ${sourceFile}`);

        const securityScope =
          ctx.security_scope && typeof ctx.security_scope === 'object'
            ? (ctx.security_scope as Record<string, unknown>)
            : undefined;
        const executionTenantId = String(
          securityScope?.tenant_id || ctx.tenant_id || ctx.execution_context?.tenant_id || ''
        ).trim();
        if (!executionTenantId) {
          throw new Error('[KNOWLEDGE_ORIGIN_SCOPE_REQUIRED] export tenant scope is required');
        }
        const requestedOriginTenantId = String(params.origin_tenant_id || '').trim();
        if (
          requestedOriginTenantId &&
          executionTenantId &&
          requestedOriginTenantId !== executionTenantId
        ) {
          throw new Error(
            `[KNOWLEDGE_ORIGIN_SCOPE_MISMATCH] export origin tenant ${requestedOriginTenantId} does not match execution tenant ${executionTenantId}`
          );
        }
        const executionProjectId = String(
          securityScope?.project_id || ctx.project_id || ctx.execution_context?.project_id || ''
        ).trim();
        const requestedOriginProjectId = String(params.origin_project_id || '').trim();
        if (
          requestedOriginProjectId &&
          executionProjectId &&
          requestedOriginProjectId !== executionProjectId
        ) {
          throw new Error(
            `[KNOWLEDGE_ORIGIN_SCOPE_MISMATCH] export origin project ${requestedOriginProjectId} does not match execution project ${executionProjectId}`
          );
        }
        const executionAgentId = String(
          ctx.agent_id || ctx.execution_context?.agent_id || ''
        ).trim();
        if (!executionAgentId) {
          throw new Error('[KNOWLEDGE_ORIGIN_IDENTITY_REQUIRED] export agent identity is required');
        }
        const requestedOriginAgentId = String(params.origin_agent_id || '').trim();
        if (requestedOriginAgentId && requestedOriginAgentId !== executionAgentId) {
          throw new Error(
            `[KNOWLEDGE_ORIGIN_IDENTITY_MISMATCH] export origin agent ${requestedOriginAgentId} does not match execution agent ${executionAgentId}`
          );
        }
        const agentId = normalizeKnowledgePackageAgentId(executionAgentId);
        const originTenantId = executionTenantId;
        const sourceTier = normalizeKnowledgeTier(
          params.source_tier || ctx.knowledge_tier || 'confidential'
        );
        const rawData = safeReadFile(sourceFile, { encoding: 'utf8' }) as string;
        const { createHash } = await import('node:crypto');
        const hash = createHash('sha256').update(rawData).digest('hex');
        const packageId = String(params.package_id || `KKP-${hash.slice(0, 16)}`);
        // DA-05: when the exported file was landed by the ingest ceremony,
        // its frontmatter provenance keys resolve to an asset-ledger record —
        // the asset:{id}@v{n} ref joins provenance[] so the KKP and the
        // information-asset ledger stay connected across tenant migration.
        const ingestAssetRef = await resolveIngestAssetProvenance({
          tenantSlug: originTenantId,
          rawData,
        });
        const kkp = createKnowledgePackage({
          packageId,
          originAgentId: agentId,
          originTenantId,
          originProjectId: requestedOriginProjectId || executionProjectId || undefined,
          sourceTier,
          requestedTargetTier: normalizeKnowledgeTier(
            params.requested_target_tier || params.visibility || sourceTier
          ),
          contentHash: hash,
          createdAt: nowIso(),
          provenance: [resolveVars(params.path, ctx), ...(ingestAssetRef ? [ingestAssetRef] : [])],
          contentPath: resolveVars(params.path, ctx),
          rawData,
        });

        const outPath = assertSafeRepositoryPath(
          pathResolver.rootResolve(
            resolveVars(
              params.output_path ||
                pathResolver.sharedExports(`wisdom/${kkp.metadata.package_id}.kkp`),
              ctx
            )
          ),
          { allowMissingLeaf: true }
        );
        safeWriteFile(outPath, JSON.stringify(kkp, null, 2));
        logger.success(`📦 [Wisdom] Knowledge exported to ${outPath}`);
      });
    },
    knowledge_import: async () => {
      await runWithOperationRetry('knowledge_import', async () => {
        const packageSource = params.package_path || params.source_path;
        const pkgPath = assertSafeRepositoryPath(
          pathResolver.rootResolve(resolveVars(packageSource, ctx)),
          { allowMissingLeaf: true }
        );
        if (!safeExistsSync(pkgPath)) throw new Error(`Package not found: ${pkgPath}`);

        const targetTier = normalizeKnowledgeTier(params.tier);
        const rawPackage: unknown = readWisdomJsonAtPath(pkgPath, 'wisdom knowledge package');
        if (
          rawPackage &&
          typeof rawPackage === 'object' &&
          'metadata' in rawPackage &&
          rawPackage.metadata &&
          typeof rawPackage.metadata === 'object' &&
          'origin_agent_id' in rawPackage.metadata
        ) {
          normalizeKnowledgePackageAgentId(rawPackage.metadata.origin_agent_id);
        }
        const pkg = assertKnowledgePackage(rawPackage);
        const { createHash: vHash } = await import('node:crypto');
        const rawData = pkg.content.raw_data;
        const actualHash = vHash('sha256').update(rawData).digest('hex');
        const expectedHash = pkg.metadata.content_hash;

        if (actualHash !== expectedHash) {
          throw new Error(
            `CRITICAL: Knowledge Package integrity check failed. Expected: ${expectedHash}, Got: ${actualHash}`
          );
        }

        assertKnowledgePackageTrusted(pkg);
        const securityScope =
          ctx.security_scope && typeof ctx.security_scope === 'object'
            ? (ctx.security_scope as Record<string, unknown>)
            : undefined;
        assertKnowledgePackageOriginScope(pkg, {
          tenantId: securityScope?.tenant_id || ctx.tenant_id || ctx.execution_context?.tenant_id,
          projectId:
            securityScope?.project_id || ctx.project_id || ctx.execution_context?.project_id,
        });
        if (pkg.metadata.requested_target_tier !== targetTier) {
          throw new Error(
            `[KNOWLEDGE_TIER_MISMATCH] package requests ${pkg.metadata.requested_target_tier}, import requested ${targetTier}`
          );
        }

        const originAgentId = pkg.metadata.origin_agent_id;
        const sourceTier = pkg.metadata.source_tier;
        if (
          KNOWLEDGE_TIER_RANK[targetTier] < KNOWLEDGE_TIER_RANK[sourceTier] &&
          !params.promotion_approval_id
        ) {
          throw new Error(
            '[KNOWLEDGE_PROMOTION_APPROVAL_REQUIRED] promotion approval is required for public import'
          );
        }
        const importDir = assertSafeRepositoryPath(
          pathResolver.knowledge(`${targetTier}/external/${originAgentId}`),
          { allowMissingLeaf: true }
        );
        if (!safeExistsSync(importDir)) safeMkdir(importDir, { recursive: true });

        const targetFile = assertSafeRepositoryPath(
          path.join(importDir, path.basename(pkg.content.path)),
          { allowMissingLeaf: true }
        );
        safeWriteFile(targetFile, rawData);

        logger.success(`📥 [Wisdom] Imported knowledge from ${originAgentId} to ${targetFile}`);
      });
    },
  };
  const handler = handlers[op];
  if (!handler) return undefined;
  return handler();
}

export async function performReconcile(input: WisdomAction) {
  const strategyPath = assertSafeRepositoryPath(
    pathResolver.knowledge(input.strategy_path || 'governance/wisdom-reconcile-strategy.json'),
    { allowMissingLeaf: true }
  );
  if (!safeExistsSync(strategyPath)) throw new Error(`Strategy not found: ${strategyPath}`);
  const rawConfig: unknown = await retry(
    async () => readWisdomJsonAtPath(strategyPath, 'wisdom reconcile strategy'),
    buildRetryOptions()
  );
  const config = parseWisdomReconcileStrategy(rawConfig);
  if (!config) {
    throw new Error(`[WISDOM_RECONCILE_STRATEGY_INVALID] ${strategyPath}`);
  }
  for (const strategy of config.strategies) {
    if (strategy.for_each) {
      if (!RECONCILE_ALLOWED_OPS.has(strategy.for_each.op)) {
        throw new Error(
          `[RECONCILE_SCOPE_VIOLATION] reconcile cannot collect with op: ${strategy.for_each.op}`
        );
      }
      assertWisdomReconcileSteps(strategy.pipeline);
      const listCtx = await opCapture(strategy.for_each.op, strategy.for_each.params, {});
      const exportKey = String(strategy.for_each.params.export_as || '');
      const listValue = listCtx[exportKey];
      const list = Array.isArray(listValue) ? listValue : [];
      for (const item of list) {
        await executePipeline(strategy.pipeline, { ...strategy.params, item }, input.options);
      }
    } else {
      assertWisdomReconcileSteps(strategy.pipeline);
      await executePipeline(strategy.pipeline, strategy.params || {}, input.options);
    }
  }
  return { status: 'reconciled' };
}
