import {
  registerTaskBackendFactory,
  registerTaskReasoningBackendFactory,
} from '../workforce/task-execution-port.js';
import { constructTaskReasoningBackend } from './reasoning-task-backend.js';
import { installLocalCredentialAllocations } from '../secret/credential-allocations.js';

registerTaskBackendFactory((mode) => buildReasoningBackendForMode(mode)?.backend);
registerTaskReasoningBackendFactory((options) => buildTaskReasoningBackend(options));
installLocalCredentialAllocations();

/**
 * Reasoning Bootstrap — installs a real reasoning / intent-extraction /
 * voice backend at startup based on the configured mode.
 *
 * Modes (selected by `KYBERION_REASONING_BACKEND` env var, or explicit
 * `options.mode`):
 *
 *   `claude-agent`  — use @anthropic-ai/claude-agent-sdk (sub-agent delegation,
 *                     CLI-harness coordination model). Auth can be inherited
 *                     from the surrounding interactive session when available.
 *   `anthropic`     — use @anthropic-ai/sdk directly. Requires ANTHROPIC_API_KEY.
 *   `openrouter`    — use OpenRouter's OpenAI-compatible API. Requires
 *                     OPENROUTER_API_KEY or KYBERION_OPENROUTER_KEY.
 *   `nemotron-api`  — use an OpenAI-compatible Nemotron endpoint.
 *   `local`         — use a local OpenAI-compatible server on localhost.
 *   `stub`          — keep deterministic stubs. Offline/dev default.
 *
 *   `gemini-api`  — use the Google AI Studio Gemini REST API. Requires
 *                   KYBERION_GEMINI_API_KEY, GEMINI_API_KEY, or GOOGLE_API_KEY.
 *   `grok-api`    — use the xAI Grok REST API (OpenAI-compatible). Requires
 *                   XAI_API_KEY or KYBERION_GROK_API_KEY.
 *
 * Auto-selection when mode is unset:
 *   - If ANTHROPIC_API_KEY / KYBERION_GEMINI_API_KEY / GEMINI_API_KEY /
 *     KYBERION_NEMOTRON_URL / KYBERION_LOCAL_LLM_URL / OPENROUTER_API_KEY /
 *     KYBERION_OPENROUTER_KEY are present, the first matching policy rule wins.
 *   - OpenRouter model selection defaults to the zero-cost `openrouter/free`
 *     router. Pinned free models or paid models must be declared through the
 *     OpenRouter model policy; paid inference requires an explicit
 *     `KYBERION_OPENROUTER_COST_POLICY=paid-allowed` opt-in.
 *   - Otherwise → prefer the authenticated Claude CLI, then Grok, Codex, AGY,
 *     and Copilot, then Cursor, then OpenCode through the governed provider fallback chain. The legacy
 *     `gemini-cli` adapter remains available for explicit / Enterprise
 *     configurations but is not auto-selected.
 *
 * Override explicitly via env var to pin behavior:
 *   KYBERION_REASONING_BACKEND=claude-cli      (recommended local CLI)
 *   KYBERION_REASONING_BACKEND=anthropic       (standalone with API key)
 *   KYBERION_REASONING_BACKEND=stub            (offline / testing)
 */

import { logger } from '../core.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import {
  credentialBindingReadiness,
  assertCredentialOwner,
  type CredentialIdentity,
} from '../foundation/credential-binding.js';
import type Anthropic from '@anthropic-ai/sdk';
import { clearReasoningDegraded, markReasoningDegraded } from './reasoning-degradation.js';
import { loadLlmSelectionPreferences } from './llm-selection-preferences.js';
import { initializeAdapterDefaultPreferences } from '../actuator/adapter-default-selection.js';
import type { OpenAiCompatibleBackendOverrides } from '../provider/openai-compatible-backend.js';
import {
  CHAIN_GATING_EXEMPT_PROVIDERS,
  modeHasPlaceholderFallback,
} from '../provider/provider-binary-map.js';
import { buildOpenAiCompatibleProviderBundle } from './reasoning-openai-compatible-provider.js';
import { buildCliProviderBundle } from './reasoning-cli-provider.js';
import { buildApiProviderBundle } from './reasoning-api-provider.js';
import {
  buildFailoverReasoningBackend,
  buildRoleAwareReasoningBackend,
  hasRegisteredReasoningBackend,
  registerReasoningBackend,
  resetReasoningBackend,
} from './reasoning-backend.js';
import type { ReasoningBackend } from './reasoning-backend-contracts.js';
import {
  buildFailoverIntentExtractor,
  registerIntentExtractor,
  resetIntentExtractor,
} from '../intent/intent-extractor.js';
import {
  buildFailoverVoiceBridge,
  registerVoiceBridge,
  resetVoiceBridge,
} from '../voice/voice-bridge.js';
import { installAvailableSpeechToTextBridges } from '../voice/speech-to-text-bridge.js';
import { installAppleSpeechToTextBridgeIfAvailable } from '../provider/apple-intelligence-bridge.js';
import {
  installShellDeploymentAdapterFromConfigIfAvailable,
  installShellDeploymentAdapterIfAvailable,
} from '../actuator/deployment-adapter.js';
import { installAuditForwarderIfAvailable } from '../governance/audit-forwarder.js';
import { installSecretResolverIfAvailable } from '../secret/secret-resolver.js';
import { installPythonVoiceBridgeIfAvailable } from '../voice/python-voice-bridge.js';
import { installEmbeddingBackendIfAvailable } from './embedding-bootstrap.js';
import { discoverProviders } from '../provider/provider-discovery.js';
import { cliModeAbsentFromDiscovery, isCliDiscoveryMode } from './cli-mode-presence.js';
import { discoverReasoningEndpoints } from './reasoning-endpoint-discovery.js';
import {
  loadProviderCapabilityRegistry,
  peekProviderCapabilityRegistry,
} from '../provider/provider-capability-registry.js';
import { resolveProviderDecision } from '../provider/capability-broker.js';
import { auditChain } from '../governance/audit-chain.js';
import {
  loadReasoningBackendPolicy,
  normalizeReasoningBackendMode as normalizeReasoningBackendModeFromPolicy,
  resolveReasoningBackendSelectionFromContext,
  type ReasoningBackendMode,
} from './reasoning-backend-policy.js';

