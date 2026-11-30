import { credentialExecutionIdentity } from '@agent/core/foundation/credential-binding';
import { withPersonalServiceCredentialUse } from '@agent/core/secret/personal-service-credential-broker';
import { runInformationAssetWork } from './information-asset-work.js';
import {
  appendJsonLine,
  defineCatalog,
  getRegisteredEnv,
  getRegisteredEnvText,
  isRecord,
  readJsonIfPresent,
  type GovernedCatalog,
} from '@agent/core/foundation';
import { logger } from '@agent/core/core';
import {
  safeExec,
  safeWriteFile,
  safeExistsSync,
  safeMkdir,
  safeOpenAppendFile,
  assertSafeRepositoryPath,
} from '@agent/core/secure-io';
import { retry, getRetryDefaults } from '@agent/core/async-utils';
import { runtimeSupervisor } from '@agent/core/tool/runtime-supervisor';
import { spawnManagedProcess, stopManagedProcess } from '@agent/core/managed-process';
import { derivePipelineStatus } from '@agent/core/pipeline/pipeline-contract';
import { resolveServiceBinding } from '@agent/core/service/service-binding';
import { authorizeTenantServiceBinding } from './service-actuator-tenant-binding.js';
import * as pathResolver from '@agent/core/path-resolver';
import { stripAuthorityEnvOverrides } from '@agent/core/authority';
import {
  executeServicePreset,
  executeMcp,
  type McpApprovalContinuation,
} from '@agent/core/service/service-engine';
import { ServiceEffectOutcomeUnknownError } from '@agent/core/service/service-engine-helpers';
import { issueTenantServiceEngineAdmission } from '@agent/core/service/service-engine-admission';
import {
  beginServiceOAuth,
  exchangeServiceOAuthCode,
  refreshServiceOAuthToken,
} from '@agent/core/oauth-broker';
import { validateServiceAuth } from '@agent/core/service/service-validator';

import { loadServiceEndpointsCatalog } from '@agent/core/service/service-endpoint-registry';
import { getServicePresetRecord } from '@agent/core/service/service-preset-registry';

import { withEgressPayloadContext, type EgressPayloadContext } from '@agent/core/egress-policy';
import {
  describeServiceHarness,
  planServiceOperation,
  verifyServiceOperationResult,
  createServiceExecutionReceipt,
  persistServiceExecutionReceipt,
  type ServiceExecutionReceipt,
} from '@agent/core/service/service-harness';
import { recordServiceCall } from '@agent/core/service/service-recording-session';
import { sharedControlPlane } from '@agent/core/cloudflare-os-shared';
import { currentScopeEnvelope, runtimeScopeIdentity } from '@agent/core/scope-envelope';
import type {
  IntroductionMode,
  OsKnowledgeTier,
  ResourceScope,
} from '@agent/core/cloudflare-os-control-plane';
import {
  resolveTenantAlias,
  validateContextSecurityScope,
  type ContextSecurityScope,
} from '@agent/core/context-security-scope';
import { capabilityEntry } from '@agent/core/path-resolver';
import {
  parseServicePidRegistry,
  type ServicePidRegistry,
} from '@agent/core/service/service-pid-registry';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import { ensureDefaultOpPreflight } from '@agent/core/pipeline/op-preflight-defaults';
import {
  admitExternalOperation,
  assertExternalOperationCommit,
  operationInterfaceResolver,
  withExternalOperationAuthority,
  assertExternalOperationBatchResumable,
  recordExternalOperationOutcome,
  type ExternalOperation,
  type ExternalOperationAuthority,
} from '@agent/core/governance/external-operation';
import { secureFetch } from '@agent/core/network';
import { withExternalOperationOccurrence } from '@agent/core/governance/external-operation-occurrence';
import { defineActuatorPipelineBase } from '@agent/core/actuator/actuator-sdk';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  currentHumanExecutionAuthorization,
  hasHumanExecutionContext,
} from '@agent/core/governance/human-execution';
import {
  authorizeDelegatedExecution,
  currentDelegatedExecution,
  hasDelegatedExecutionContext,
  hasDelegatedOperationMapping,
  runDelegatedExecution,
  runtimeDelegatedTarget,
} from '@agent/core/governance/delegated-execution';

export interface ServiceAction {
  service_id: string;
  mode: 'API' | 'CLI' | 'SDK' | 'RECONCILE' | 'PRESET' | 'OAUTH' | 'MCP' | 'HARNESS';
  action: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  params: any;
  auth?: 'none' | 'secret-guard' | 'session';
  steps?: Array<{
    op: string;
    params: any;
    retry?: RetryPolicy;
  }>;
  context?: Record<string, any>;
}

export interface ServiceActionExecutionOptions {
  /** Trusted host-only bounded same-client approval continuation. */
  mcpApprovalContinuation?: McpApprovalContinuation;
  /** Trusted embedding boundary; never populated from params/context. */
  externalAuthority?: (input: ServiceAction) => ExternalOperationAuthority | undefined;
  /** Trusted caller-side presence signal for approval-gated service actions. */
  hasHuman?: boolean;
  /** Trusted caller-side resolver for an already-bound approval decision. */
  approvalGranted?: (input: ServiceAction) => boolean | Promise<boolean>;
}

