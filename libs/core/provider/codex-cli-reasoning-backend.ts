import {
  credentialExecutionIdentity,
  hasTaskCredentialBinding,
  assertCredentialOwner,
} from '../foundation/credential-binding.js';
import { assertOperatorNativeCredentialOwner } from '../agent/native-credential-fence.js';
import { z } from 'zod';
import {
  buildCodexCliQueryOptionsFromEnv,
  runCodexCliQuery,
  resolveCodexModelForTier,
  type CodexCliQueryOptions,
} from './codex-cli-query.js';
import type {
  BranchForkInput,
  CritiqueInput,
  CritiqueResult,
  DecomposeIntoTasksInput,
  DecomposedTaskPlan,
  DivergeHypothesisInput,
  ExtractDesignSpecInput,
  ExtractRequirementsInput,
  ExtractTestPlanInput,
  ExtractedDesignSpec,
  ExtractedRequirements,
  ExtractedTestPlan,
  ForkedBranch,
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
  HypothesisSketch,
  PersonaSynthesisInput,
  ReasoningBackend,
  ReasoningCallOptions,
  SimulationInput,
  SimulationResult,
  SynthesizedPersona,
} from '../reasoning/reasoning-backend.js';
import {
  STRUCTURED_REASONING_SYSTEM_PROMPT,
  structuredReasoningSpecs,
  type StructuredOpSpec,
} from '../reasoning/structured-reasoning.js';
import { assertReasoningEgressAllowed } from '../reasoning/reasoning-egress-scope.js';
import {
  CodexAppServerAdapter,
  type AgentAskOptions,
  type AgentResponse,
} from '../agent/agent-adapter.js';
import {
  getSubagentCapabilityProfile,
  type SubagentCapabilityProfile,
} from '../workforce/subagent-capability-profiles.js';
import {
  resolveEffectiveProviderPermissionProfile,
  resolveProviderPermissionArgs,
  type ProviderPermissionProfileName,
} from './provider-permission-profiles.js';
import {
  redactProviderOutputError,
  redactProviderOutputText,
  redactProviderOutputValue,
} from './provider-output-redaction.js';
import { resolveRuntimeModelId } from '../tool/runtime-model-defaults.js';
import { resolveSandboxPolicy, toCodexSandboxPolicy } from '../shell/sandbox-policy.js';
import { recordSandboxSubstrate } from '../governance/sandbox-enforcement.js';
import type { NativeSubagentAdopter } from '../media/native-subagent-adopter.js';
import {
  markDelegationExecutionStarted,
  runStartReportingDelegation,
} from '../workforce/delegation-execution-tracker.js';

import {
  CODEX_HOSTED_TOOL_PREFIX,
  invokeCodexHostedTool,
  listCodexHostedTools,
} from './codex-cli-hosted-tools.js';

export interface CodexHarnessSession {
  boot(): Promise<void>;
  ask(prompt: string, options?: AgentAskOptions): Promise<AgentResponse>;
  askNativeSubagent?(prompt: string, options?: AgentAskOptions): Promise<AgentResponse>;
  refreshContext?(): Promise<{ mode: 'soft' | 'restart' | 'stateless'; threadId?: string | null }>;
  getRuntimeInfo?(): Record<string, unknown>;
}

export interface CodexCliReasoningBackendOptions extends CodexCliQueryOptions {
  /** Test seam and runtime injection for the shared Codex app-server session. */
  harnessSession?: CodexHarnessSession;
}

export class CodexCliReasoningBackend implements ReasoningBackend {
  readonly name = 'codex-cli';
  private readonly nativeCredentialOwner = credentialExecutionIdentity();
  private readonly options: CodexCliQueryOptions;
  private readonly injectedHarnessSession?: CodexHarnessSession;
  private harnessSession?: CodexHarnessSession;
  private harnessBoot?: Promise<void>;
  private harnessQueue: Promise<void> = Promise.resolve();
  private harnessModel?: string;
  private harnessHasDelegatedTask = false;
  private lastHarnessSubagentInfo: Record<string, unknown> | null = null;
  private readonly nativeSubagentAdopter: NativeSubagentAdopter;

  constructor(options: CodexCliReasoningBackendOptions = {}) {
    this.options = options;
    this.injectedHarnessSession = options.harnessSession;
    this.nativeSubagentAdopter = {
      id: 'codex-app-server',
      dispatch: (instruction, context, callOptions) =>
        this.dispatchNativeSubagent(instruction, context, callOptions),
      getInfo: () => (this.lastHarnessSubagentInfo ? { ...this.lastHarnessSubagentInfo } : null),
    };
  }