function kyberionEnv(name: string): string | undefined {
  return getRegisteredEnvText(name);
}
import {
  loadReasoningRoutePolicy,
  reasoningRoleInheritsDefault,
  loadReasoningRouteUserConfig,
  resolveReasoningRoute,
  resolveReasoningRouteCandidates,
  ReasoningSelectionError,
  resolveSamplingParams,
  type SamplingParams,
} from './reasoning-route-resolver.js';
import {
  buildRegisteredReasoningProvider,
  getReasoningProviderDescriptor,
  listReasoningProviderModes,
  type ReasoningProviderRuntimeBundle,
} from './reasoning-provider-registry.js';

import {
  bindFixedReasoningBackend,
  bindReasoningRequestTimeout,
  reasoningSelectionWireModel,
} from './reasoning-fixed-binding.js';

export type { ReasoningBackendMode } from './reasoning-backend-policy.js';
import { registerInstalledReasoningModeReader } from './installed-reasoning-mode.js';

let installed = false;
let installedMode: ReasoningBackendMode | null = null;
let installedIdentity: CredentialIdentity | undefined;
// Long-lived hosts re-select the chain on a timer; an identical re-install is
// routine heartbeat, not news — log it at debug so the file sink stays quiet.
let lastLoggedChainSignature: string | null = null;
let lastBrokerSelection: {
  resolvedMode: ReasoningBackendMode;
  provider: string;
  pinned: boolean;
} | null = null;
let lastModeSelectionReason: string | null = null;

export function normalizeReasoningBackendMode(mode: ReasoningBackendMode): ReasoningBackendMode {
  return normalizeReasoningBackendModeFromPolicy(mode, loadReasoningBackendPolicy());
}

export interface InstallReasoningOptions {
  /** Explicit mode selection. Overrides KYBERION_REASONING_BACKEND env var. */
  mode?: ReasoningBackendMode;
  /** Override model for model-based backends. Defaults to the provider's standard model when omitted. */
  model?: string;
  /** A task-local routing hint applied only to an eligible automatic candidate. */
  advisoryModel?: string;
  /** Governed role/profile route; omitted preserves legacy automatic selection. */
  role?: string;
  profile?: string;
  samplingParams?: SamplingParams;
  toolsEnabled?: boolean;
  allowedTools?: import('./reasoning-route-resolver.js').ReasoningToolName[];
  contextWindowTokens?: number;
  maxCompletionTokens?: number;
  /** Per-request timeout for HTTP-based backends (e.g. OpenAI-compatible). */
  timeoutMs?: number;
  /**
   * Who bounds each request. `'route'` (default) races every prompt /
   * delegateTask against the route's `limits.timeoutMs` and rejects as soon as
   * the caller's signal fires, without waiting for the provider. `'caller'`
   * (task-local construction only) leaves that wrapper off and lets
   * `timeoutMs` override the route limit for the provider adapters: for
   * measurement callers (live conformance) that bound every call themselves
   * and must observe what the provider does after an abort, not the wrapper.
   */
  requestTimeout?: 'route' | 'caller';
  /** Pre-built Anthropic client (applies only to `anthropic` mode). */
  anthropicClient?: Anthropic;
  /** Explicit federation supplied by the trusted installation host. */
  openAiWorkloadIdentity?: import('openai/auth').WorkloadIdentity;
  /** Force install even if stub would be chosen otherwise (for tests). */
  force?: boolean;
  /** Re-scan provider availability instead of using the cached discovery snapshot. */
  refreshProviders?: boolean;
  /**
   * Declared credential need of the calling verb
   * (`libs/core/foundation/command-credential-policy.ts`). 'required' (default)
   * throws CREDENTIAL_BINDING_REQUIRED under a tenant scope without a binding.
   * 'degrading' instead leaves the deterministic stub chain in place and
   * returns false — the verb is responsible for tolerating credential absence
   * at point of use.
   */
  credentialRequirement?: import('../foundation/command-credential-policy.js').CredentialRequirement;
}

/** @deprecated Use InstallReasoningOptions */
export type InstallAnthropicOptions = InstallReasoningOptions;

function resolveMode(options: InstallReasoningOptions): ReasoningBackendMode {
  const discoveredProviders = discoverProviders(shouldRefreshProviders(options));
  const configuredEndpoints = discoverReasoningEndpoints().filter(
    (endpoint) => endpoint.configured
  );
  logger.debug(
    `[REASONING_ENDPOINT_DISCOVERY] Configured ${configuredEndpoints.length}: ${
      configuredEndpoints.map((endpoint) => endpoint.runtime).join(', ') || 'none'
    }`
  );
  const selection = resolveReasoningBackendSelectionFromContext({
    requestedMode: options.mode,
    env: process.env,
    providers: discoveredProviders,
    policy: loadReasoningBackendPolicy(),
  });
  lastModeSelectionReason = selection.reason;
  return selection.mode;
}

