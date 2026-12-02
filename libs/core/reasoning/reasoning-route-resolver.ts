import type { ValidateFunction } from 'ajv';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeWriteFile,
} from '../secure-io.js';
import { compileSchema } from '../foundation/ajv.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import {
  loadReasoningBackendPolicy,
  resolveScopedBackendPolicy,
  type ReasoningBackendMode,
  type ReasoningBackendPolicy,
} from './reasoning-backend-policy.js';
import {
  peekReasoningSelectionReadiness,
  type ReasoningSelectionReadiness,
} from './reasoning-selection-readiness.js';
import { currentScope, type ScopeContext } from '../scope-context.js';
import { getReasoningPayloadScope } from './reasoning-egress-scope.js';
import { loadModelRegistry, resolveRegisteredModelId } from './reasoning-model-routing.js';
import {
  getReasoningProviderDescriptor,
  reasoningProviderModelEnvKeys,
} from './reasoning-provider-registry.js';
import { readPinFile } from '../provider/provider-pins-store.js';
import { loadLlmSelectionPreferences } from './llm-selection-state.js';
import {
  BACKEND_CAPABILITY_PROFILES,
  backendRouteCapabilities,
  backendCapabilityProfile,
  resolveConstrainedSampling,
  resolveThinkingLevel,
  type BackendCapabilityProfile,
  type BackendRouteCapability,
  type ConstrainedSampling,
  type ThinkingLevel,
} from './backend-capability-profile.js';

const POLICY_PATH = pathResolver.knowledge('product/governance/reasoning-route-policy.json');
const SCHEMA_PATH = pathResolver.knowledge('product/schemas/reasoning-route-policy.schema.json');
const USER_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/reasoning-route-user-config.schema.json'
);
const USER_CONFIG_PATH = pathResolver.shared('state/reasoning-route-user-config.json');

export type ReasoningRole = string;
export type ReasoningCapability = BackendRouteCapability;
export type UnsupportedParameterPolicy = 'reject' | 'warn-and-drop' | 'translate';
export type ReasoningToolName = 'read_file' | 'write_file' | 'list_directory' | 'shell_exec';
export type SamplingParams = {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  stop?: string | string[];
};

export interface RuntimeAdapterConfig {
  adapter: string;
  selection?: {
    display_name: string;
    model_provider?: string;
    discovery_provider?: string;
    availability: {
      kind: 'always' | 'env_any' | 'provider_discovery';
      names?: string[];
    };
  };
  preset?: string;
  endpoint_policy?: 'local' | 'public';
  model_policy?: 'approved' | 'local-unregistered';
  capabilities: ReasoningCapability[];
  supported_parameters: string[];
  parameter_aliases?: Record<string, string>;
}
export interface RuntimeProfileConfig {
  mode: string;
  model?: string;
  model_ref?: string;
  capabilities?: ReasoningCapability[];
  tools_enabled?: boolean;
  allowed_tools?: ReasoningToolName[];
  context_window_tokens?: number;
  max_completion_tokens?: number;
  timeout_ms?: number;
  sampling?: SamplingParams;
}
export interface RoleRouteConfig {
  inherit_default?: boolean;
  candidates: string[];
  requires?: ReasoningCapability[];
  sampling?: SamplingParams;
}
export interface ReasoningRouteBinding {
  profile?: string;
  mode?: string;
  provider?: string;
  model?: string;
  permission_mode?: 'readonly' | 'edit' | 'full';
  capability_profile?: string;
}
export interface ReasoningRouteRouting {
  steps?: Record<string, ReasoningRouteBinding>;
  tags?: Record<string, ReasoningRouteBinding>;
  personas?: Record<string, ReasoningRouteBinding>;
}
export interface ReasoningRoutePolicy {
  version: string;
  runtime_adapters: Record<string, RuntimeAdapterConfig>;
  profiles: Record<string, RuntimeProfileConfig>;
  roles: Record<string, RoleRouteConfig>;
  routing?: ReasoningRouteRouting;
  permission_floor?: 'readonly' | 'edit' | 'full';
  fallback: {
    max_attempts: number;
    max_in_place_retries: number;
    on_unsupported_parameter: UnsupportedParameterPolicy;
  };
  tenant_overrides?: Record<string, ReasoningRouteOverlay>;
  organization_overrides?: Record<string, ReasoningRouteOverlay>;
  project_overrides?: Record<string, ReasoningRouteOverlay>;
}

export interface ReasoningRouteOverlay {
  roles?: Record<string, Partial<RoleRouteConfig>>;
  profiles?: Record<string, Partial<RuntimeProfileConfig>>;
}
export interface ResolvedStepReasoningRoute {
  profile?: string;
  mode?: ReasoningBackendMode | string;
  model?: string;
  permission_mode: 'readonly' | 'edit' | 'full';
  capability_profile?: string;
  source:
    | 'env'
    | 'promotion'
    | 'step'
    | 'routing.step'
    | 'routing.tag'
    | 'routing.persona'
    | 'pipeline'
    | 'policy';
  provenance: string[];
}
export interface ReasoningRoleSelection {
  mode: 'auto' | 'preferred' | 'fixed';
  /** Non-auto selection names an exact runtime; its provider is registry-owned. */
  runtime_mode?: string;
  provider?: string;
  /** Omitted model retains normal model resolution, even in fixed runtime mode. */
  model?: string;
  profile?: string;
}
export interface ReasoningSelectionDecision {
  requested: ReasoningRoleSelection;
  effective: { profile: string; runtime_mode: string; provider?: string; model?: string };
  source: 'user' | 'request' | 'env' | 'policy';
  reason: string;
  reasonCode: 'selected' | 'fallback' | 'overridden' | 'automatic';
  fallback: boolean;
  /** Exact model constraint may come from the user or a stronger broker policy pin. */
  modelPinned?: boolean;
}
export interface ReasoningRouteUserConfig {
  version?: string;
  revision?: number;
  updated_at?: string;
  last_change?: string;
  roles?: Record<
    string,
    {
      profile?: string;
      candidates?: string[];
      sampling?: SamplingParams;
      selection?: ReasoningRoleSelection;
    }
  >;
  profiles?: Record<string, Partial<RuntimeProfileConfig>>;
}
export interface ResolvedReasoningRoute {
  selection?: ReasoningSelectionDecision;
  role: ReasoningRole;
  profileRef: string;
  mode: ReasoningBackendMode | string;
  model?: string;
  adapter: string;
  capabilities: ReasoningCapability[];
  toolsEnabled: boolean;
  allowedTools: ReasoningToolName[];
  parameters: SamplingParams;
  thinkingLevel?: { requested: ThinkingLevel; wireValue: string };
  constrainedSampling: ReturnType<typeof resolveConstrainedSampling>;
  limits: { contextWindowTokens?: number; maxCompletionTokens?: number; timeoutMs: number };
  candidates: string[];
  governance: { dataTier: string; egress: 'enforced'; spend: 'enforced' };
  provenance: Array<{ source: string; field: string }>;
  backendProfile?: Pick<BackendCapabilityProfile, 'transport' | 'capabilities' | 'utility_fit'>;
  rejectedCandidates: Array<{ profile: string; reason: string }>;
  failover: ReasoningRoutePolicy['fallback'];
}