  async listHostedTools(query: { servers: string[] }): Promise<HostedToolInventory> {
    if (this.hostedToolsAreBound()) {
      return {
        backend: this.name,
        identity: 'tenant_bound',
        observed_at: new Date().toISOString(),
        queried: [...query.servers],
        tools: [],
      };
    }
    assertReasoningEgressAllowed(this.name);
    return listCodexHostedTools(this.options, query);
  }

  async invokeHostedTool(request: HostedToolInvocation): Promise<HostedToolResult> {
    if (this.hostedToolsAreBound()) throw new Error('hosted_tool_unavailable_tenant_bound');
    assertReasoningEgressAllowed(this.name);
    return invokeCodexHostedTool(this.options, request);
  }

  handlesHostedTool(tool: string): boolean {
    return tool.startsWith(CODEX_HOSTED_TOOL_PREFIX);
  }

  private hostedToolsAreBound(): boolean {
    const identity = credentialExecutionIdentity();
    return Boolean(identity.tenantSlug || identity.personalClaim || hasTaskCredentialBinding());
  }

  /** Run a shared structured-reasoning op through the codex CLI (schema-validated). */
  private async runStructured<TInput, TOutput>(
    spec: StructuredOpSpec<TInput, TOutput>,
    input: TInput
  ): Promise<TOutput> {
    assertReasoningEgressAllowed(this.name);
    const result = await runCodexCliQuery({
      systemPrompt: STRUCTURED_REASONING_SYSTEM_PROMPT,
      userPrompt: spec.buildUserPrompt(input),
      schema: spec.schema,
      mode: 'workspace-write',
      options: this.options,
    });
    return spec.extract(result);
  }

  divergePersonas(input: DivergeHypothesisInput): Promise<HypothesisSketch[]> {
    return this.runStructured(structuredReasoningSpecs.divergePersonas, input);
  }

  crossCritique(input: CritiqueInput): Promise<CritiqueResult> {
    return this.runStructured(structuredReasoningSpecs.crossCritique, input);
  }

  synthesizePersona(input: PersonaSynthesisInput): Promise<SynthesizedPersona> {
    return this.runStructured(structuredReasoningSpecs.synthesizePersona, input);
  }

  forkBranches(input: BranchForkInput): Promise<ForkedBranch[]> {
    return this.runStructured(structuredReasoningSpecs.forkBranches, input);
  }

  simulateBranches(input: SimulationInput): Promise<SimulationResult> {
    return this.runStructured(structuredReasoningSpecs.simulateBranches, input);
  }

  extractRequirements(input: ExtractRequirementsInput): Promise<ExtractedRequirements> {
    return this.runStructured(structuredReasoningSpecs.extractRequirements, input);
  }

  extractDesignSpec(input: ExtractDesignSpecInput): Promise<ExtractedDesignSpec> {
    return this.runStructured(structuredReasoningSpecs.extractDesignSpec, input);
  }

  extractTestPlan(input: ExtractTestPlanInput): Promise<ExtractedTestPlan> {
    return this.runStructured(structuredReasoningSpecs.extractTestPlan, input);
  }

  decomposeIntoTasks(input: DecomposeIntoTasksInput): Promise<DecomposedTaskPlan> {
    return this.runStructured(structuredReasoningSpecs.decomposeIntoTasks, input);
  }

  delegateTask(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): Promise<string> {
    // R5: every dispatch path spawns through spawnWithDelegationEnv, which
    // marks the start once a child exists — an earlier failure is pre-start.
    return runStartReportingDelegation(() =>
      this.dispatchDelegatedTask(instruction, context, options)
    );
  }