function applyOperatorLlmSelection(options: InstallReasoningOptions): InstallReasoningOptions {
  if (options.mode || kyberionEnv('KYBERION_REASONING_BACKEND')) return options;
  const selection = loadLlmSelectionPreferences();
  if (!selection || !REASONING_BACKEND_MODES.has(selection.provider as ReasoningBackendMode)) {
    return options;
  }
  return {
    ...options,
    mode: selection.provider as ReasoningBackendMode,
    model: options.model || selection.model_id,
  };
}

function brokerModeMatches(provider: string, mode: ReasoningBackendMode): boolean {
  return provider === mode || provider === getReasoningProviderDescriptor(mode)?.provider;
}

function providerForReasoningMode(mode: ReasoningBackendMode): string | undefined {
  return getReasoningProviderDescriptor(mode)?.provider;
}

type ReasoningRuntimeBundle = ReasoningProviderRuntimeBundle;

function openAiOverrides(
  options: InstallReasoningOptions,
  mode: string
): OpenAiCompatibleBackendOverrides {
  return {
    model: options.model,
    samplingParams: options.samplingParams
      ? resolveSamplingParams({ mode, sampling: options.samplingParams })
      : undefined,
    contextWindowTokens: options.contextWindowTokens,
    maxCompletionTokens: options.maxCompletionTokens,
    timeoutMs: options.timeoutMs,
    toolsEnabled: options.toolsEnabled,
    allowedTools: options.allowedTools,
  };
}

function buildReasoningRuntimeBundle(
  mode: ReasoningBackendMode,
  options: InstallReasoningOptions
): ReasoningRuntimeBundle | null {
  // Managed provider modules get the same governed bundle contract as built-ins.
  // A factory returning null deliberately falls through to the built-in adapter
  // so registration can add a mode-specific override without changing policy.
  const registeredBundle = buildRegisteredReasoningProvider(mode, options);
  if (registeredBundle) return registeredBundle;

  const provider = providerForReasoningMode(mode);
  if (
    !options.force &&
    isCliDiscoveryMode(mode) &&
    cliModeAbsentFromDiscovery(mode, provider, discoverProviders(false))
  ) {
    logger.debug(
      `[reasoning-bootstrap] skip mode=${mode}: provider discovery reports the CLI is not installed`
    );
    return null;
  }
  const openAiCompatibleBundle = buildOpenAiCompatibleProviderBundle({
    mode,
    provider,
    overrides: openAiOverrides(options, mode),
  });
  if (openAiCompatibleBundle !== undefined) return openAiCompatibleBundle;

  const cliBundle = buildCliProviderBundle({
    mode,
    provider,
    model: options.model,
    timeoutMs: options.timeoutMs,
    force: options.force,
  });
  if (cliBundle !== undefined) return cliBundle;

  return buildApiProviderBundle({
    mode,
    provider,
    model: options.model,
    force: options.force,
    anthropicClient: options.anthropicClient,
    openAiWorkloadIdentity: options.openAiWorkloadIdentity,
    samplingParams: options.samplingParams,
    toolsEnabled: options.toolsEnabled,
    allowedTools: options.allowedTools,
  });
}

/**
 * XP-01: narrow the failover chain using a provider-capability-registry
 * snapshot when one is available. This is opt-in and non-breaking by
 * construction: nothing in this repo populates the registry file as part of
 * normal bootstrap, so `peekProviderCapabilityRegistry` returns null (no
 * snapshot, no reprobe triggered here) and the chain is returned unchanged —
 * identical to pre-XP-01 behavior. `KYBERION_PROVIDER_CAPABILITY_ROUTING=0`
 * is an explicit kill-switch for environments that populate a registry file
 * but want the old fail-open behavior back.
 */
function filterChainByProviderCapability(
  chain: ReasoningRuntimeBundle[]
): ReasoningRuntimeBundle[] {
  if (kyberionEnv('KYBERION_PROVIDER_CAPABILITY_ROUTING') === '0') return chain;

  let snapshot: ReturnType<typeof peekProviderCapabilityRegistry>;
  try {
    snapshot = peekProviderCapabilityRegistry();
  } catch (err) {
    logger.warn(
      `[reasoning-bootstrap] provider-capability-registry peek failed (non-fatal, fail-open): ${err instanceof Error ? err.message : String(err)}`
    );
    return chain;
  }
  if (!snapshot || snapshot.length === 0) return chain;

  const byProvider = new Map(snapshot.map((entry) => [entry.provider_id, entry]));
  return chain.filter((candidate) => {
    const provider = providerForReasoningMode(candidate.mode);
    if (!provider) return true;
    const capability = byProvider.get(provider);
    if (!capability) return true;
    if (!capability.binary_found) {
      // A cached negative snapshot can describe the pnpm placeholder even
      // after the runtime shell probe selected a real fallback binary. Keep
      // the runtime-verified Claude candidate instead of waiting for TTL.
      if (modeHasPlaceholderFallback(candidate.mode)) {
        logger.warn(
          `[reasoning-bootstrap] retaining candidate mode=${candidate.mode} provider=${provider}: runtime shell probe selected a fallback binary while the capability snapshot reports binary_found=false (probed_at=${capability.probed_at})`
        );
        return true;
      }
      logger.debug(
        `[reasoning-bootstrap] excluding candidate mode=${candidate.mode} provider=${provider}: provider-capability-registry reports binary_found=false (probed_at=${capability.probed_at})`
      );
      return false;
    }
    // An auth probe failure is not a durable negative fact. For example,
    // `gh auth status` can briefly fail while the keyring refreshes, and the
    // persisted snapshot may remain inside its TTL after authentication has
    // recovered. Keep the candidate in that case and let the runtime
    // provider-local auth classification fail over to the next candidate.
    if (capability.authenticated === false && !capability.probe_error) {
      logger.debug(
        `[reasoning-bootstrap] excluding candidate mode=${candidate.mode} provider=${provider}: provider-capability-registry reports authenticated=false (probed_at=${capability.probed_at})`
      );
      return false;
    }
    if (capability.authenticated === false && capability.probe_error) {
      logger.warn(
        `[reasoning-bootstrap] retaining candidate mode=${candidate.mode} provider=${provider}: authentication probe errored; treating snapshot as uncertain (probed_at=${capability.probed_at})`
      );
    }
    return true;
  });
}