export interface ServiceManifestEntry {
  path: string;
  description?: string;
  preset_path?: string;
  env?: Record<string, string>;
}

export type ServiceManifest = Record<string, ServiceManifestEntry>;

type RetryPolicy = {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  jitter?: boolean;
};

const SERVICE_ACTUATOR_MANIFEST_PATH = pathResolver.rootResolve(
  'libs/actuators/service-actuator/manifest.json'
);
const DEFAULT_PIPELINE_RETRY: Required<RetryPolicy> = getRetryDefaults('service-actuator:defaults');
const PID_FILE = pathResolver.shared('services-pids.json');
const STIMULI_PATH = pathResolver.resolve('presence/bridge/runtime/stimuli.jsonl');
const SERVICE_MANIFEST_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/service-manifest.schema.json'
);
const serviceManifestCatalogs = new Map<string, GovernedCatalog<ServiceManifest>>();
const controlPlane = () => sharedControlPlane();
const DANGEROUS_DYNAMIC_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function serviceManifestCatalogAtPath(manifestPath: string): GovernedCatalog<ServiceManifest> {
  const existing = serviceManifestCatalogs.get(manifestPath);
  if (existing) return existing;
  const catalog = defineCatalog<ServiceManifest>({
    id: 'service-manifest',
    path: manifestPath,
    schema: SERVICE_MANIFEST_SCHEMA_PATH,
  });
  serviceManifestCatalogs.set(manifestPath, catalog);
  return catalog;
}

function resolveServiceRepositoryPath(ref: string): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(ref), { allowMissingLeaf: true });
}

function isSafeServiceId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/u.test(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Service params/context/steps intentionally accept provider-specific fields.
 * Keep that dynamic contract, but never pass prototype-control keys through the
 * actuator boundary where they could be merged into runtime state.
 */
function hasSafeDynamicServiceTree(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(hasSafeDynamicServiceTree);
  if (!isRecord(value)) return true;
  return Object.entries(value).every(
    ([key, nested]) => !DANGEROUS_DYNAMIC_KEYS.has(key) && hasSafeDynamicServiceTree(nested)
  );
}

/** Validate a persisted service manifest before reconcile can start or stop services. */
export function parseServiceManifest(value: unknown): ServiceManifest | null {
  if (!isRecord(value)) return null;

  const manifest: ServiceManifest = {};
  for (const [serviceId, candidate] of Object.entries(value)) {
    if (!isSafeServiceId(serviceId) || !isRecord(candidate) || !nonEmptyString(candidate.path)) {
      return null;
    }
    if (candidate.description !== undefined && typeof candidate.description !== 'string') {
      return null;
    }
    if (candidate.preset_path !== undefined && !nonEmptyString(candidate.preset_path)) {
      return null;
    }

    let env: Record<string, string> | undefined;
    if (candidate.env !== undefined) {
      if (!isRecord(candidate.env)) return null;
      env = {};
      for (const [key, envValue] of Object.entries(candidate.env)) {
        if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
          return null;
        }
        if (typeof envValue !== 'string') return null;
        env[key] = envValue;
      }
    }

    manifest[serviceId] = {
      path: candidate.path,
      ...(typeof candidate.description === 'string' ? { description: candidate.description } : {}),
      ...(typeof candidate.preset_path === 'string' ? { preset_path: candidate.preset_path } : {}),
      ...(env ? { env } : {}),
    };
  }
  return manifest;
}

function serviceResourceId(serviceId: string): string {
  return `service:${serviceId}`;
}

function loadPids(): ServicePidRegistry {
  try {
    const parsed = readJsonIfPresent<unknown>(PID_FILE);
    return parseServicePidRegistry(parsed) ?? {};
  } catch (_) {
    return {};
  }
}