let validateUserConfigFn: ValidateFunction | null = null;
const reasoningRoutePolicyCatalog = defineCatalog<ReasoningRoutePolicy>({
  id: 'reasoning-route-policy',
  path: POLICY_PATH,
  schema: SCHEMA_PATH,
});
const reasoningRouteUserConfigCatalog = defineCatalog<ReasoningRouteUserConfig>({
  id: 'reasoning-route-user-config',
  path: USER_CONFIG_PATH,
  schema: USER_SCHEMA_PATH,
  fallback: {},
});

export function loadReasoningRoutePolicy(): ReasoningRoutePolicy {
  return reasoningRoutePolicyCatalog.load();
}

export function loadReasoningRouteUserConfig(): ReasoningRouteUserConfig {
  return reasoningRouteUserConfigCatalog.load();
}

/** Load a persisted user-config snapshot through the same schema/path boundary. */
export function loadReasoningRouteUserConfigAtPath(filePath: string): ReasoningRouteUserConfig {
  const safePath = assertSafeRepositoryPath(filePath);
  if (!safeLstat(safePath).isFile()) {
    throw new Error(`Reasoning route user config must be a regular file: ${safePath}`);
  }
  return defineCatalog<ReasoningRouteUserConfig>({
    id: 'reasoning-route-user-config',
    path: safePath,
    schema: USER_SCHEMA_PATH,
  }).load();
}

export function validateReasoningRouteUserConfig(
  value: unknown,
  label = USER_CONFIG_PATH
): ReasoningRouteUserConfig {
  if (!validateUserConfigFn) validateUserConfigFn = compileSchema(USER_SCHEMA_PATH);
  if (!validateUserConfigFn(value)) {
    const errors = (validateUserConfigFn.errors || []).map(
      (error) => `${error.instancePath || '/'} ${error.message || 'invalid'}`
    );
    throw new Error(`Invalid reasoning route user config at ${label}: ${errors.join('; ')}`);
  }
  return value as ReasoningRouteUserConfig;
}

export function reasoningRouteUserConfigPath(): string {
  return USER_CONFIG_PATH;
}

let userConfigLockHeld = false;
/** Synchronous nesting is safe: no await or other execution can enter the critical section. */
export function withReasoningRouteConfigLock<T>(run: () => T): T {
  if (userConfigLockHeld) return run();
  return withLockSync('reasoning-route-user-config', () => {
    userConfigLockHeld = true;
    try {
      return run();
    } finally {
      userConfigLockHeld = false;
    }
  });
}

/** Compatibility saver; supplied revisions remain next revisions, with additive CAS support. */
export function saveReasoningRouteUserConfig(
  config: ReasoningRouteUserConfig,
  expectedRevision?: number
): void {
  withReasoningRouteConfigLock(() => {
    const current = safeExistsSync(USER_CONFIG_PATH)
      ? loadReasoningRouteUserConfigAtPath(USER_CONFIG_PATH)
      : {};
    const currentRevision = current.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new Error('[REASONING_SELECTION_REVISION_CONFLICT] Reasoning configuration changed');
    }
    // Old callers may omit a revision. Serialize them and advance the generation
    // so they cannot invisibly invalidate the Operator's revision CAS.
    const nextRevision = config.revision ?? currentRevision + 1;
    if (nextRevision <= currentRevision) {
      throw new Error('[REASONING_SELECTION_REVISION_CONFLICT] Revision must advance');
    }
    saveReasoningRouteUserConfigLocked({ ...config, revision: nextRevision });
  });
}
function saveReasoningRouteUserConfigLocked(config: ReasoningRouteUserConfig): void {
  validateReasoningRouteUserConfig(config);
  const policy = loadReasoningRoutePolicy();
  for (const role of Object.keys(config.roles || {})) {
    if (!policy.roles[role]) throw new Error(`Unknown role in user config: ${role}`);
    const roleConfig = config.roles?.[role];
    const refs = roleConfig?.profile ? [roleConfig.profile] : roleConfig?.candidates || [];
    for (const ref of refs) {
      if (!policy.profiles[ref] && !config.profiles?.[ref])
        throw new Error(`Unknown profile in user config: ${ref}`);
    }
  }
  safeWriteFile(USER_CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', {
    mkdir: true,
    encoding: 'utf8',
  });
  reasoningRouteUserConfigCatalog.reset();
}

export function normalizeReasoningRole(
  value?: string,
  policy?: ReasoningRoutePolicy
): ReasoningRole {
  const normalized = String(value || 'default')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  const roles = Object.keys((policy ?? loadReasoningRoutePolicy()).roles);
  if (roles.includes(normalized)) return normalized;
  throw new Error(`Unknown reasoning role "${value}". Allowed roles: ${roles.join(', ')}`);
}

/**
 * True when `value` names a reasoning role defined by the active policy.
 *
 * Personas and reasoning roles are different vocabularies: an authority persona
 * such as `worker`/`sovereign` is not a reasoning role, and the unresolved
 * sentinel persona `unknown` is not one either. Callers that only have a
 * persona must test it here before using it as a role, otherwise the step is
 * rejected by {@link normalizeReasoningRole} instead of falling back to
 * `default`.
 */
export function isReasoningRole(value?: string, policy?: ReasoningRoutePolicy): boolean {
  if (!value) return false;
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  return Object.keys((policy ?? loadReasoningRoutePolicy()).roles).includes(normalized);
}

function envText(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return getRegisteredEnvText(name, { env });
}

function mergeSampling(...values: Array<SamplingParams | undefined>): SamplingParams {
  const result: SamplingParams = {};
  for (const value of values) if (value) Object.assign(result, value);
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error(`Invalid sampling parameter ${key}`);
  }
  return result;
}

function requestedBinding(role: ReasoningRole, env: NodeJS.ProcessEnv): string | undefined {
  const key = `KYBERION_REASONING_ROLE_${role.toUpperCase()}`;
  return envText(env, key)?.trim() || envText(env, 'KYBERION_REASONING_PROFILE')?.trim();
}

function loadOperatorLlmSelection(): { provider: string; model_id?: string } | null {
  const value = loadLlmSelectionPreferences();
  if (!value) return null;
  return {
    provider: value.provider,
    model_id: value.model_id,
  };
}

function parseBinding(binding: string): { profile?: string; mode?: string; model?: string } {
  if (binding.startsWith('profile:')) return { profile: binding.slice('profile:'.length).trim() };
  const separator = binding.indexOf(':');
  if (separator > 0)
    return { mode: binding.slice(0, separator), model: binding.slice(separator + 1) };
  return { profile: binding };
}

function modelFromRuntimeEnv(mode: string, env: NodeJS.ProcessEnv): string | undefined {
  // RS-01: per-mode model env keys are declared on the provider descriptor.
  return [...reasoningProviderModelEnvKeys(mode), 'KYBERION_REASONING_MODEL']
    .map((key) => envText(env, key)?.trim())
    .find(Boolean);
}