function shouldRefreshCapabilityRegistry(options: InstallReasoningOptions): boolean {
  return (
    options.refreshProviders === true || kyberionEnv('KYBERION_PROVIDER_CAPABILITY_REFRESH') === '1'
  );
}

function refreshCapabilityRegistryIfRequested(options: InstallReasoningOptions): void {
  if (!shouldRefreshCapabilityRegistry(options)) return;
  if (kyberionEnv('KYBERION_PROVIDER_CAPABILITY_ROUTING') === '0') return;
  try {
    const snapshot = loadProviderCapabilityRegistry({ forceRefresh: true });
    logger.debug(
      `[reasoning-bootstrap] refreshed provider-capability-registry for selection (${snapshot.length} provider(s))`
    );
  } catch (error) {
    logger.warn(
      `[reasoning-bootstrap] provider-capability-registry refresh skipped (non-fatal): ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function buildReasoningRuntimeChain(
  selectedMode: ReasoningBackendMode,
  options: InstallReasoningOptions
): ReasoningRuntimeBundle[] {
  if (options.role || options.profile || loadReasoningRouteUserConfig().roles?.default?.selection) {
    const routes = resolveReasoningRouteCandidates({
      role: options.role,
      requestedProfile: options.profile,
      requestedMode: loadReasoningRouteUserConfig().roles?.[options.role || 'default']?.selection
        ? options.mode
        : undefined,
      sampling: options.samplingParams,
      requestedModel: options.model,
    });
    const fixed = routes[0]?.selection?.requested.mode === 'fixed';
    if (
      fixed &&
      lastBrokerSelection?.pinned &&
      !brokerModeMatches(lastBrokerSelection.provider, routes[0]!.mode as ReasoningBackendMode)
    ) {
      throw new ReasoningSelectionError(
        'conflict',
        'Capability broker pin conflicts with fixed reasoning runtime'
      );
    }
    const candidates: ReasoningRuntimeBundle[] = [];
    for (const route of routes) {
      const candidate = buildReasoningRuntimeBundle(
        normalizeReasoningBackendMode(route.mode as ReasoningBackendMode),
        {
          ...options,
          model: reasoningSelectionWireModel(route.model),
          samplingParams: route.parameters,
          toolsEnabled: route.toolsEnabled,
          allowedTools: route.allowedTools,
          contextWindowTokens: route.limits.contextWindowTokens ?? options.contextWindowTokens,
          maxCompletionTokens: route.limits.maxCompletionTokens ?? options.maxCompletionTokens,
          timeoutMs: route.limits.timeoutMs ?? options.timeoutMs,
        }
      );
      if (candidate) {
        candidate.backend.model = reasoningSelectionWireModel(route.model);
        candidates.push(candidate);
      } else if (fixed)
        throw new ReasoningSelectionError('unavailable', 'Fixed backend could not be constructed');
    }
    const filtered = filterChainByProviderCapability(candidates);
    if (fixed && filtered.length !== 1) {
      throw new ReasoningSelectionError(
        'unavailable',
        'Fixed backend failed capability readiness; fallback is disabled'
      );
    }
    return filtered;
  }
  const policy = loadReasoningBackendPolicy();
  const orderedModes = [selectedMode, ...policy.provider_fallback_order.map((entry) => entry.mode)];
  const seen = new Set<string>();
  const candidates: ReasoningRuntimeBundle[] = [];

  for (const mode of orderedModes) {
    const normalized = normalizeReasoningBackendModeFromPolicy(mode, policy);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const candidate = buildReasoningRuntimeBundle(normalized, options);
    if (candidate) {
      candidate.backend.model ??= options.model;
      candidates.push(candidate);
    }
  }

  return filterChainByProviderCapability(candidates);
}

const REASONING_BACKEND_MODES: ReadonlySet<ReasoningBackendMode> = new Set(
  listReasoningProviderModes()
);

/**
 * GAP2: route the reasoning-backend selection through the Capability Broker so
 * its decision is audit-recorded and a per-mission *pin* is honored (the broker
 * exists for reproducible, audited provider selection but had no execution call
 * site). Conservative by design: the env/policy-resolved mode is authoritative;
 * the broker only OVERRIDES when a frozen pin names a usable reasoning mode.
 * Skipped in stub/offline mode and never fatal.
 */
export function consultCapabilityBrokerForMode(
  resolvedMode: ReasoningBackendMode,
  fixed = false,
  fixedModel?: string
): ReasoningBackendMode {
  if (resolvedMode === 'stub') return resolvedMode;
  lastBrokerSelection = null;
  try {
    const decision = resolveProviderDecision({
      decisionKey: 'reasoning-backend',
      requiredCapabilities: ['reasoning'],
      record: true,
    });
    if (fixed && decision.pinned && !brokerModeMatches(decision.provider, resolvedMode)) {
      throw new ReasoningSelectionError(
        'conflict',
        'Capability broker pin conflicts with fixed reasoning runtime'
      );
    }
    if (
      fixed &&
      decision.pinned &&
      fixedModel &&
      decision.modelId &&
      reasoningSelectionWireModel(decision.modelId) !== reasoningSelectionWireModel(fixedModel)
    ) {
      throw new ReasoningSelectionError(
        'conflict',
        'Capability broker model pin conflicts with exact fixed model'
      );
    }
    if (decision.pinned && REASONING_BACKEND_MODES.has(decision.provider as ReasoningBackendMode)) {
      if (decision.provider !== resolvedMode) {
        logger.debug(
          `[reasoning-bootstrap] capability-broker pin overrides mode ${resolvedMode} → ${decision.provider}`
        );
      }
      lastBrokerSelection = {
        resolvedMode,
        provider: decision.provider,
        pinned: true,
      };
      return decision.provider as ReasoningBackendMode;
    }
    lastBrokerSelection = {
      resolvedMode,
      provider: decision.provider,
      pinned: false,
    };
  } catch (err) {
    if (err instanceof ReasoningSelectionError) throw err;
    logger.warn(
      `[reasoning-bootstrap] capability-broker consult skipped (non-fatal): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return resolvedMode;
}

/**
 * Install a real reasoning + intent + voice backend. Returns true when a
 * non-stub mode installed; false when the stubs remain. Idempotent unless an
 * explicit provider refresh requests a re-selection.
 */
export function installReasoningBackends(options: InstallReasoningOptions = {}): boolean {
  // Scope selection never supplies credential authority. Validate before both
  // provider probes and cache reuse; a blocked refresh must not reset a live chain.
  const readiness = credentialBindingReadiness();
  if (readiness.status === 'binding_required') {
    if (options.credentialRequirement === 'degrading') {
      // A degrading verb completes without a model: keep the seam-less stub
      // chain (getReasoningBackend falls back to stubReasoningBackend) rather
      // than probing providers that would need tenant credentials.
      logger.info(
        '[reasoning-bootstrap] no trusted task binding — degrading verb continues on the stub backend chain'
      );
      // A chain installed under another identity is left untouched (never
      // destroyed) — it denies every use by owner check, which is equivalent
      // to the stub for a degrading verb.
      if (installed && installedIdentity) {
        try {
          assertCredentialOwner(installedIdentity);
        } catch {
          logger.warn(
            '[reasoning-bootstrap] installed backend chain belongs to another execution identity — it remains unreachable (denied at point of use)'
          );
        }
      }
      return false;
    }
    throw new Error(
      '[CREDENTIAL_BINDING_REQUIRED] Tenant reasoning requires a trusted task binding; execute the WorkItem through the agent execution port — a claim lease alone mints no binding.'
    );
  }
  const shouldReselect =
    options.refreshProviders === true ||
    kyberionEnv('KYBERION_PROVIDER_CAPABILITY_REFRESH') === '1';
  if (installed && !shouldReselect) {
    if (installedIdentity) assertCredentialOwner(installedIdentity);
    return installedMode !== 'stub';
  }
  // A provider registered outside this bootstrap (test seam injection or a
  // custom host bootstrap) already satisfies callers — do not collide with it.
  if (!shouldReselect && hasRegisteredReasoningBackend()) {
    installed = true;
    installedIdentity = readiness.identity;
    return true;
  }
  if (shouldReselect) {
    installed = false;
    installedMode = null;
    // The bootstrap owns runtime reselection. Dispose the previous sole
    // providers before constructing the replacement chain.
    resetReasoningBackend();
    resetIntentExtractor();
    resetVoiceBridge();
  }
  const result = _installReasoningBackendsCore(options);
  installedIdentity = readiness.identity;
  // Python voice bridge must wrap the mode-specific bridge registered above.
  installPythonVoiceBridgeIfAvailable();
  return result;
}

/** Prepare a dispatch host without probing providers or borrowing operator credentials. */
export function prepareReasoningExecutionHost(): void {
  installSecretResolverIfAvailable();
  installLocalCredentialAllocations();
}

/** Build a claimed task's private chain without replacing process-global reasoning/voice seams. */
export function buildTaskReasoningBackend(options: InstallReasoningOptions = {}): ReasoningBackend {
  return constructTaskReasoningBackend(options, {
    buildBundle: buildReasoningRuntimeBundle,
    filterChain: filterChainByProviderCapability,
  });
}

/**
 * Startup variant for long-lived services: install the backend chain before
 * any route registers, but never fail startup — an install error is logged
 * and the stubs stay in place.
 */
export function installReasoningBackendsForService(service: string): boolean {
  try {
    const nonStub = installReasoningBackends();
    logger.info(`[${service}] reasoning backend ${nonStub ? 'installed' : 'stub'}`);
    return nonStub;
  } catch (error) {
    logger.warn(
      `[${service}] installReasoningBackends failed, continuing with stub: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

/** Re-resolve provider availability and rebuild the reasoning chain in a long-lived process. */
export function reselectReasoningBackends(
  options: Omit<InstallReasoningOptions, 'refreshProviders'> = {}
): boolean {
  return installReasoningBackends({ ...options, refreshProviders: true });
}

/**
 * LC-08: a selected non-stub mode that ends up keeping stubs is a silent
 * degradation — every later getReasoningBackend() call serves fabricated
 * output. Persist a marker (read by baseline-check → needs_attention) and
 * notify the operator once. KYBERION_ALLOW_STUB_FALLBACK=1 restores the old
 * quiet behavior for environments where stub residency is intentional.
 */
function reportResidualStubDegradation(mode: string, reason: string): void {
  if (kyberionEnv('KYBERION_ALLOW_STUB_FALLBACK') === '1') return;
  markReasoningDegraded(mode, reason);
  void import('../surface/operator-notifications.js')
    .then((m) =>
      m.notifyOperator('ops_alert', {
        title: 'Reasoning backend degraded to stub',
        body: `mode=${mode}: ${reason}. Run \`pnpm reasoning:setup\` — until then all LLM judgments are deterministic placeholders.`,
        correlation_id: 'reasoning-degraded',
      })
    )
    .catch(() => {});
}

function _installReasoningBackendsCore(options: InstallReasoningOptions): boolean {
  // Selection consults secret references, so install the configured resolver
  // before resolving routes/mode; first and subsequent calls see the same source.
  installSecretResolverIfAvailable();
  installLocalCredentialAllocations();
  for (const [role, config] of Object.entries(loadReasoningRouteUserConfig().roles || {})) {
    if (config.selection?.mode === 'fixed') {
      resolveReasoningRoute({ role, requestedMode: options.mode, requestedModel: options.model });
    }
  }
  initializeAdapterDefaultPreferences();
  // Copy before applying route-derived defaults — applyOperatorLlmSelection
  // may return the caller's object, and these fields must not leak back.
  const selectedRole = options.role || 'default';
  const requestedSelection = loadReasoningRouteUserConfig().roles?.[selectedRole]?.selection;
  const effectiveOptions: InstallReasoningOptions = {
    ...(requestedSelection ? options : applyOperatorLlmSelection(options)),
  };
  if (requestedSelection && !effectiveOptions.role) effectiveOptions.role = selectedRole;
  // The default (unscoped) chain serves every dispatch whose role is not in
  // the governed role map. Give it the `default` role's resolved route so the
  // profile's timeout_ms / tools_enabled / allowed_tools actually reach the
  // backend; without this they are computed by the resolver but dropped
  // before construction.
  try {
    const defaultRoute = resolveReasoningRoute({ role: 'default' });
    if (effectiveOptions.timeoutMs === undefined) {
      effectiveOptions.timeoutMs = defaultRoute.limits.timeoutMs;
    }
    if (effectiveOptions.toolsEnabled === undefined) {
      effectiveOptions.toolsEnabled = defaultRoute.toolsEnabled;
    }
    if (effectiveOptions.allowedTools === undefined) {
      effectiveOptions.allowedTools = defaultRoute.allowedTools;
    }
  } catch {
    // No default route — the backend keeps its own built-in defaults.
  }
  const selectedRoute = requestedSelection
    ? resolveReasoningRoute({
        role: selectedRole,
        requestedProfile: options.profile,
        requestedMode: options.mode,
        requestedModel: options.model,
      })
    : undefined;
  const mode = consultCapabilityBrokerForMode(
    selectedRoute ? (selectedRoute.mode as ReasoningBackendMode) : resolveMode(effectiveOptions),
    requestedSelection?.mode === 'fixed',
    requestedSelection?.model
  );
  refreshCapabilityRegistryIfRequested(effectiveOptions);

  // Common infrastructure (order matters: voice bridge runs after reasoning backend)
  const sttBridge = installAvailableSpeechToTextBridges();
  if (sttBridge.name === 'stub') {
    // Fire-and-forget: on Apple Silicon macOS this upgrades the stub to
    // on-device transcription; elsewhere the probe declines instantly.
    // An explicit KYBERION_STT_COMMAND always wins (checked above).
    void installAppleSpeechToTextBridgeIfAvailable().catch(() => {});
  }
  const deployInstalled = installShellDeploymentAdapterIfAvailable();
  if (!deployInstalled) {
    installShellDeploymentAdapterFromConfigIfAvailable();
  }
  installAuditForwarderIfAvailable();
  // Embedding backend is independent of reasoning mode; install early.
  installEmbeddingBackendIfAvailable();

  if (mode === 'stub' && !options.force) {
    installed = true;
    installedMode = 'stub';
    logger.debug('[reasoning-bootstrap] mode=stub — keeping deterministic stubs');
    clearReasoningDegraded();
    return false;
  }

  const chain = buildReasoningRuntimeChain(mode, effectiveOptions);
  if (chain.length === 0 && !options.force) {
    installed = true;
    installedMode = 'stub';
    logger.warn(
      `[reasoning-bootstrap] mode=${mode} selected but no usable reasoning backend could be built — keeping stubs.`
    );
    reportResidualStubDegradation(mode, 'no usable reasoning backend could be built');
    return false;
  }

  if (chain.length === 0) {
    installed = true;
    installedMode = 'stub';
    logger.warn(
      `[reasoning-bootstrap] mode=${mode} selected but no failover candidates were available — keeping stubs.`
    );
    reportResidualStubDegradation(mode, 'no failover candidates were available');
    return false;
  }

  const primaryMode = chain[0]!.mode;
  const brokerSelection = lastBrokerSelection;
  try {
    auditChain.record({
      agentId: getRegisteredEnvText('MISSION_ROLE') || 'reasoning-bootstrap',
      action: 'reasoning_runtime_selection',
      operation: `${primaryMode}/${chain[0]!.backend.label || primaryMode}`,
      result: 'completed',
      reason: brokerSelection
        ? brokerSelection.pinned
          ? 'pinned broker decision applied to runtime chain'
          : 'policy/env mode retained; unpinned broker decision recorded but not applied'
        : 'policy/env mode selected without a broker decision',
      metadata: {
        runtime_primary: primaryMode,
        runtime_candidates: chain.map((candidate) => candidate.mode),
        broker_provider: brokerSelection?.provider,
        broker_resolved_mode: brokerSelection?.resolvedMode,
        broker_pinned: brokerSelection?.pinned ?? false,
        broker_decision_used: Boolean(
          brokerSelection?.pinned && brokerSelection.provider === primaryMode
        ),
      },
    });
  } catch {
    // Selection telemetry must never prevent backend installation.
  }
  const governedFailoverPolicy = loadReasoningRoutePolicy().fallback;
  const builtDefaultBackend = buildFailoverReasoningBackend(
    chain.map((candidate) => candidate.backend),
    selectedRoute?.selection?.requested.mode === 'fixed'
      ? selectedRoute.failover
      : governedFailoverPolicy
  );
  const defaultBackend = selectedRoute
    ? bindFixedReasoningBackend(builtDefaultBackend, selectedRoute)
    : builtDefaultBackend;
  let activeBackend = defaultBackend;
  if (!options.role && !options.profile) {
    const roleBackends = new Map<string, ReturnType<typeof buildFailoverReasoningBackend>>();
    const profileBackends = new Map<string, ReturnType<typeof buildFailoverReasoningBackend>>();
    for (const role of Object.keys(loadReasoningRoutePolicy().roles)) {
      if (reasoningRoleInheritsDefault({ role })) continue;
      try {
        const roleChain = buildReasoningRuntimeChain(mode, {
          ...effectiveOptions,
          role,
          mode: options.mode,
          model: options.model,
        });
        if (roleChain.length > 0) {
          const fixedRoute =
            loadReasoningRouteUserConfig().roles?.[role]?.selection?.mode === 'fixed'
              ? resolveReasoningRoute({ role })
              : undefined;
          const backend = buildFailoverReasoningBackend(
            roleChain.map((candidate) => candidate.backend),
            fixedRoute?.failover || governedFailoverPolicy
          );
          const roleBackend = bindReasoningRequestTimeout(
            backend,
            resolveReasoningRoute({ role }).limits.timeoutMs
          );
          roleBackends.set(
            role,
            fixedRoute ? bindFixedReasoningBackend(roleBackend, fixedRoute) : roleBackend
          );
        }
      } catch (error) {
        if (loadReasoningRouteUserConfig().roles?.[role]?.selection?.mode === 'fixed') throw error;
        logger.warn(
          `[reasoning-bootstrap] role=${role} route unavailable; using default chain: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    for (const profile of Object.keys(loadReasoningRoutePolicy().profiles)) {
      try {
        const profileChain = buildReasoningRuntimeChain(mode, { ...effectiveOptions, profile });
        if (profileChain.length > 0)
          profileBackends.set(
            profile,
            buildFailoverReasoningBackend(
              profileChain.map((candidate) => candidate.backend),
              governedFailoverPolicy
            )
          );
      } catch (error) {
        logger.warn(
          `[reasoning-bootstrap] profile=${profile} route unavailable; skipping profile dispatch: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    activeBackend =
      roleBackends.size > 0 || profileBackends.size > 0
        ? buildRoleAwareReasoningBackend(defaultBackend, roleBackends, profileBackends)
        : defaultBackend;
  }
  const bindingReason = [
    lastModeSelectionReason,
    lastBrokerSelection
      ? `capability broker provider=${lastBrokerSelection.provider} pinned=${lastBrokerSelection.pinned}`
      : null,
  ]
    .filter(Boolean)
    .join('; ');
  registerReasoningBackend(activeBackend, {
    provenance: 'builtin',
    source: activeBackend.name,
    ...(bindingReason ? { reason: bindingReason } : {}),
  });
  const intentCandidates = chain.flatMap((candidate) =>
    candidate.intentExtractor ? [candidate.intentExtractor] : []
  );
  if (intentCandidates.length > 0) {
    registerIntentExtractor(buildFailoverIntentExtractor(intentCandidates));
  }
  const voiceCandidates = chain.flatMap((candidate) =>
    candidate.voiceBridge ? [candidate.voiceBridge] : []
  );
  if (voiceCandidates.length > 0) {
    registerVoiceBridge(buildFailoverVoiceBridge(voiceCandidates));
  }
  installed = true;
  installedMode = primaryMode;
  // LC-08 follow-up (found by loop simulation): CLI backends construct
  // without verifying their binary exists, so a machine with no CLIs and no
  // API keys still "installs" a chain that can only throw at first use —
  // and baseline-check would report all_clear. Detect the hollow chain at
  // install time: every candidate is CLI-backed and none of those CLIs is
  // discovered healthy. The chain stays installed (runtime behavior is
  // unchanged and loud); only the health reporting changes.
  const discoveredProviders = discoverProviders(false);
  const healthyProviders = new Set(
    discoveredProviders
      .filter((provider) => provider.installed && provider.healthy)
      .map((provider) => provider.provider)
  );
  // Providers whose absence is probed by discovery gate chain usability —
  // API-key / URL-backed candidates (anthropic, openrouter, local, nemotron)
  // and explicitly exempt providers (CHAIN_GATING_EXEMPT_PROVIDERS) count as
  // usable. Derived from the discovery list itself so a new probed provider
  // gates automatically.
  const gatingProviders = new Set(
    discoveredProviders
      .map((provider) => provider.provider)
      .filter((provider) => !CHAIN_GATING_EXEMPT_PROVIDERS.has(provider))
  );
  const chainUsable = chain.some((candidate) => {
    const provider = providerForReasoningMode(candidate.mode);
    if (!provider || !gatingProviders.has(provider)) return true;
    if (modeHasPlaceholderFallback(candidate.mode)) return true;
    return healthyProviders.has(provider);
  });
  if (!chainUsable && kyberionEnv('KYBERION_ALLOW_STUB_FALLBACK') !== '1') {
    markReasoningDegraded(
      mode,
      `hollow chain: candidates [${chain.map((candidate) => candidate.mode).join(', ')}] are CLI-backed but no healthy CLI provider was discovered`
    );
    void import('../surface/operator-notifications.js')
      .then((m) =>
        m.notifyOperator('ops_alert', {
          title: 'Reasoning chain installed but unusable',
          body: `mode=${mode}: the failover chain contains only CLI backends whose binaries are missing or unhealthy. The first real delegation will fail. Run \`pnpm reasoning:setup\`.`,
          correlation_id: 'reasoning-degraded',
        })
      )
      .catch(() => {});
  } else {
    clearReasoningDegraded();
  }
  const chainSignature = `${mode}|${primaryMode}|${chain
    .map((candidate) => candidate.mode)
    .join('>')}`;
  const chainLine = `[reasoning-bootstrap] mode=${mode} — reasoning failover chain installed (primary=${primaryMode}, candidates=${chain
    .map((candidate) => candidate.mode)
    .join(' -> ')})`;
  if (chainSignature === lastLoggedChainSignature) {
    logger.debug(chainLine);
  } else {
    lastLoggedChainSignature = chainSignature;
    logger.success(chainLine);
  }
  return true;
}

function shouldRefreshProviders(options: InstallReasoningOptions): boolean {
  return (
    options.refreshProviders === true || kyberionEnv('KYBERION_PROVIDER_DISCOVERY_REFRESH') === '1'
  );
}

/** @deprecated Use installReasoningBackends */
export function installAnthropicBackendsIfAvailable(
  options: InstallReasoningOptions = {}
): boolean {
  return installReasoningBackends(options);
}

/** Reset the installed flag. Used by tests; do not call from production code. */
export function resetReasoningBootstrap(): void {
  installedIdentity = undefined;
  installed = false;
  installedMode = null;
  lastBrokerSelection = null;
  lastModeSelectionReason = null;
  lastLoggedChainSignature = null;
}

/** Which mode was selected on the last successful install, or null. */
export function getInstalledReasoningMode(): ReasoningBackendMode | null {
  return installedMode;
}
// Light readers (the setup checklist) read the installed mode through this
// seam instead of importing the bootstrap and every provider bundle.
registerInstalledReasoningModeReader(getInstalledReasoningMode);

/**
 * D10: a backend for exactly one explicitly requested mode (the operator's
 * `KYBERION_REASONING_BACKEND`), for callers whose payload must reach that
 * provider or none. One candidate, no cross-provider failover: when the mode
 * cannot be built (not allowed, CLI not installed) this is null, and when its
 * provider is demoted the call fails instead of moving to another provider.
 * The spend guard and in-place retries of the failover wrapper still apply.
 */
export function buildReasoningBackendForMode(
  requestedMode: string
): { backend: ReasoningBackend; mode: ReasoningBackendMode } | null {
  let mode: ReasoningBackendMode;
  try {
    mode = resolveReasoningBackendSelectionFromContext({
      requestedMode: requestedMode as ReasoningBackendMode,
      env: process.env,
      policy: loadReasoningBackendPolicy(),
    }).mode;
  } catch (error) {
    logger.warn(
      `[reasoning-bootstrap] explicit mode=${requestedMode} refused: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
  if (mode === 'stub') return null;
  const options: InstallReasoningOptions = {};
  try {
    const route = resolveReasoningRoute({ role: 'default' });
    options.timeoutMs = route.limits.timeoutMs;
    options.toolsEnabled = route.toolsEnabled;
    options.allowedTools = route.allowedTools;
  } catch {
    // No default route — the backend keeps its own built-in defaults.
  }
  const bundle = buildReasoningRuntimeBundle(normalizeReasoningBackendMode(mode), options);
  if (!bundle) return null;
  return { backend: buildFailoverReasoningBackend([bundle.backend], { max_attempts: 1 }), mode };
}