  private async dispatchDelegatedTask(
    instruction: string,
    context: string | undefined,
    options: ReasoningCallOptions | undefined
  ): Promise<string> {
    assertReasoningEgressAllowed(this.name);
    const profile = resolveCliTaskPermissionProfile(options);
    const schema = z.object({ answer: z.string() });
    const result = (await runCodexCliQuery({
      systemPrompt:
        'You are a focused autonomous sub-agent. Complete the task in the workspace if needed and return a concise report.',
      userPrompt: [context ? `Context: ${context}` : '', `Task: ${instruction}`]
        .filter(Boolean)
        .join('\n\n'),
      schema,
      mode: profile && profile !== 'implementer' ? 'read-only' : 'workspace-write',
      ...(profile ? { profile } : {}),
      options: {
        ...this.options,
        ...(options?.model
          ? { model: normalizeCodexModelId(options.model) }
          : options?.model_tier
            ? {
                model: resolveCodexModelForTier(
                  options.model_tier,
                  this.options.model ?? resolveRuntimeModelId('codex-default')
                ),
              }
            : {}),
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    })) as z.infer<typeof schema>;
    return result.answer;
  }

  /**
   * CT-05: use one shared Codex app-server process and its native multi-agent
   * turn mode instead of spawning `codex exec` for every delegated task.
   *
   * This method is intentionally separate from `delegateTask`: normal Codex
   * reasoning remains backward-compatible, while HarnessSubagentDispatcher
   * can opt into the provider-native execution surface explicitly.
   */
  private async dispatchNativeSubagent(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): Promise<string> {
    assertOperatorNativeCredentialOwner(this.nativeCredentialOwner);
    assertReasoningEgressAllowed(this.name);
    const profile = resolveProfile(options);
    const permission = resolveProviderPermissionArgs(profile.name, 'codex');
    if (permission.kind === 'refused') {
      throw new Error(`[SUBAGENT_UNAVAILABLE] ${permission.reason}`);
    }

    const previous = this.harnessQueue;
    let release!: () => void;
    this.harnessQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      assertOperatorNativeCredentialOwner(this.nativeCredentialOwner);
      const session = await this.getHarnessSession(permission.args, options?.model);
      if (!this.harnessBoot) this.harnessBoot = session.boot();
      await this.harnessBoot;
      const shouldRefreshContext =
        options?.context_mode === 'fresh' && this.harnessHasDelegatedTask;
      // Mark the session as used before refresh/ask. A timed-out or failed
      // native turn may still have mutated provider-side context, so the next
      // fresh task must not inherit it silently.
      this.harnessHasDelegatedTask = true;
      if (shouldRefreshContext) {
        await session.refreshContext?.();
      }
      assertOperatorNativeCredentialOwner(this.nativeCredentialOwner);
      // R5: the prompt reaches the shared app-server session here.
      markDelegationExecutionStarted();
      const ask = session.askNativeSubagent?.bind(session) || session.ask.bind(session);
      recordSandboxSubstrate({
        kind: 'provider-sandbox',
        enforcement: 'cooperative',
        mechanism: 'codex-app-server-sandbox-request',
      });
      const response = await ask(
        [
          profile.systemPromptPrefix,
          '<kyberion-delegated-task>',
          context ? `Context:\n${context}` : '',
          `Task: ${instruction}`,
          'Use Codex native subagents when useful for this bounded task and return the requested task_result contract.',
          '</kyberion-delegated-task>',
        ]
          .filter(Boolean)
          .join('\n\n'),
        {
          profile: profile.name,
          subagent: true,
          effort: options?.effort ?? 'medium',
          signal: options?.signal,
          approvalMode: profile.name === 'implementer' ? 'relaxed' : 'strict',
          sandboxPolicy: sandboxPolicyForArgs(permission.args),
        }
      );
      const nativeInfo = response.metadata?.nativeSubagent;
      const runtimeInfo = session.getRuntimeInfo?.();
      const runtimeNativeInfo = runtimeInfo?.lastNativeSubagent;
      this.lastHarnessSubagentInfo =
        nativeInfo && typeof nativeInfo === 'object'
          ? { ...(nativeInfo as Record<string, unknown>) }
          : runtimeNativeInfo && typeof runtimeNativeInfo === 'object'
            ? { ...(runtimeNativeInfo as Record<string, unknown>) }
            : null;
      if (this.lastHarnessSubagentInfo) {
        this.lastHarnessSubagentInfo = redactProviderOutputValue(this.lastHarnessSubagentInfo);
      }
      return redactProviderOutputText(response.text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('[SUBAGENT_UNAVAILABLE]')) throw redactProviderOutputError(error);
      throw redactProviderOutputError(
        new Error(`[SUBAGENT_UNAVAILABLE] Codex app-server harness failed: ${message}`)
      );
    } finally {
      release();
    }
  }

  getNativeSubagentAdopter(): NativeSubagentAdopter | null {
    if (credentialExecutionIdentity().tenantSlug || credentialExecutionIdentity().personalClaim)
      return null;
    assertOperatorNativeCredentialOwner(this.nativeCredentialOwner);
    return this.nativeSubagentAdopter;
  }

  requiresNativeSubagent(): boolean {
    return true;
  }

  /**
   * QM-06: drop the shared app-server session on a failover switch. An
   * in-flight ask on the old session may fail with [SUBAGENT_UNAVAILABLE]
   * when its child is shut down — acceptable, the failover chain retries.
   * The next call boots a fresh session. An INJECTED session (test seam) is
   * never shut down here — its lifecycle belongs to the injector; only the
   * boot memo is cleared so boot() re-runs (review C2).
   */
  async resetSession(): Promise<void> {
    assertCredentialOwner(this.nativeCredentialOwner);
    const session = this.harnessSession;
    this.harnessSession = undefined;
    this.harnessBoot = undefined;
    this.harnessHasDelegatedTask = false;
    if (!session || session === this.injectedHarnessSession) return;
    const shutdown = (session as { shutdown?: () => Promise<void> }).shutdown;
    if (shutdown) {
      await shutdown.call(session).catch(() => undefined);
    }
  }