export function resolveSamplingParams(input: {
  mode: string;
  sampling?: SamplingParams;
  policy?: ReasoningRoutePolicy;
}): SamplingParams {
  const policy = input.policy ?? loadReasoningRoutePolicy();
  const adapter = policy.runtime_adapters[input.mode];
  if (!adapter) throw new Error(`Unknown reasoning runtime mode "${input.mode}"`);
  const result = mergeSampling(input.sampling);
  const unsupported = Object.keys(result).filter(
    (key) => !adapter.supported_parameters.includes(key)
  );
  if (unsupported.length > 0 && policy.fallback.on_unsupported_parameter === 'reject') {
    throw new Error(`Unsupported parameters for ${input.mode}: ${unsupported.join(', ')}`);
  }
  if (unsupported.length > 0 && policy.fallback.on_unsupported_parameter === 'warn-and-drop') {
    for (const key of unsupported) delete (result as Record<string, unknown>)[key];
  }
  if (unsupported.length > 0 && policy.fallback.on_unsupported_parameter === 'translate') {
    for (const key of unsupported) {
      const alias = adapter.parameter_aliases?.[key];
      if (!alias || !adapter.supported_parameters.includes(alias)) {
        throw new Error(`Unsupported parameters for ${input.mode}: ${key} has no safe translation`);
      }
      const value = (result as Record<string, unknown>)[key];
      delete (result as Record<string, unknown>)[key];
      (result as Record<string, unknown>)[alias] = value;
    }
  }
  return result;
}

function resolveAndValidateModel(input: {
  model?: string;
  modelRef?: string;
  adapter: RuntimeAdapterConfig;
  profile: string;
}): string | undefined {
  const model = input.model || input.modelRef;
  if (!model) return undefined;
  const modelProvider = input.adapter.selection?.model_provider;
  const registryModel = (() => {
    if (!modelProvider || model.includes(':')) return model;
    // Runtime configuration for CLI providers uses the provider/model wire
    // form (for example, OpenCode's `opencode/muse-...`), while the governed
    // model registry uses the provider:model form. Normalize the former before
    // checking the registry so an explicit CLI model override follows the same
    // path as a policy model_ref.
    const wirePrefix = `${modelProvider}/`;
    const modelName = model.startsWith(wirePrefix) ? model.slice(wirePrefix.length) : model;
    return `${modelProvider}:${modelName}`;
  })();
  const registered = loadModelRegistry().models.find((entry) => entry.model_id === registryModel);
  if (registered) {
    if (
      (modelProvider && modelProvider !== registered.provider) ||
      (!modelProvider && input.adapter.model_policy === 'local-unregistered')
    ) {
      throw new Error(
        `Model ${registryModel} is incompatible with runtime profile ${input.profile}`
      );
    }
    if (registered.status === 'blocked' || registered.status === 'deprecated') {
      throw new Error(
        `Model ${registryModel} is ${registered.status} and cannot be selected for ${input.profile}`
      );
    }
    return registryModel;
  }
  if (input.adapter.model_policy === 'local-unregistered') return model;
  throw new Error(`Model ${model} is not approved in model-registry.json for ${input.profile}`);
}

export interface ResolveReasoningRouteInput {
  role?: string;
  requestedProfile?: string;
  requestedMode?: string;
  requestedModel?: string;
  /** Eligible task-model advice never participates in fixed binding conflict checks. */
  advisoryModel?: string;
  requiredCapabilities?: ReasoningCapability[];
  sampling?: SamplingParams;
  thinkingLevel?: ThinkingLevel;
  constrainedSampling?: ConstrainedSampling;
  env?: NodeJS.ProcessEnv;
  policy?: ReasoningRoutePolicy;
  userConfig?: ReasoningRouteUserConfig;
  scope?: ScopeContext;
  backendPolicy?: ReasoningBackendPolicy;
  readiness?: Record<string, ReasoningSelectionReadiness>;
  /** Read-only broker-pin seam; null explicitly means no pin in hermetic callers. */
  brokerPin?: { provider: string; modelId?: string } | null;
}

/** Auxiliary roles share the exact default binding until explicitly configured. */
export function reasoningRoleInheritsDefault(input: ResolveReasoningRouteInput = {}): boolean {
  const policy = resolveScopedReasoningRoutePolicy(
    input.policy ?? loadReasoningRoutePolicy(),
    input.scope ?? currentScope()
  );
  const role = String(input.role || 'default')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  if (!policy.roles[role]) return false;
  const user = input.userConfig ?? loadReasoningRouteUserConfig();
  const env = input.env ?? process.env;
  return (
    role !== 'default' &&
    policy.roles[role]?.inherit_default === true &&
    !user.roles?.[role] &&
    !input.requestedProfile &&
    !input.requestedMode &&
    !input.requestedModel &&
    !env[`KYBERION_REASONING_ROLE_${role.toUpperCase()}`]
  );
}