function savePids(pids: ServicePidRegistry) {
  safeWriteFile(PID_FILE, JSON.stringify(pids, null, 2));
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function emitRecoveryStimulus(serviceId: string) {
  const date = new Date();
  const stimulus = {
    id: `req-${date.toISOString().split('T')[0].replace(/-/g, '')}-recovery-${crypto.randomBytes(3).toString('hex')}`,
    ts: date.toISOString(),
    ttl: 600,
    origin: { channel: 'system', source_id: 'service-actuator' },
    signal: {
      intent: 'alert',
      priority: 8,
      payload: `[SELF_HEALING] Service '${serviceId}' crash detected.`,
    },
    control: {
      status: 'pending',
      feedback: 'auto',
      evidence: [{ step: 'auto_recovery', ts: date.toISOString(), agent: 'service-actuator' }],
    },
  };
  appendJsonLine(STIMULI_PATH, stimulus);
}

const { buildRetryOptions: buildPipelineRetryPolicy } = defineActuatorPipelineBase({
  manifestPath: SERVICE_ACTUATOR_MANIFEST_PATH,
  retryDefaults: DEFAULT_PIPELINE_RETRY,
  retryFallbackCategories: ['network', 'rate_limit', 'timeout', 'resource_unavailable'],
});

function resolveServiceBaseUrl(serviceId: string): string {
  let catalog: ReturnType<typeof loadServiceEndpointsCatalog>;
  try {
    catalog = loadServiceEndpointsCatalog();
  } catch (err) {
    throw new Error(
      `[SERVICE_BASE_URL_UNRESOLVED] service endpoints catalog unavailable for service "${serviceId}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const baseUrl = catalog?.services?.[serviceId]?.base_url;
  if (typeof baseUrl === 'string' && baseUrl.trim()) return baseUrl.trim();
  const pattern = typeof catalog?.default_pattern === 'string' ? catalog.default_pattern : '';
  if (pattern.includes('{service_id}')) return pattern.replace('{service_id}', serviceId);
  throw new Error(
    `[SERVICE_BASE_URL_UNRESOLVED] no base_url or default_pattern for service "${serviceId}" (never synthesize external URLs)`
  );
}

function registerServiceRuntime(serviceId: string, pid: number | undefined, manifestPath?: string) {
  if (!pid) return;

  const updated = runtimeSupervisor.update(serviceResourceId(serviceId), {
    pid,
    state: 'running',
    metadata: {
      serviceId,
      manifestPath,
    },
    lastActiveAt: Date.now(),
  });

  if (!updated) {
    runtimeSupervisor.register({
      resourceId: serviceResourceId(serviceId),
      kind: 'service',
      ownerId: manifestPath || serviceId,
      ownerType: manifestPath ? 'service-manifest' : 'service',
      pid,
      shutdownPolicy: 'detached',
      metadata: {
        serviceId,
        manifestPath,
      },
      cleanup: () => {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (_) {
          /* best-effort cleanup */
        }
      },
    });
  }
}

function unregisterServiceRuntime(serviceId: string) {
  runtimeSupervisor.unregister(serviceResourceId(serviceId));
}

async function startService(id: string, service: ServiceManifestEntry, pids: ServicePidRegistry) {
  const rootDir = pathResolver.rootDir();
  const scriptPath = path.join(rootDir, service.path);
  const builtEntry = capabilityEntry(id);
  const logFile = path.join(rootDir, `active/shared/logs/${id}.log`);
  if (!safeExistsSync(path.dirname(logFile))) safeMkdir(path.dirname(logFile), { recursive: true });
  const out = safeOpenAppendFile(logFile);

  // Manifest env may not set execution authority (DR-01): the service runs
  // with this process's own SYSTEM_ROLE / role / persona.
  const env = { ...process.env, ...stripAuthorityEnvOverrides(service.env) };
  const managed = spawnManagedProcess({
    resourceId: serviceResourceId(id),
    kind: 'service',
    ownerId: service.path || id,
    ownerType: 'service-actuator',
    command: 'node',
    args: [builtEntry],
    shutdownPolicy: 'detached',
    spawnOptions: {
      detached: true,
      stdio: ['ignore', out, out],
      cwd: rootDir,
      env,
    },
    metadata: {
      scriptPath,
      builtEntry,
    },
  });
  const child = managed.child;
  child.unref();
  if (typeof child.pid === 'number' && Number.isSafeInteger(child.pid) && child.pid > 0) {
    pids[id] = child.pid;
  }
  registerServiceRuntime(id, child.pid, scriptPath);
  logger.success(`  - ${id} started (PID: ${child.pid}).`);
}

export async function handleAction(
  input: ServiceAction,
  onEvent?: (data: any) => void,
  options: ServiceActionExecutionOptions = {}
) {
  const admitted = await admitServiceAction(input, options);
  input = admitted;
  if (input.action === 'pipeline') {
    const results: Array<{ op: string; status: 'success' | 'failed'; error?: string }> = [];
    let ctx = { ...input.context };
    const steps = input.steps || [];
    // Even a read can require a tenant-binding decision. Inner service steps
    // have no checkpoints, so resumable runs use one service call per outer step.
    assertExternalOperationBatchResumable(
      () => steps.filter((step) => step.op.toLowerCase() !== 'harness').length
    );
    for (const [stepIndex, step] of steps.entries()) {
      logger.info(`🔌 [SERVICE] Executing step: ${step.op}`);
      if (step.op === 'information_asset_work') {
        const result = await runInformationAssetWork(step.params, handleAction, options);
        ctx[step.params.export_as || 'information_asset_result'] = result;
        results.push({ op: step.op, status: 'success' });
        continue;
      }
      const stepResult = await withExternalOperationOccurrence(
        `service-substep:${stepIndex}:${step.op}`,
        async () => {
          return await handleSingleAction(
            {
              service_id: step.params.service_id,
              mode: step.op.toUpperCase() as ServiceAction['mode'],
              action: step.params.action,
              params: step.params.params,
              auth: step.params.auth,
              method: step.params.method,
              // The pipeline envelope is authoritative. A step may add context
              // but cannot weaken or redirect the parent mission scope.
              context: { ...(step.params.context || {}), ...input.context },
            },
            undefined,
            false,
            options
          );
        }
      );

      const exportKey = step.params.export_as || 'last_service_result';
      ctx[exportKey] = stepResult;
      results.push({ op: step.op, status: 'success' });
    }
    if (input.context?.context_path) {
      safeWriteFile(
        resolveServiceRepositoryPath(input.context.context_path),
        JSON.stringify(ctx, null, 2)
      );
    }
    return { status: derivePipelineStatus(results), results, ...ctx };
  }
  return await handleSingleAction(input, onEvent, true, options);
}

/** Reviewed preset risk is authoritative; opaque routes never infer read from action names. */
export function describeServiceExternalEffect(
  input: ServiceAction
): Pick<ExternalOperation, 'requiresApproval' | 'delegable'> & { resourceScope: ResourceScope } {
  if (input.action === 'pipeline' || input.mode === 'HARNESS') {
    return { requiresApproval: false, delegable: false, resourceScope: 'read' };
  }
  if (input.mode === 'PRESET') {
    const declared = getServicePresetRecord(input.service_id)?.operations?.[input.action];
    const descriptor = describeServiceHarness(input.service_id, { detail: true });
    const op = descriptor.operations.find((candidate) => candidate.action === input.action);
    if (!op)
      throw new Error(
        `[UNKNOWN_OP] Undeclared service operation ${input.service_id}:${input.action}`
      );
    const routes =
      Array.isArray(declared?.alternatives) && declared.alternatives.length
        ? declared.alternatives
        : [declared];
    const knownRead =
      declared?.risk === 'read' ||
      routes.every(
        (route: unknown) =>
          isRecord(route) &&
          route.type === 'api' &&
          ['GET', 'HEAD'].includes(String(route.method ?? declared?.method).toUpperCase())
      );
    const readOnly = op.risk === 'read' && knownRead;
    return {
      requiresApproval: op.approval_required || !readOnly,
      delegable: op.risk === 'write',
      resourceScope: readOnly ? 'read' : 'write',
    };
  }
  return {
    requiresApproval: !(input.mode === 'API' && input.method === 'GET'),
    delegable: false,
    resourceScope: input.mode === 'API' && input.method === 'GET' ? 'read' : 'write',
  };
}

async function handleSingleAction(
  input: ServiceAction,
  onEvent?: (data: any) => void,
  alreadyAdmitted = false,
  options: ServiceActionExecutionOptions = {}
) {
  if (!alreadyAdmitted) input = await admitServiceAction(input, options);
  const bindingAuthorization = authorizeTenantServiceBinding(input);
  const scope = resolveTrustedScope(input.context ?? {}, Boolean(bindingAuthorization.bindingId));
  const { resourceScope, ...effectDescription } = describeServiceExternalEffect(input);
  const external: ExternalOperation = {
    operationId: `service:${input.service_id}:${input.mode.toLowerCase()}:${input.action}`,
    effect: input as unknown as Record<string, unknown>,
    ...(input.mode === 'API' ? { networkDestination: serviceApiUrl(input) } : {}),
    ...effectDescription,
    requiresApproval: effectDescription.requiresApproval || bindingAuthorization.approvalRequired,
    ...(scope ? { tenantSlug: resolveTenantAlias(scope) } : {}),
    authority: options.externalAuthority?.(input),
    interface: operationInterfaceResolver({
      op: `service:${input.mode.toLowerCase()}`,
      manifestPath: 'libs/actuators/service-actuator/manifest.json',
    }),
  };
  // Scope/introduction/egress validation happens before consuming a charter budget.
  logger.info(
    `🔌 [SERVICE] Dispatching to ${input.service_id} (Mode: ${input.mode}, Action: ${input.action})`
  );

  const preparedObservation = prepareServiceObservation(input);
  enforceResourceIntroduction(input, resourceScope);

  const egressContext = prepareServiceEgressContext(input);
  const serviceTarget = delegatedServiceTarget(input);
  if (
    hasDelegatedExecutionContext() &&
    !currentDelegatedExecution(`service:preset:${input.service_id}:${input.action}`, {
      request: input.params,
      auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
    })
  ) {
    throw new Error('[POLICY_VIOLATION] Service action differs from active delegated execution');
  }
  const explicitHumanApproval = options.approvalGranted
    ? await options.approvalGranted(input)
    : false;
  const humanExecution = currentHumanExecutionAuthorization(
    `service:preset:${input.service_id}:${input.action}`,
    {
      request: input.params,
      auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
    }
  );
  if (hasHumanExecutionContext() && !humanExecution)
    throw new Error('[POLICY_VIOLATION] Service action differs from human-authorized effect');

  const execute = async (): Promise<unknown> => {
    switch (input.mode) {
      case 'PRESET':
        if (credentialExecutionIdentity().personalClaim) {
          return await withPersonalServiceCredentialUse(
            {
              serviceId: input.service_id,
              action: input.action,
              bindingId: String(input.context?.service_binding_id ?? ''),
              grantId: String(input.context?.personal_credential_grant_id ?? ''),
            },
            async (capability) =>
              executeServicePreset(
                input.service_id,
                input.action,
                input.params,
                'secret-guard',
                undefined,
                undefined,
                undefined,
                undefined,
                capability
              )
          );
        }
        if (input.context?.security_scope && input.context?.service_binding_id) {
          const admission = issueTenantServiceEngineAdmission({
            securityScope: input.context.security_scope,
            bindingId: input.context.service_binding_id,
            approvalGranted: input.context.service_binding_approval_granted === true,
            humanExecution: currentHumanExecutionAuthorization(
              `service:preset:${input.service_id}:${input.action}`,
              {
                request: input.params,
                auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
              }
            ),
            delegated: currentDelegatedExecution(
              `service:preset:${input.service_id}:${input.action}`,
              {
                request: input.params,
                auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
              }
            ),
          });
          return await executeServicePreset(
            input.service_id,
            input.action,
            input.params,
            input.auth === 'secret-guard' ? 'secret-guard' : 'none',
            undefined,
            admission
          );
        }
        return await executeServicePreset(
          input.service_id,
          input.action,
          input.params,
          input.auth === 'secret-guard' ? 'secret-guard' : 'none'
        );

      case 'MCP':
        assertUnsafeCliAllowed();
        const mcpCmd = String(input.params.command || 'npx');
        const mcpArgs = Array.isArray(input.params.args) ? input.params.args.map(String) : [];
        return await executeMcp(
          mcpCmd,
          mcpArgs,
          {
            action: input.params.mcp_action || 'call_tool',
            name: input.action,
            arguments: input.params.arguments || input.params,
          },
          options.mcpApprovalContinuation
        );

      case 'OAUTH':
        if (input.action === 'begin')
          return beginServiceOAuth(input.service_id, input.params || {});
        if (input.action === 'exchange') {
          return await exchangeServiceOAuthCode(input.service_id, input.params || {});
        }
        if (input.action === 'refresh') {
          return await refreshServiceOAuthToken(input.service_id, input.params || {});
        }
        throw new Error(`Unsupported OAuth action: ${input.action}`);

      case 'RECONCILE':
        return await reconcileServices(input);

      case 'HARNESS':
        return await executeHarnessRequest(input);

      case 'API':
        return await executeApiRequest(input);

      case 'CLI':
        return await executeCliRequest(input);

      default:
        throw new Error(`Unsupported mode: ${input.mode}`);
    }
  };

  const invoke = async () => {
    // Main's delegated wrapper must establish the real exact execution proof
    // before the shared external boundary can reuse it without a second gate.
    // MCP's connected-client boundary owns process startup and exact live
    // tool admission. The generic service envelope cannot authorize callTool.
    if (input.mode !== 'MCP') admitExternalOperation(external);
    if (bindingAuthorization.bindingId) {
      input = {
        ...input,
        context: {
          ...input.context,
          service_binding_id: bindingAuthorization.bindingId,
          service_binding_approval_granted: true,
        },
      };
    }
    if (input.mode !== 'MCP') assertExternalOperationCommit(external);
    const executeScoped = () =>
      egressContext ? withEgressPayloadContext(egressContext, execute) : execute();
    return input.mode === 'MCP' && external.authority
      ? await withExternalOperationAuthority(() => external.authority, executeScoped)
      : await executeScoped();
  };
  let result: unknown;
  try {
    result =
      !explicitHumanApproval &&
      !humanExecution &&
      serviceTarget &&
      hasDelegatedOperationMapping(serviceTarget.operationId)
        ? await runDelegatedExecution(serviceTarget, invoke)
        : await invoke();
  } catch (error) {
    recordExternalOperationOutcome(external, external.requiresApproval ? 'unknown' : 'failed');
    throw error;
  }
  const resultRecord =
    result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
  const failed =
    resultRecord.ok === false ||
    resultRecord.success === false ||
    ['error', 'failed', 'denied'].includes(String(resultRecord.status));
  recordExternalOperationOutcome(
    external,
    failed
      ? 'failed'
      : resultRecord.ok === true ||
          resultRecord.success === true ||
          ['success', 'succeeded', 'reconciled'].includes(String(resultRecord.status))
        ? 'succeeded'
        : 'unknown'
  );

  // Capture only canonical PRESET calls when an explicit recording session is
  // attached by the caller. The session stores operation metadata and bounded
  // result shape; it redacts secret parameter values before persistence.
  if (input.mode === 'PRESET') {
    const sessionId = String(input.context?.service_recording_session_id || '').trim();
    if (sessionId) {
      try {
        recordServiceCall(sessionId, {
          service_id: input.service_id,
          action: input.action,
          params: input.params,
          result,
          summary: input.context?.service_recording_summary,
          produces: input.context?.service_recording_produces,
          consumes: Array.isArray(input.context?.service_recording_consumes)
            ? input.context.service_recording_consumes.map(String)
            : undefined,
        });
      } catch (error) {
        // Recording is enrichment after the external call. Never throw here or
        // a retry could duplicate a side effect that already completed.
        logger.warn(
          `[service-actuator] service recording failed after execution: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  recordServiceObservation(preparedObservation, result);
  return result;
}

/**
 * DH-01: service-actuator is also a public execution boundary. Pipeline
 * dispatch normally arrives through run_pipeline, but direct CLI, harness,
 * and embedded callers must receive the same serial preflight waterfall.
 */
function delegatedServiceTarget(input: ServiceAction) {
  if (input.mode !== 'PRESET') return;
  const operationId = `service:preset:${input.service_id}:${input.action}`;
  const params = {
    request: input.params,
    auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
  };
  const active =
    currentHumanExecutionAuthorization(operationId, params)?.target ??
    currentDelegatedExecution(operationId, params)?.target;
  const serviceBindingId = input.context?.service_binding_id;
  if (active) {
    if (input.auth === 'secret-guard' && active.serviceBindingId !== serviceBindingId) {
      throw new Error(
        '[CREDENTIAL_PROVENANCE_DENIED] Service selection differs from authorized effect'
      );
    }
    return active;
  }
  const target = runtimeDelegatedTarget(operationId, params, `${input.service_id}:${input.action}`);
  return (
    target && { ...target, ...(typeof serviceBindingId === 'string' ? { serviceBindingId } : {}) }
  );
}

function authorizeServiceTarget(
  target: NonNullable<ReturnType<typeof delegatedServiceTarget>>
): boolean {
  return (
    Boolean(currentDelegatedExecution(target.operationId, target.params)) ||
    authorizeDelegatedExecution(target).allowed
  );
}

async function admitServiceAction(
  input: ServiceAction,
  options: ServiceActionExecutionOptions = {}
): Promise<ServiceAction> {
  if (!hasSafeDynamicServiceTree(input)) {
    throw new Error('[POLICY_VIOLATION] Service action payload contains a reserved prototype key');
  }
  const bindingAuthorization = authorizeTenantServiceBinding(input);
  if (bindingAuthorization.bindingId) {
    input = {
      ...input,
      context: { ...(input.context || {}), service_binding_id: bindingAuthorization.bindingId },
    };
  }
  ensureDefaultOpPreflight();
  const humanApproval = options.approvalGranted ? await options.approvalGranted(input) : false;
  const exactHumanApproval = currentHumanExecutionAuthorization(
    `service:preset:${input.service_id}:${input.action}`,
    {
      request: input.params,
      auth: input.auth === 'secret-guard' ? 'secret-guard' : 'none',
    }
  );
  const target = delegatedServiceTarget(input);
  const delegatedApproval =
    !exactHumanApproval && Boolean(target && authorizeServiceTarget(target));
  const preflight = await runOpPreflight({
    op: `service:${String(input.mode || input.action || 'unknown').toLowerCase()}:${input.action || 'unknown'}`,
    params: input as unknown as Record<string, unknown>,
    context: input.context,
    source: 'actuator',
    requiresApproval:
      input.params?._approval_required === true || input.context?._approval_required === true,
    approvalGranted: humanApproval || Boolean(exactHumanApproval) || delegatedApproval,
    ...(options.hasHuman !== undefined ? { hasHuman: options.hasHuman } : {}),
  });
  if (preflight.decision === 'allow' && !hasSafeDynamicServiceTree(preflight.input)) {
    throw new Error('[POLICY_VIOLATION] Service preflight produced a reserved prototype key');
  }
  if (preflight.decision !== 'allow') {
    throw new Error(
      `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || 'Service operation was not admitted.'}`
    );
  }
  const admitted = preflight.input as unknown as ServiceAction;
  if (!bindingAuthorization.bindingId) return admitted;
  return {
    ...admitted,
    context: {
      ...(admitted.context || {}),
      service_binding_id: bindingAuthorization.bindingId,
      service_binding_approval_granted: humanApproval,
    },
  };
}

async function executeHarnessRequest(input: ServiceAction): Promise<unknown> {
  const params = input.params && typeof input.params === 'object' ? input.params : {};
  switch (input.action) {
    case 'describe':
      return describeServiceHarness(input.service_id, {
        detail: params.detail !== false,
      });
    case 'plan': {
      const action = String(params.operation || params.action || '').trim();
      if (!action) throw new Error('HARNESS plan requires params.operation');
      const inputs =
        params.inputs && typeof params.inputs === 'object' && !Array.isArray(params.inputs)
          ? params.inputs
          : {};
      return planServiceOperation(input.service_id, action, inputs);
    }
    case 'verify': {
      const action = String(params.operation || '').trim();
      if (!action) throw new Error('HARNESS verify requires params.operation');
      const descriptor = describeServiceHarness(input.service_id, { detail: true });
      const operation = descriptor.operations.find((candidate) => candidate.action === action);
      if (!operation)
        throw new Error(`Operation "${action}" not found for service ${input.service_id}`);
      return verifyServiceOperationResult(operation, params.result);
    }
    case 'receipt': {
      const requestedServiceId = String(params.service_id || input.service_id).trim();
      if (requestedServiceId !== input.service_id) {
        throw new Error('HARNESS receipt plan service_id must match the request service_id');
      }
      if (
        params.plan &&
        typeof params.plan === 'object' &&
        String(params.plan.service_id || '').trim() !== input.service_id
      ) {
        throw new Error('HARNESS receipt plan service_id must match the request service_id');
      }
      const plan =
        params.plan && typeof params.plan === 'object'
          ? params.plan
          : planServiceOperation(
              input.service_id,
              String(params.operation || '').trim(),
              params.inputs && typeof params.inputs === 'object' ? params.inputs : {}
            );
      const receipt = createServiceExecutionReceipt(
        plan as Parameters<typeof createServiceExecutionReceipt>[0],
        params.result,
        {
          status: params.status as ServiceExecutionReceipt['status'] | undefined,
          error: typeof params.error === 'string' ? params.error : undefined,
        }
      );
      return params.persist === true ? persistServiceExecutionReceipt(receipt) : receipt;
    }
    default:
      throw new Error(`Unsupported HARNESS action: ${input.action}`);
  }
}

interface PreparedObservation {
  missionId: string;
  taskId?: string;
  service: string;
  resourceRef: string;
  tier: OsKnowledgeTier;
  tenantSlug: string;
  purpose: string;
  summary: string;
}

function resolveTrustedScope(
  context: Record<string, any>,
  required: boolean
): ContextSecurityScope | null {
  const raw = context.security_scope;
  if (!raw || typeof raw !== 'object') {
    if (required) {
      throw new Error('[POLICY_VIOLATION] Governed service actions require security_scope');
    }
    return null;
  }
  const scope = raw as ContextSecurityScope;
  const errors = validateContextSecurityScope(scope);
  if (errors.length > 0) {
    throw new Error(`[POLICY_VIOLATION] Invalid service security_scope: ${errors.join('; ')}`);
  }
  const runtimeMissionId = String(getRegisteredEnvText('MISSION_ID') || '').trim();
  if (required && (!runtimeMissionId || runtimeMissionId !== scope.mission_id)) {
    throw new Error('[POLICY_VIOLATION] Service security_scope is not bound to the active mission');
  }
  if (context.mission_id && context.mission_id !== scope.mission_id) {
    throw new Error('[POLICY_VIOLATION] Service mission_id conflicts with security_scope');
  }
  return scope;
}

function resolveServiceIntroductionResource(input: ServiceAction): string | undefined {
  if (input.mode === 'API') return serviceApiUrl(input);
  if (input.mode !== 'PRESET' || input.service_id !== 'github') return undefined;
  const operation = getServicePresetRecord(input.service_id)?.operations?.[input.action];
  const routes = operation?.alternatives?.length ? operation.alternatives : [operation];
  if (
    !routes.every(
      (route) =>
        isRecord(route) &&
        typeof route.path === 'string' &&
        route.path.startsWith('repos/{{owner}}/{{repo}}/')
    )
  )
    return undefined;
  const owner = input.params?.owner;
  const repo = input.params?.repo;
  if (
    typeof owner === 'string' &&
    typeof repo === 'string' &&
    /^[\w-]+$/.test(owner) &&
    /^[\w.-]+$/.test(repo) &&
    repo !== '.' &&
    repo !== '..'
  )
    return `repo:${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

function enforceResourceIntroduction(input: ServiceAction, resourceScope: ResourceScope): void {
  if (input.mode === 'OAUTH' || input.mode === 'RECONCILE') return;
  const context = input.context || {};
  const mode = (context.introduction_mode ||
    context.introductionMode ||
    'warn') as IntroductionMode;
  if (mode !== 'warn' && mode !== 'enforce') {
    throw new Error(`[POLICY_VIOLATION] Invalid introduction mode: ${String(mode)}`);
  }
  const securityScope = resolveTrustedScope(context, mode === 'enforce');
  if (!securityScope) return;
  const missionId = securityScope.mission_id;
  const claimedResourceRef = String(context.resource_ref || context.resourceRef || '').trim();
  if (mode === 'warn' && !claimedResourceRef) return;
  const resourceRef = resolveServiceIntroductionResource(input);
  if (!missionId || !resourceRef) {
    if (mode === 'enforce') {
      throw new Error(
        '[POLICY_VIOLATION] Enforced service actions require a mission and a resource resolved from the operation'
      );
    }
    return;
  }
  if (claimedResourceRef && claimedResourceRef !== resourceRef && mode === 'enforce')
    throw new Error('[POLICY_VIOLATION] Declared resource differs from the operation target');
  const identity = currentScopeEnvelope()?.identity ?? runtimeScopeIdentity();
  if (
    (identity.mission_id && identity.mission_id !== missionId) ||
    (identity.tenant_slug && identity.tenant_slug !== resolveTenantAlias(securityScope))
  )
    throw new Error('[POLICY_VIOLATION] Resource introduction scope differs from execution scope');
  controlPlane().enforceIntroduction({
    missionId,
    taskId: identity.task_id,
    service: input.service_id,
    resourceRef,
    scope: resourceScope,
    mode,
  });
}

function prepareServiceObservation(input: ServiceAction): PreparedObservation | null {
  const context = input.context || {};
  const observation = context.observation;
  if (!observation || typeof observation !== 'object') return null;
  const scope = resolveTrustedScope(context, true);
  if (!scope) return null;
  const resourceRef = String(
    (observation as Record<string, unknown>).resource_ref ||
      (observation as Record<string, unknown>).resourceRef ||
      context.resource_ref ||
      context.resourceRef ||
      ''
  ).trim();
  if (!resourceRef) {
    throw new Error('[POLICY_VIOLATION] Service observations require resource_ref');
  }
  const tier = scope.read_tiers.reduce<OsKnowledgeTier>(
    (highest, candidate) =>
      candidate === 'personal' || (candidate === 'confidential' && highest === 'public')
        ? candidate
        : highest,
    'public'
  );
  const summary = String(
    (observation as Record<string, unknown>).summary || `${input.service_id}:${input.action}`
  ).slice(0, 240);
  const tenantSlug = resolveTenantAlias(scope);
  if (!tenantSlug) {
    throw new Error('[POLICY_VIOLATION] Service security_scope resolved no tenant');
  }
  return {
    missionId: scope.mission_id,
    taskId: String(context.task_id || context.taskId || '').trim() || undefined,
    service: input.service_id,
    resourceRef,
    tier,
    tenantSlug,
    purpose: scope.purpose,
    summary,
  };
}

function prepareServiceEgressContext(input: ServiceAction): EgressPayloadContext | undefined {
  const context = input.context || {};
  const scope = resolveTrustedScope(context, false);
  if (!scope) return undefined;

  const resourceScope = (context.resource_scope ||
    context.resourceScope ||
    (context.observation ? 'read' : input.method === 'GET' ? 'read' : 'write')) as ResourceScope;
  if (resourceScope !== 'write') return undefined;

  const provenance = controlPlane().projectTaint(scope.mission_id);
  return {
    tier: provenance.highestTier,
    tenant_slug: resolveTenantAlias(scope),
    purpose: scope.purpose,
    provenance,
  };
}

function recordServiceObservation(observation: PreparedObservation | null, _result: unknown): void {
  if (!observation) return;
  try {
    controlPlane().recordObservation({ ...observation });
  } catch (error) {
    // The external operation has already completed. Do not throw into the
    // governed retry loop and duplicate a side effect; preserve the failure
    // as an operational warning for the audit/recovery path.
    logger.warn(
      `[service-actuator] observation recording failed after service execution: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function reconcileServices(input: ServiceAction) {
  const manifestPath = resolveServiceRepositoryPath(input.params.manifest_path);
  let manifest: ServiceManifest | null;
  try {
    const catalog = serviceManifestCatalogAtPath(manifestPath);
    catalog.reset();
    manifest = parseServiceManifest(catalog.load());
  } catch {
    manifest = null;
  }
  if (!manifest) {
    throw new Error(`Service manifest has an invalid shape: ${manifestPath}`);
  }
  const pids = loadPids();
  let changed = false;

  for (const [id, pid] of Object.entries(pids)) {
    if (!isRunning(pid)) {
      unregisterServiceRuntime(id);
      delete pids[id];
      changed = true;
    } else {
      registerServiceRuntime(id, pid as number, manifestPath);
    }
  }

  for (const [id, service] of Object.entries(manifest)) {
    if (!pids[id] || !isRunning(pids[id])) {
      const authRes = await validateServiceAuth(id, service.preset_path);
      if (!authRes.valid) {
        logger.error(
          `⚠️ [RECONCILE] Auth validation failed for ${id}: ${authRes.reason}. Skipping start.`
        );
        continue;
      }

      await startService(id, service, pids);
      if (pids[id]) emitRecoveryStimulus(id);
      changed = true;
    } else {
      registerServiceRuntime(id, pids[id], manifestPath);
    }
  }

  if (input.params.cleanup) {
    for (const [id, pid] of Object.entries(pids)) {
      if (!manifest[id]) {
        if (isRunning(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch (_) {
            /* best-effort cleanup */
          }
          logger.info(`  - ${id} stopped (not in manifest).`);
        }
        stopManagedProcess(serviceResourceId(id), null);
        unregisterServiceRuntime(id);
        delete pids[id];
        changed = true;
      }
    }
  }

  if (changed) savePids(pids);
  return { status: 'reconciled', active_services: Object.keys(pids) };
}

function serviceApiUrl(input: ServiceAction): string {
  return `${resolveServiceBaseUrl(input.service_id)}/${input.action}`;
}

async function executeApiRequest(input: ServiceAction) {
  const binding = input.auth
    ? resolveServiceBinding(input.service_id, input.auth)
    : resolveServiceBinding(input.service_id, 'none');
  const token: string | null = binding.accessToken || null;
  const url = serviceApiUrl(input);
  const httpMethod = input.method || (input.params ? 'POST' : 'GET');
  const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(httpMethod.toUpperCase());
  return await retry(
    async () => {
      try {
        return await secureFetch({
          method: httpMethod,
          url,
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          data: httpMethod !== 'GET' ? input.params : undefined,
          params: httpMethod === 'GET' ? input.params : undefined,
        });
      } catch (error) {
        if (!readOnly) throw new ServiceEffectOutcomeUnknownError();
        throw error;
      }
    },
    readOnly ? buildPipelineRetryPolicy(input.params?.retry) : { maxRetries: 0 }
  );
}

async function executeCliRequest(input: ServiceAction) {
  assertUnsafeCliAllowed();
  const serviceConfig = loadServiceEndpointsCatalog().services[input.service_id];
  const servicePreset = serviceConfig?.preset_path
    ? getServicePresetRecord(input.service_id, serviceConfig.preset_path)
    : null;
  if (servicePreset?.operations?.[input.action]) {
    try {
      const presetResult = await executeServicePreset(
        input.service_id,
        input.action,
        input.params,
        input.auth === 'secret-guard' ? 'secret-guard' : 'none'
      );
      return presetResult;
    } catch (_) {
      logger.info(
        `  - CLI preset delegation failed for ${input.service_id}:${input.action}; falling back to raw CLI.`
      );
    }
  }
  const cliBin = `${input.service_id}`;
  const args = [input.action, ...Object.values(input.params)];
  logger.info(`⌨️  [CLI] Executing: ${cliBin} ${args.join(' ')}`);
  return { output: safeExec(cliBin, args as string[]) };
}

function isUnsafeCliAllowed(): boolean {
  return getRegisteredEnv<boolean>('KYBERION_ALLOW_UNSAFE_CLI', { defaultValue: false }) === true;
}

function assertUnsafeCliAllowed() {
  if (!isUnsafeCliAllowed()) {
    throw new Error(
      '[SECURITY] CLI execution disabled. Set KYBERION_ALLOW_UNSAFE_CLI=true to enable.'
    );
  }
}