  private async getHarnessSession(
    permissionArgs: readonly string[],
    modelOverride?: string
  ): Promise<CodexHarnessSession> {
    const model = normalizeCodexModelId(modelOverride || this.options.model);
    if (this.harnessSession && this.harnessModel !== model) {
      const shutdown = (this.harnessSession as { shutdown?: () => Promise<void> }).shutdown;
      if (shutdown) await shutdown.call(this.harnessSession).catch(() => undefined);
      this.harnessSession = undefined;
      this.harnessBoot = undefined;
      this.harnessHasDelegatedTask = false;
    }
    if (this.harnessSession) return this.harnessSession;
    if (this.injectedHarnessSession) {
      this.harnessSession = this.injectedHarnessSession;
      this.harnessModel = model;
      return this.harnessSession;
    }
    this.harnessSession = new CodexAppServerAdapter({
      model,
      cwd: this.options.cwd,
      timeoutMs: this.options.timeoutMs,
      sandboxMode: sandboxModeFromArgs(permissionArgs),
      codexProfile: this.options.codexProfile,
      systemPrompt: 'Kyberion governed Codex app-server subagent session.',
      approvalMode: 'strict',
    });
    this.harnessModel = model;
    return this.harnessSession;
  }

  async prompt(prompt: string, options?: ReasoningCallOptions): Promise<string> {
    return this.delegateTask(prompt, undefined, options);
  }
}

/** Preserve legacy defaults; explicit call constraints may only narrow them. */
function resolveCliTaskPermissionProfile(
  options?: ReasoningCallOptions
): ProviderPermissionProfileName | undefined {
  const permissionMode = options?.permission_mode;
  if (permissionMode !== undefined && permissionMode !== 'readonly' && permissionMode !== 'edit') {
    throw new Error('[codex-cli] unsupported permission mode: ' + permissionMode);
  }
  if (
    options?.profile !== undefined &&
    options.capability_profile !== undefined &&
    options.profile !== options.capability_profile
  ) {
    throw new Error('[codex-cli] conflicting capability profiles');
  }
  const name = options?.capability_profile ?? options?.profile;
  let requested =
    name === undefined
      ? undefined
      : (getSubagentCapabilityProfile(name).name as ProviderPermissionProfileName);
  if (permissionMode === 'readonly' && requested !== 'planner') requested = 'explorer';
  if (permissionMode === 'edit' && requested === undefined) requested = 'implementer';
  const profile = resolveEffectiveProviderPermissionProfile('codex', requested);
  if (profile) {
    const resolution = resolveProviderPermissionArgs(profile, 'codex');
    if (resolution.kind === 'refused') {
      throw new Error(
        '[codex-cli] permission profile "' + profile + '" refused: ' + resolution.reason
      );
    }
  }
  return profile;
}

function normalizeCodexModelId(model?: string): string | undefined {
  const value = model?.trim();
  if (!value) return undefined;
  return value.startsWith('openai:') ? value.slice('openai:'.length) : value;
}

function resolveProfile(options?: { role?: string; profile?: string }): SubagentCapabilityProfile {
  const requested = options?.profile || options?.role || 'implementer';
  try {
    const profile = getSubagentCapabilityProfile(requested).name as ProviderPermissionProfileName;
    return getSubagentCapabilityProfile(
      resolveEffectiveProviderPermissionProfile('codex', profile) ?? profile
    );
  } catch {
    return getSubagentCapabilityProfile(
      resolveEffectiveProviderPermissionProfile('codex', 'implementer') ?? 'implementer'
    );
  }
}

function sandboxModeFromArgs(
  args: readonly string[]
): 'workspace-write' | 'read-only' | 'danger-full-access' {
  const sandboxIndex = args.indexOf('--sandbox');
  const mode = sandboxIndex >= 0 ? args[sandboxIndex + 1] : undefined;
  if (mode === 'read-only' || mode === 'danger-full-access' || mode === 'workspace-write') {
    return mode;
  }
  throw new Error(`[SUBAGENT_UNAVAILABLE] Codex sandbox projection is invalid: ${args.join(' ')}`);
}

function sandboxPolicyForArgs(args: readonly string[]): Record<string, unknown> {
  const mode = sandboxModeFromArgs(args);
  return toCodexSandboxPolicy(
    resolveSandboxPolicy({ provider: 'codex', mode, networkAccess: false })
  );
}

export function buildCodexCliBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env
): CodexCliReasoningBackend {
  return new CodexCliReasoningBackend(buildCodexCliQueryOptionsFromEnv(env));
}