function resolveLegacyReasoningRoute(
  input: ResolveReasoningRouteInput = {}
): ResolvedReasoningRoute {
  const policy = resolveScopedReasoningRoutePolicy(
    input.policy ?? loadReasoningRoutePolicy(),
    input.scope ?? currentScope()
  );
  const env = input.env ?? process.env;
  const role = normalizeReasoningRole(input.role, policy);
  const user = input.userConfig ?? loadReasoningRouteUserConfig();
  const roleUser = user.roles?.[role];
  const binding = input.requestedProfile || requestedBinding(role, env);
  const parsed = binding ? parseBinding(binding) : {};
  const rolePolicy = policy.roles[role] ?? policy.roles.default;
  const operatorSelection =
    role === 'default' &&
    !binding &&
    !input.requestedProfile &&
    !roleUser?.profile &&
    !roleUser?.candidates
      ? loadOperatorLlmSelection()
      : null;
  const selectedProfileRef = operatorSelection
    ? Object.entries(policy.profiles).find(
        ([, profile]) => profile.mode === operatorSelection.provider
      )?.[0]
    : undefined;
  const requestedProfileRef =
    parsed.profile || input.requestedProfile?.replace(/^profile:/, '') || roleUser?.profile;
  const configuredCandidates = requestedProfileRef
    ? [requestedProfileRef]
    : selectedProfileRef
      ? [
          selectedProfileRef,
          ...rolePolicy.candidates.filter((candidate) => candidate !== selectedProfileRef),
        ]
      : roleUser?.candidates || rolePolicy.candidates;
  const matchesRequestedMode = (profileRef: string) =>
    (user.profiles?.[profileRef]?.mode || policy.profiles[profileRef]?.mode) ===
    input.requestedMode;
  const candidates = input.requestedMode
    ? configuredCandidates.filter(matchesRequestedMode)
    : configuredCandidates;
  // A caller can explicitly choose a registered runtime outside the role's
  // automatic defaults. Explicit profile and user candidate constraints still apply.
  if (input.requestedMode && !candidates.length && !requestedProfileRef && !roleUser?.candidates) {
    const registeredProfile = Object.keys(policy.profiles).find(matchesRequestedMode);
    if (registeredProfile) candidates.push(registeredProfile);
  }
  const required = Array.from(
    new Set([...(rolePolicy.requires || []), ...(input.requiredCapabilities || [])])
  );
  const rejectedCandidates: Array<{ profile: string; reason: string }> = [];
  if (input.requestedMode && !candidates.length) {
    rejectedCandidates.push({
      profile: requestedProfileRef || input.requestedMode,
      reason: `no eligible profile uses runtime '${input.requestedMode}'`,
    });
  }
  const provenance: Array<{ source: string; field: string }> = [
    { source: 'policy', field: `roles.${role}` },
  ];

  for (const profileRef of candidates) {
    const policyBase = policy.profiles[profileRef];
    const userProfile = user.profiles?.[profileRef];
    const base = policyBase ?? userProfile;
    const overlay = policyBase ? userProfile : undefined;
    if (!base) {
      rejectedCandidates.push({ profile: profileRef, reason: 'unknown profile' });
      continue;
    }
    const mode = parsed.mode || overlay?.mode || base.mode;
    const adapter = policy.runtime_adapters[mode];
    if (!adapter) {
      rejectedCandidates.push({ profile: profileRef, reason: `unknown mode ${mode}` });
      continue;
    }
    let model: string | undefined;
    try {
      model = resolveAndValidateModel({
        model:
          input.requestedModel ||
          parsed.model ||
          overlay?.model ||
          base.model ||
          (operatorSelection && mode === operatorSelection.provider
            ? operatorSelection.model_id
            : undefined) ||
          modelFromRuntimeEnv(mode, env),
        modelRef: overlay?.model_ref || base.model_ref,
        adapter,
        profile: profileRef,
      });
    } catch (error) {
      rejectedCandidates.push({
        profile: profileRef,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const toolsEnabled = overlay?.tools_enabled ?? base.tools_enabled ?? false;
    const allowedTools = toolsEnabled ? (overlay?.allowed_tools ?? base.allowed_tools ?? []) : [];
    if (
      allowedTools.includes('shell_exec') &&
      envText(env, 'KYBERION_REASONING_ALLOW_SHELL_TOOL') !== 'true'
    ) {
      rejectedCandidates.push({
        profile: profileRef,
        reason: 'shell_exec requires KYBERION_REASONING_ALLOW_SHELL_TOOL=true',
      });
      continue;
    }
    const capabilitySet = new Set([
      ...(adapter.capabilities || []),
      ...(base.capabilities || []),
      ...(overlay?.capabilities || []),
    ]);
    // The route policy describes what a profile requests; the backend profile
    // is the authoritative declaration of what the selected transport can
    // actually provide. Keep custom test/local policy modes valid while
    // applying the registry to every built-in mode.
    const baseBackendProfile = Object.prototype.hasOwnProperty.call(
      BACKEND_CAPABILITY_PROFILES,
      mode
    )
      ? backendCapabilityProfile(mode as ReasoningBackendMode)
      : undefined;
    const modelCompatibility = model
      ? loadModelRegistry().models.find((entry) => entry.model_id === model)?.compat
      : undefined;
    const backendProfile = baseBackendProfile
      ? {
          ...baseBackendProfile,
          capabilities: {
            ...baseBackendProfile.capabilities,
            ...(modelCompatibility
              ? {
                  thinkingLevelMap: {
                    ...baseBackendProfile.capabilities.thinkingLevelMap,
                    ...(modelCompatibility.thinkingLevelMap || {}),
                  },
                  ...(modelCompatibility.supportsStrictTools === undefined
                    ? {}
                    : { supportsStrictTools: modelCompatibility.supportsStrictTools }),
                  ...(modelCompatibility.supportsGrammarTools === undefined
                    ? {}
                    : { supportsGrammarTools: modelCompatibility.supportsGrammarTools }),
                }
              : {}),
          },
        }
      : undefined;
    if (backendProfile) {
      const supportedRouteCapabilities = new Set(backendRouteCapabilities(backendProfile));
      for (const capability of [
        'text',
        'structured_output',
        'tools',
        'vision',
        'streaming',
      ] as const) {
        if (!supportedRouteCapabilities.has(capability)) capabilitySet.delete(capability);
      }
      provenance.push({ source: 'backend-profile', field: `${mode}.capabilities` });
    }
    let resolvedThinkingLevel: { requested: ThinkingLevel; wireValue: string } | undefined;
    let constrainedSampling: ReturnType<typeof resolveConstrainedSampling> = {
      mode: 'disabled',
      reason: 'not-requested',
    };
    if (backendProfile) {
      const thinking = resolveThinkingLevel(backendProfile, input.thinkingLevel);
      if (!thinking.supported) {
        rejectedCandidates.push({
          profile: profileRef,
          reason: `thinking level ${input.thinkingLevel} is unavailable: ${thinking.reason}`,
        });
        continue;
      }
      if (input.thinkingLevel && thinking.wireValue) {
        resolvedThinkingLevel = {
          requested: input.thinkingLevel,
          wireValue: thinking.wireValue,
        };
      }
      try {
        constrainedSampling = resolveConstrainedSampling(input.constrainedSampling, {
          supportsStrictTools: backendProfile.capabilities.supportsStrictTools,
          supportsGrammarTools: backendProfile.capabilities.supportsGrammarTools,
        });
      } catch (error) {
        rejectedCandidates.push({
          profile: profileRef,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
    }
    if (!toolsEnabled || allowedTools.length === 0) capabilitySet.delete('tools');
    const capabilities = Array.from(capabilitySet);
    const missing = required.filter((capability) => !capabilities.includes(capability));
    if (missing.length > 0) {
      rejectedCandidates.push({
        profile: profileRef,
        reason: `missing capabilities: ${missing.join(', ')}`,
      });
      continue;
    }
    const sampling = resolveSamplingParams({
      mode,
      sampling: mergeSampling(
        base.sampling,
        rolePolicy.sampling,
        roleUser?.sampling,
        overlay?.sampling,
        input.sampling
      ),
      policy,
    });
    if (binding)
      provenance.push({
        source: 'override',
        field: input.requestedProfile ? 'request.profile' : `env/user.role.${role}`,
      });
    if (overlay) provenance.push({ source: 'user', field: `profiles.${profileRef}` });
    if (operatorSelection && mode === operatorSelection.provider) {
      provenance.push({ source: 'operator-selection', field: 'llm-selection.json' });
    }
    return {
      role,
      profileRef,
      mode: mode as ReasoningBackendMode,
      model,
      adapter: adapter.adapter,
      capabilities,
      toolsEnabled,
      allowedTools,
      parameters: sampling,
      ...(resolvedThinkingLevel ? { thinkingLevel: resolvedThinkingLevel } : {}),
      constrainedSampling,
      limits: {
        contextWindowTokens: overlay?.context_window_tokens ?? base.context_window_tokens,
        maxCompletionTokens: overlay?.max_completion_tokens ?? base.max_completion_tokens,
        timeoutMs: overlay?.timeout_ms ?? base.timeout_ms ?? 60000,
      },
      candidates,
      governance: {
        dataTier: getReasoningPayloadScope()?.tier || 'confidential',
        egress: 'enforced',
        spend: 'enforced',
      },
      provenance,
      ...(backendProfile
        ? {
            backendProfile: {
              transport: backendProfile.transport,
              capabilities: backendProfile.capabilities,
              utility_fit: backendProfile.utility_fit,
            },
          }
        : {}),
      rejectedCandidates,
      failover: policy.fallback,
    };
  }
  throw new ReasoningSelectionError(
    'unavailable',
    `No usable reasoning route for role ${role}. Rejected: ${rejectedCandidates.map((x) => `${x.profile} (${x.reason})`).join('; ')}`,
    rejectedCandidates
  );
}

export class ReasoningSelectionError extends Error {
  constructor(
    public readonly reasonCode: 'conflict' | 'unavailable' | 'invalid',
    message: string,
    public readonly rejectedCandidates: Array<{ profile: string; reason: string }> = []
  ) {
    super('[REASONING_SELECTION_' + reasonCode.toUpperCase() + '] ' + message);
    this.name = 'ReasoningSelectionError';
  }
}

function selectionTargetProfile(
  selection: ReasoningRoleSelection,
  policy: ReasoningRoutePolicy,
  user: ReasoningRouteUserConfig,
  role: string
): string {
  if (selection.profile) return selection.profile;
  const profiles = { ...policy.profiles, ...user.profiles };
  return (
    [...(policy.roles[role]?.candidates || []), ...Object.keys(profiles)].find(
      (ref) => profiles[ref]?.mode === selection.runtime_mode
    ) || 'selection-' + role
  );
}

function sameSelectionModel(left: string, right: string, adapter: RuntimeAdapterConfig): boolean {
  try {
    return (
      resolveAndValidateModel({ model: left, adapter, profile: 'selection' }) ===
      resolveAndValidateModel({ model: right, adapter, profile: 'selection' })
    );
  } catch {
    return false;
  }
}

function constrainTaskModelRoutes(
  input: ResolveReasoningRouteInput,
  advisoryModel: string,
  baseline: ResolvedReasoningRoute[]
): ResolvedReasoningRoute[] {
  const scope = input.scope ?? currentScope();
  const backendPolicy = resolveScopedBackendPolicy(
    input.backendPolicy ?? loadReasoningBackendPolicy(),
    scope
  );
  const routes = baseline.filter((route) =>
    backendPolicy.allowed_modes.includes(route.mode as ReasoningBackendMode)
  );
  const first = routes[0];
  if (!first)
    throw new ReasoningSelectionError('unavailable', 'No task route is allowed in this scope');
  const env = input.env ?? process.env;
  const user = input.userConfig ?? loadReasoningRouteUserConfig();
  const role = user.roles?.[first.role];
  const basePolicy = input.policy ?? loadReasoningRoutePolicy();
  const policy = resolveScopedReasoningRoutePolicy(basePolicy, scope);
  const pin =
    input.brokerPin === undefined ? readPinFile().pins['reasoning-backend'] : input.brokerPin;
  const envMode = envText(env, 'KYBERION_REASONING_BACKEND');
  const preservePolicyOrder = Boolean(
    input.requestedMode ||
    input.requestedProfile ||
    requestedBinding(first.role, env) ||
    policy.roles[first.role] !== basePolicy.roles[first.role] ||
    policy.profiles[first.profileRef]?.model !== basePolicy.profiles[first.profileRef]?.model ||
    policy.profiles[first.profileRef]?.model_ref !==
      basePolicy.profiles[first.profileRef]?.model_ref ||
    role?.profile ||
    role?.candidates ||
    (first.selection && first.selection.requested.mode !== 'auto') ||
    first.provenance.some(({ source }) => source === 'operator-selection' || source === 'user')
  );
  const exact = Boolean(input.requestedModel);
  if (!exact && preservePolicyOrder && !pin && !envMode) return routes;
  // Legacy routes do not carry a selection object. Retain host constraints
  // even when the model router would otherwise prefer a different provider.
  const withModel = (route: ResolvedReasoningRoute, model: string): ResolvedReasoningRoute => ({
    ...route,
    model,
    ...(route.selection
      ? { selection: { ...route.selection, effective: { ...route.selection.effective, model } } }
      : {}),
  });
  const bindModel = (route: ResolvedReasoningRoute, model: string) => {
    const resolved = resolveAndValidateModel({
      model,
      adapter: policy.runtime_adapters[route.mode]!,
      profile: route.profileRef,
    });
    if (exact && resolved !== route.model)
      throw new ReasoningSelectionError(
        'conflict',
        'Requested model conflicts with the host model binding'
      );
    return resolved ? withModel(route, resolved) : route;
  };
  if (pin || envMode) {
    const envRuntime = envMode ? backendPolicy.mode_aliases[envMode] || envMode : undefined;
    const matchesRuntime = (mode: string) => {
      const runtime = mode as ReasoningBackendMode;
      const provider = getReasoningProviderDescriptor(runtime)?.provider;
      return (
        backendPolicy.allowed_modes.includes(runtime) &&
        (!envRuntime || envRuntime === runtime || envRuntime === provider) &&
        (!pin || pin.provider === runtime || pin.provider === provider)
      );
    };
    let bound = routes.filter((route) => matchesRuntime(route.mode));
    if (!bound.length && preservePolicyOrder) {
      throw new ReasoningSelectionError(
        'conflict',
        'Explicit runtime or profile conflicts with the host runtime binding'
      );
    }
    if (!bound.length) {
      // A host can explicitly bind a registered profile outside the role's
      // default candidate list. Apply its usual capability/eligibility checks.
      const profile = Object.entries(policy.profiles).find(([, value]) =>
        matchesRuntime(value.mode)
      );
      if (profile)
        bound = resolveBaseRouteCandidates({
          ...input,
          requestedProfile: profile[0],
          requestedMode: profile[1].mode,
        }).filter((route) => matchesRuntime(route.mode));
    }
    if (!bound.length)
      throw new ReasoningSelectionError(
        'unavailable',
        'No eligible task route matches the host runtime binding'
      );
    return bound.map((route) => {
      const envModel = modelFromRuntimeEnv(route.mode, env);
      if (
        pin?.modelId &&
        envModel &&
        !sameSelectionModel(pin.modelId, envModel, policy.runtime_adapters[route.mode]!)
      )
        throw new ReasoningSelectionError(
          'conflict',
          'Broker and environment model bindings conflict'
        );
      const bound = envModel ? bindModel(route, envModel) : route;
      return pin?.modelId ? bindModel(bound, pin.modelId) : bound;
    });
  }
  const hostModel = modelFromRuntimeEnv(first.mode, env);
  if (hostModel) {
    return [bindModel(first, hostModel), ...routes.slice(1)];
  }
  if (exact)
    return routes.map((route) => {
      const envModel = modelFromRuntimeEnv(route.mode, env);
      return envModel ? bindModel(route, envModel) : route;
    });
  const candidate = loadModelRegistry().models.find((entry) => entry.model_id === advisoryModel);
  if (!candidate || candidate.status === 'blocked' || candidate.status === 'deprecated')
    return routes;
  const compatible = routes.filter(
    (route) =>
      policy.runtime_adapters[route.mode]?.selection?.model_provider === candidate.provider &&
      policy.profiles[route.profileRef]?.model === basePolicy.profiles[route.profileRef]?.model &&
      policy.profiles[route.profileRef]?.model_ref ===
        basePolicy.profiles[route.profileRef]?.model_ref &&
      !user.profiles?.[route.profileRef]?.model &&
      !user.profiles?.[route.profileRef]?.model_ref
  );
  const ordered = [
    ...compatible.map((route) => {
      const bound = modelFromRuntimeEnv(route.mode, env);
      const model = bound
        ? resolveAndValidateModel({
            model: bound,
            adapter: policy.runtime_adapters[route.mode]!,
            profile: route.profileRef,
          })
        : advisoryModel;
      return model ? withModel(route, model) : route;
    }),
    ...routes.filter((route) => !compatible.includes(route)),
  ];
  const candidates = ordered.map((route) => route.profileRef);
  return ordered.map((route) => ({ ...route, candidates }));
}

/** All eligible routes, in execution order. Fixed selection always yields exactly one. */
export function resolveReasoningRouteCandidates(
  input: ResolveReasoningRouteInput = {}
): ResolvedReasoningRoute[] {
  if (input.advisoryModel && !input.requestedModel) {
    const { advisoryModel, ...request } = input;
    return constrainTaskModelRoutes(request, advisoryModel, resolveBaseRouteCandidates(request));
  }
  const exact = input.requestedModel && resolveRegisteredModelId(input.requestedModel);
  if (exact) {
    const request = { ...input, requestedModel: exact };
    let routes: ResolvedReasoningRoute[];
    try {
      routes = resolveBaseRouteCandidates(request);
    } catch (error) {
      // With a hard model, every default candidate may be incompatible before
      // the host's explicit runtime outside the default list is considered.
      const pin =
        input.brokerPin === undefined ? readPinFile().pins['reasoning-backend'] : input.brokerPin;
      if (
        !(error instanceof ReasoningSelectionError) ||
        error.reasonCode !== 'unavailable' ||
        input.requestedMode ||
        input.requestedProfile ||
        (!pin && !envText(input.env ?? process.env, 'KYBERION_REASONING_BACKEND'))
      )
        throw error;
      const unpinned = { ...request, requestedModel: undefined, advisoryModel: undefined };
      const [host] = constrainTaskModelRoutes(
        unpinned,
        exact,
        resolveBaseRouteCandidates(unpinned)
      );
      if (!host) throw error;
      routes = resolveBaseRouteCandidates({
        ...request,
        requestedProfile: host.profileRef,
        requestedMode: host.mode,
      });
    }
    return constrainTaskModelRoutes(request, exact, routes);
  }
  return resolveBaseRouteCandidates(input);
}

function resolveBaseRouteCandidates(input: ResolveReasoningRouteInput): ResolvedReasoningRoute[] {
  if (reasoningRoleInheritsDefault(input))
    return resolveBaseRouteCandidates({ ...input, role: 'default' });
  const policy = resolveScopedReasoningRoutePolicy(
    input.policy ?? loadReasoningRoutePolicy(),
    input.scope ?? currentScope()
  );
  const role = normalizeReasoningRole(input.role, policy);
  const user = input.userConfig ?? loadReasoningRouteUserConfig();
  const selection = user.roles?.[role]?.selection;
  if (!selection) {
    const initial = resolveLegacyReasoningRoute(input);
    const routes = [initial];
    for (const profile of initial.candidates) {
      if (profile === initial.profileRef) continue;
      try {
        routes.push(resolveLegacyReasoningRoute({ ...input, requestedProfile: profile }));
      } catch {
        // An invalid legacy fallback must not discard a usable primary.
      }
    }
    return routes;
  }
  validateReasoningRouteUserConfig(user);
  const env = input.env ?? process.env;
  const backendPolicy = resolveScopedBackendPolicy(
    input.backendPolicy ?? loadReasoningBackendPolicy(),
    input.scope ?? currentScope()
  );
  const readiness = input.readiness ?? peekReasoningSelectionReadiness(policy, env);
  const fixed = selection.mode === 'fixed';
  let fixedPinModel: string | undefined;
  const targetMode = selection.runtime_mode;
  const adapter = targetMode ? policy.runtime_adapters[targetMode] : undefined;
  const targetProfile =
    selection.mode === 'auto' ? undefined : selectionTargetProfile(selection, policy, user, role);
  const rejected: Array<{ profile: string; reason: string }> = [];
  const reject = (profile: string, reason: string) => rejected.push({ profile, reason });
  const cleanUser: ReasoningRouteUserConfig = {
    ...user,
    roles: { ...user.roles, [role]: { ...user.roles?.[role], selection: undefined } },
    profiles: { ...user.profiles },
  };
  const envBinding = requestedBinding(role, env);
  const envMode = envText(env, 'KYBERION_REASONING_BACKEND');
  const canonicalMode = (mode: string) => backendPolicy.mode_aliases[mode] || mode;
  const hasRequest = Boolean(input.requestedProfile || input.requestedMode || input.requestedModel);
  const hasEnvironment = Boolean(envBinding || envMode);
  const source: ReasoningSelectionDecision['source'] = fixed
    ? 'user'
    : hasRequest
      ? 'request'
      : hasEnvironment
        ? 'env'
        : selection.mode === 'auto'
          ? 'policy'
          : 'user';

  if (fixed) {
    if (
      envText(env, 'KYBERION_HARNESS_SUBAGENT') === '1' ||
      envText(env, 'KYBERION_IN_SESSION_SUBAGENT') === '1'
    ) {
      throw new ReasoningSelectionError(
        'conflict',
        'Fixed reasoning is unsupported while independent subagent dispatch is enabled'
      );
    }
    if (selection.model && targetMode === 'agy-cli') {
      throw new ReasoningSelectionError(
        'invalid',
        'Agy runtime does not support an exact model override'
      );
    }
    if (!targetMode || !adapter) {
      throw new ReasoningSelectionError('invalid', 'Fixed runtime is not registered');
    }
    const pin =
      input.brokerPin === undefined ? readPinFile().pins['reasoning-backend'] : input.brokerPin;
    const descriptor = getReasoningProviderDescriptor(targetMode as ReasoningBackendMode);
    if (pin && pin.provider !== targetMode && pin.provider !== descriptor?.provider) {
      throw new ReasoningSelectionError(
        'conflict',
        'Capability broker provider pin conflicts with fixed runtime'
      );
    }
    fixedPinModel = pin?.modelId;
    if (
      pin?.modelId &&
      selection.model &&
      !sameSelectionModel(selection.model, pin.modelId, adapter)
    ) {
      throw new ReasoningSelectionError(
        'conflict',
        'Capability broker model pin conflicts with exact fixed model'
      );
    }
    const constrainedModel = selection.model || fixedPinModel;
    if (
      (input.requestedMode && canonicalMode(input.requestedMode) !== targetMode) ||
      (envMode && canonicalMode(envMode) !== targetMode)
    ) {
      throw new ReasoningSelectionError(
        'conflict',
        'Fixed runtime conflicts with request or environment backend'
      );
    }
    for (const binding of [input.requestedProfile, envBinding].filter(Boolean) as string[]) {
      const parsed = parseBinding(binding);
      const profile = parsed.profile
        ? { ...policy.profiles[parsed.profile], ...user.profiles?.[parsed.profile] }
        : undefined;
      const mode = parsed.mode || profile?.mode;
      const model = parsed.model;
      if (
        !mode ||
        canonicalMode(mode) !== targetMode ||
        (selection.profile && parsed.profile && parsed.profile !== selection.profile) ||
        (constrainedModel && model && !sameSelectionModel(constrainedModel, model, adapter))
      ) {
        throw new ReasoningSelectionError(
          'conflict',
          'Fixed target conflicts with requested profile or environment binding'
        );
      }
    }
    if (constrainedModel) {
      for (const model of [
        input.requestedModel,
        ...[...reasoningProviderModelEnvKeys(targetMode), 'KYBERION_REASONING_MODEL'].map((key) =>
          envText(env, key)
        ),
      ].filter(Boolean) as string[]) {
        if (!sameSelectionModel(constrainedModel, model, adapter)) {
          throw new ReasoningSelectionError(
            'conflict',
            'Fixed or broker-pinned model conflicts with request or environment model'
          );
        }
      }
    }
  }

  const requests: Array<{ profile: string; model?: string; target: boolean }> = [];
  const honorTarget = selection.mode !== 'auto' && (fixed || (!hasRequest && !hasEnvironment));
  if (honorTarget && targetProfile) {
    requests.push({
      profile: targetProfile,
      model: selection.model || fixedPinModel || (fixed ? input.requestedModel : undefined),
      target: true,
    });
  }
  if (!fixed) {
    try {
      const initial = resolveLegacyReasoningRoute({
        ...input,
        policy,
        userConfig: cleanUser,
        requestedMode: input.requestedMode || (envMode ? canonicalMode(envMode) : undefined),
      });
      for (const profile of initial.candidates) {
        // Preserve the same profile with its normal model as a disclosed preferred fallback.
        requests.push({ profile, model: input.requestedModel, target: false });
      }
    } catch (error) {
      reject('automatic', error instanceof Error ? error.message : String(error));
    }
  }

  const routes: ResolvedReasoningRoute[] = [];
  const seen = new Set<string>();
  for (const request of requests) {
    try {
      let candidateUser = cleanUser;
      if (request.target) {
        const descriptor = getReasoningProviderDescriptor(targetMode as ReasoningBackendMode);
        if (!adapter || !descriptor) throw new Error('Requested runtime has no governed provider');
        if (selection.provider && descriptor.provider !== selection.provider) {
          throw new Error('Requested provider does not match the runtime descriptor');
        }
        const profile = {
          ...policy.profiles[request.profile],
          ...user.profiles?.[request.profile],
        };
        if (selection.profile && !profile.mode) throw new Error('Requested profile does not exist');
        if (profile.mode && profile.mode !== targetMode)
          throw new Error('Requested profile uses another runtime');
        candidateUser = {
          ...cleanUser,
          profiles: {
            ...cleanUser.profiles,
            [request.profile]: {
              ...profile,
              mode: targetMode,
              ...(request.model ? { model: request.model } : {}),
            },
          },
        };
      }
      const route = resolveLegacyReasoningRoute({
        ...input,
        role,
        policy,
        userConfig: candidateUser,
        requestedProfile: request.target
          ? request.profile
          : input.requestedProfile || envBinding || request.profile,
        requestedMode: request.target
          ? targetMode
          : input.requestedMode || (envMode ? canonicalMode(envMode) : undefined),
        requestedModel: request.model,
      });
      if (!backendPolicy.allowed_modes.includes(route.mode as ReasoningBackendMode)) {
        throw new Error('Runtime is denied by scoped backend policy');
      }
      const routeAdapter = policy.runtime_adapters[route.mode]!;
      const registered = route.model
        ? loadModelRegistry().models.find((entry) => entry.model_id === route.model)
        : undefined;
      if (
        registered &&
        routeAdapter.selection?.model_provider &&
        registered.provider !== routeAdapter.selection.model_provider
      ) {
        throw new Error('Model provider is incompatible with the selected runtime');
      }
      if (route.model && route.mode === 'stub')
        throw new Error('Stub runtime does not execute models');
      if (!readiness[route.mode]?.available) {
        throw new Error(readiness[route.mode]?.reason || 'No cached runtime readiness evidence');
      }
      const key = route.mode + ':' + (route.model || '');
      if (seen.has(key)) continue;
      seen.add(key);
      const fallback = selection.mode === 'preferred' && honorTarget && !request.target;
      const reasonCode = fallback
        ? 'fallback'
        : source === 'request' || source === 'env'
          ? 'overridden'
          : selection.mode === 'auto'
            ? 'automatic'
            : 'selected';
      const reason = fallback
        ? 'Preferred target was unavailable or ineligible; an eligible fallback is selected'
        : reasonCode === 'overridden'
          ? 'Request and environment constraints take precedence over the preference'
          : fixed
            ? selection.model
              ? 'Fixed runtime and exact model selected; fallback is disabled'
              : fixedPinModel
                ? 'Fixed runtime selected; the capability broker policy pins the exact model; fallback is disabled'
                : 'Fixed runtime selected; model follows normal model resolution; runtime fallback is disabled'
            : selection.mode === 'auto'
              ? 'Automatic policy route selected using cached readiness'
              : 'Preferred target is eligible and selected first';
      route.selection = {
        requested: selection,
        effective: {
          profile: route.profileRef,
          runtime_mode: route.mode,
          provider: getReasoningProviderDescriptor(route.mode as ReasoningBackendMode)?.provider,
          ...(route.model ? { model: route.model } : {}),
        },
        source,
        reason,
        reasonCode,
        fallback,
        modelPinned: fixed && Boolean(selection.model || fixedPinModel),
      };
      routes.push(route);
    } catch (error) {
      reject(request.profile, error instanceof Error ? error.message : String(error));
      if (fixed) break;
    }
  }
  if (!routes.length) {
    throw new ReasoningSelectionError(
      'unavailable',
      'No eligible runtime satisfies the selection',
      rejected
    );
  }
  for (const route of routes) {
    route.candidates = routes.map((candidate) => candidate.profileRef);
    route.rejectedCandidates = [...rejected, ...route.rejectedCandidates];
    if (fixed) route.failover = { ...route.failover, max_attempts: 1, max_in_place_retries: 0 };
  }
  return routes;
}

export function resolveReasoningRoute(
  input: ResolveReasoningRouteInput = {}
): ResolvedReasoningRoute {
  if (
    input.advisoryModel ||
    (input.requestedModel && resolveRegisteredModelId(input.requestedModel))
  )
    return resolveReasoningRouteCandidates(input)[0]!;
  if (reasoningRoleInheritsDefault(input))
    return resolveReasoningRoute({ ...input, role: 'default' });
  const user = input.userConfig ?? loadReasoningRouteUserConfig();
  const role = normalizeReasoningRole(input.role, input.policy);
  if (!user.roles?.[role]?.selection)
    return resolveLegacyReasoningRoute({ ...input, userConfig: user });
  return resolveReasoningRouteCandidates({ ...input, userConfig: user })[0]!;
}

/** Apply tenant -> organization -> project overlays; the later layer is more specific. */
export function resolveScopedReasoningRoutePolicy(
  policy: ReasoningRoutePolicy,
  scope?: ScopeContext
): ReasoningRoutePolicy {
  const layers = [
    scope?.tenant_slug ? policy.tenant_overrides?.[scope.tenant_slug] : undefined,
    scope?.organization_id ? policy.organization_overrides?.[scope.organization_id] : undefined,
    scope?.project_id ? policy.project_overrides?.[scope.project_id] : undefined,
  ].filter(Boolean) as ReasoningRouteOverlay[];
  return layers.reduce<ReasoningRoutePolicy>((resolved, layer) => {
    const roles = { ...resolved.roles };
    for (const [role, overlay] of Object.entries(layer.roles || {})) {
      roles[role] = {
        ...(roles[role] || { candidates: [] }),
        inherit_default: false,
        ...overlay,
      } as RoleRouteConfig;
    }
    const profiles = { ...resolved.profiles };
    for (const [profile, overlay] of Object.entries(layer.profiles || {})) {
      profiles[profile] = {
        ...(profiles[profile] || { mode: '' }),
        ...overlay,
      } as RuntimeProfileConfig;
    }
    return { ...resolved, roles, profiles };
  }, policy);
}

const PERMISSION_RANK: Record<'readonly' | 'edit' | 'full', number> = {
  readonly: 0,
  edit: 1,
  full: 2,
};

function modeForProvider(policy: ReasoningRoutePolicy, provider: string): string | undefined {
  const normalized = provider.trim().toLowerCase();
  return Object.values(policy.profiles).find((profile) => {
    if (profile.mode === normalized) return true;
    const modeProvider = profile.mode.split('-')[0];
    return modeProvider === normalized;
  })?.mode;
}

function profileForBinding(
  policy: ReasoningRoutePolicy,
  binding: ReasoningRouteBinding
): string | undefined {
  if (binding.profile) return binding.profile;
  const mode =
    binding.mode || (binding.provider ? modeForProvider(policy, binding.provider) : undefined);
  if (!mode) return undefined;
  return Object.entries(policy.profiles).find(([, profile]) => profile.mode === mode)?.[0];
}

/** Resolve Takt-style step routing onto Kyberion's governed profile resolver. */
export function resolveStepReasoningRoute(input: {
  stepId: string;
  step?: ReasoningRouteBinding & {
    tags?: string[];
    promotion?: Array<
      ReasoningRouteBinding & { after_failures?: number; after_iterations?: number }
    >;
  };
  tags?: string[];
  persona?: string;
  pipelineProfile?: string;
  failures?: number;
  iterations?: number;
  env?: NodeJS.ProcessEnv;
  policy?: ReasoningRoutePolicy;
}): ResolvedStepReasoningRoute {
  const policy = input.policy ?? loadReasoningRoutePolicy();
  const env = input.env ?? process.env;
  const floor = policy.permission_floor ?? 'readonly';
  const provenance: string[] = [];
  let binding: ReasoningRouteBinding | undefined;
  let source: ResolvedStepReasoningRoute['source'] = 'policy';

  const envBinding =
    envText(env, 'KYBERION_REASONING_PROFILE') || envText(env, 'KYBERION_REASONING_BACKEND');
  if (envBinding) {
    binding = envBinding.startsWith('profile:')
      ? { profile: envBinding.slice('profile:'.length) }
      : { mode: envBinding };
    source = 'env';
    provenance.push('env');
  }
  if (!binding && input.step?.promotion?.length) {
    const eligible = input.step.promotion.filter(
      (candidate) =>
        (candidate.after_failures === undefined ||
          (input.failures ?? 0) >= candidate.after_failures) &&
        (candidate.after_iterations === undefined ||
          (input.iterations ?? 0) >= candidate.after_iterations)
    );
    const promotion = eligible[eligible.length - 1];
    if (promotion) {
      binding = promotion;
      source = 'promotion';
      provenance.push(`promotion:${eligible.length}`);
    }
  }
  if (
    !binding &&
    input.step &&
    (input.step.profile ||
      input.step.mode ||
      input.step.provider ||
      input.step.model ||
      input.step.permission_mode)
  ) {
    binding = input.step;
    source = 'step';
    provenance.push('step');
  }
  if (!binding) {
    const routed = policy.routing?.steps?.[input.stepId];
    if (routed) {
      binding = routed;
      source = 'routing.step';
      provenance.push(`routing.steps.${input.stepId}`);
    }
  }
  if (!binding) {
    for (const tag of input.tags || input.step?.tags || []) {
      const routed = policy.routing?.tags?.[tag];
      if (routed) {
        binding = routed;
        source = 'routing.tag';
        provenance.push(`routing.tags.${tag}`);
        break;
      }
    }
  }
  if (!binding && input.persona && policy.routing?.personas?.[input.persona]) {
    binding = policy.routing.personas[input.persona];
    source = 'routing.persona';
    provenance.push(`routing.personas.${input.persona}`);
  }
  if (!binding && input.pipelineProfile) {
    binding = { profile: input.pipelineProfile };
    source = 'pipeline';
    provenance.push('pipeline');
  }

  const requestedPermission = binding?.permission_mode ?? 'readonly';
  if (PERMISSION_RANK[requestedPermission] < PERMISSION_RANK[floor]) {
    throw new Error(
      `[REASONING_PERMISSION_FLOOR] step=${input.stepId} requested=${requestedPermission} floor=${floor}`
    );
  }
  const profile = profileForBinding(policy, binding || {});
  // A persona is only used as the reasoning role when the policy actually
  // defines that role. Other personas (the `unknown` sentinel, or authority
  // personas such as `worker`) fall back to `default` instead of failing the
  // step with `Unknown reasoning role`.
  const role = input.persona && isReasoningRole(input.persona, policy) ? input.persona : 'default';
  const route = resolveReasoningRoute({
    role,
    ...(profile ? { requestedProfile: profile } : {}),
    ...(binding?.mode ? { requestedMode: binding.mode as ReasoningBackendMode } : {}),
    ...(binding?.model ? { requestedModel: binding.model } : {}),
    env,
    policy,
  });
  return {
    profile: route.profileRef,
    mode: route.mode,
    ...(route.model ? { model: route.model } : {}),
    permission_mode: requestedPermission,
    capability_profile:
      binding?.capability_profile ||
      (requestedPermission === 'readonly' ? 'explorer' : 'implementer'),
    source,
    provenance: [
      ...provenance,
      ...route.provenance.map((entry) => `${entry.source}:${entry.field}`),
    ],
  };
}

export function _resetReasoningRoutePolicyCacheForTests(): void {
  reasoningRoutePolicyCatalog.reset();
  reasoningRouteUserConfigCatalog.reset();
  validateUserConfigFn = null;
}
