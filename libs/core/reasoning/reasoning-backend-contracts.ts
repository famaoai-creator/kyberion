/** Public reasoning contracts shared by providers, failover, and orchestration callers. */

import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { getReasoningPayloadScope } from './reasoning-egress-scope.js';
import type { NativeSubagentAdopter } from '../media/native-subagent-adopter.js';
import type { DelegationHandle } from '../workforce/delegated-task-observability.js';
import type {
  BackendCapabilityProfile,
  ConstrainedSampling,
} from './backend-capability-profile.js';

export type PersonaLabel = string;

export interface DivergeHypothesisInput {
  topic: string;
  personas: PersonaLabel[];
  minPerPersona?: number;
  context?: Record<string, unknown>;
}

export interface HypothesisSketch {
  id: string;
  proposed_by: PersonaLabel;
  content: string;
  status?: 'pending' | 'survived' | 'rejected';
}

export interface CritiqueInput {
  topic: string;
  hypotheses: HypothesisSketch[];
  personas: PersonaLabel[];
}

export interface CritiqueResult {
  hypotheses: Array<
    HypothesisSketch & {
      survived: boolean;
      rejection_reason?: string;
      critiques?: Array<{ by: PersonaLabel; content: string }>;
    }
  >;
}

export interface PersonaSynthesisInput {
  relationshipNode: Record<string, unknown>;
  fidelity?: 'low' | 'medium' | 'high';
}

export interface SynthesizedPersona {
  fidelity: 'low' | 'medium' | 'high';
  identity: Record<string, unknown>;
  style_hints: Record<string, unknown>;
  ng_topics: string[];
  recent_history_summary: unknown[];
}

export interface BranchForkInput {
  hypotheses: HypothesisSketch[];
  executionProfile: string;
  costCapTokens: number;
  maxStepsPerBranch: number;
}

export interface ForkedBranch {
  branch_id: string;
  hypothesis_ref: string;
  worktree_path: string;
}

export interface SimulationInput {
  branches: ForkedBranch[];
  goal: string;
  maxStepsPerBranch?: number;
}

export interface SimulationResult {
  branches: Array<{
    branch_id: string;
    hypothesis_ref: string;
    first_failure_mode: string | null;
    first_success_mode: string | null;
    terminated_at_step: number | null;
  }>;
}

// ----- Requirements extraction (customer_engagement missions) -----

export type RequirementPriority = 'must' | 'should' | 'could' | 'wont';

export interface RequirementSourceRef {
  ref?: string;
  quote?: string;
  confidence?: number;
}

export interface FunctionalRequirement {
  id: string;
  description: string;
  priority: RequirementPriority;
  acceptance_criteria?: string[];
  source_refs?: RequirementSourceRef[];
  depends_on?: string[];
}

export interface NonFunctionalRequirement {
  id: string;
  category:
    | 'performance'
    | 'security'
    | 'availability'
    | 'usability'
    | 'compatibility'
    | 'maintainability'
    | 'compliance'
    | 'cost'
    | 'other';
  description: string;
  target?: string;
  priority?: RequirementPriority;
  source_refs?: RequirementSourceRef[];
}

export interface RequirementConstraint {
  category: 'budget' | 'timeline' | 'technical' | 'legal' | 'organizational' | 'other';
  description: string;
  source_refs?: RequirementSourceRef[];
}

export interface RequirementAssumption {
  description: string;
  confidence?: 'low' | 'medium' | 'high';
  source_refs?: RequirementSourceRef[];
}

export interface OpenQuestion {
  question: string;
  raised_by?: string;
  status?: 'open' | 'answered' | 'deferred';
  blocking?: boolean;
  source_refs?: RequirementSourceRef[];
}

export interface ExtractRequirementsInput {
  /** Raw transcript / notes / document text from the elicitation source. */
  sourceText: string;
  /** Optional human-readable project name for labeling. */
  projectName?: string;
  /** Optional customer reference for the customer block. */
  customer?: { name?: string; person_slug?: string; org?: string };
  /** Optional prior-context — earlier requirements drafts to refine. */
  priorDraft?: unknown;
  /** Language of the source text (e.g. "ja", "en"). */
  language?: string;
}

export interface ExtractedRequirements {
  functional_requirements: FunctionalRequirement[];
  non_functional_requirements: NonFunctionalRequirement[];
  constraints: RequirementConstraint[];
  assumptions: RequirementAssumption[];
  open_questions: OpenQuestion[];
  scope?: {
    in_scope?: string[];
    out_of_scope?: string[];
  };
}

// ----- Design spec extraction -----

export interface DesignSpecComponent {
  id: string;
  name: string;
  responsibility: string;
  interfaces?: Array<{
    name: string;
    kind: 'rest' | 'grpc' | 'event' | 'function_call' | 'cli' | 'ui' | 'file' | 'other';
    description?: string;
    contract_ref?: string;
  }>;
  depends_on?: string[];
  technology_hints?: string[];
  requirements_refs?: string[];
}

export interface DesignSpecDataFlow {
  from: string;
  to: string;
  payload: string;
  protocol?: string;
  triggers?: string[];
}

export interface DesignSpecTradeOff {
  decision: string;
  options_considered?: string[];
  chosen: string;
  rationale: string;
}

export interface DesignSpecRisk {
  description: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  mitigation?: string;
}

export interface DesignSpecOpenDecision {
  decision: string;
  options?: string[];
  current_lean?: string;
  blocking?: boolean;
}

export interface ExtractDesignSpecInput {
  requirementsDraft: unknown;
  projectName?: string;
  additionalContext?: string;
}

export interface ExtractedDesignSpec {
  architecture_summary?: string;
  components: DesignSpecComponent[];
  data_flows: DesignSpecDataFlow[];
  cross_cutting_concerns?: {
    security?: string;
    observability?: string;
    performance?: string;
    scaling?: string;
    deployment?: string;
    data_governance?: string;
  };
  trade_offs: DesignSpecTradeOff[];
  risks: DesignSpecRisk[];
  open_decisions: DesignSpecOpenDecision[];
}

// ----- Test plan extraction -----

export interface TestCase {
  case_id: string;
  title: string;
  objective: string;
  steps: string[];
  expected: string;
  priority?: 'must' | 'should' | 'could';
  type?: 'unit' | 'integration' | 'e2e' | 'acceptance' | 'performance' | 'security';
  covers_requirements?: string[];
}

export interface ExtractTestPlanInput {
  requirementsDraft: unknown;
  designSpec?: unknown;
  projectName?: string;
  appId?: string;
}

export interface ExtractedTestPlan {
  app_id: string;
  cases: TestCase[];
  coverage_strategy?: string;
}

// ----- Task decomposition -----

export interface TaskPlanItem {
  task_id: string;
  title: string;
  summary: string;
  fulfills_requirements?: string[];
  design_refs?: string[];
  depends_on?: string[];
  inputs?: string[];
  deliverables?: string[];
  test_criteria?: string[];
  priority: 'must' | 'should' | 'could' | 'wont';
  estimate: 'XS' | 'S' | 'M' | 'L' | 'XL';
  assigned_role?:
    | 'implementer'
    | 'reviewer'
    | 'tester'
    | 'planner'
    | 'operator'
    | 'experience_designer'
    | 'product_strategist'
    | 'owner';
}

export interface DecomposeIntoTasksInput {
  requirementsDraft: unknown;
  designSpec?: unknown;
  projectName?: string;
}

export interface DecomposedTaskPlan {
  strategy_summary?: string;
  tasks: TaskPlanItem[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** PI-17: optional governed role visibility for deferred tool planning. */
  allowed_roles?: readonly string[];
  inputSchema: {
    type: 'object';
    properties: Record<string, any>;
    additionalProperties?: boolean;
    required?: string[];
  };
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface GenerateWithToolsResult {
  text?: string;
  toolCalls?: ToolCall[];
  /** PI-17: provider-native deferred tools returned as references. */
  deferredToolReferences?: string[];
  /**
   * Label of the candidate that actually served this turn (set by the
   * failover chain), so tool-call audit records name the real provider.
   */
  servedBy?: string;
}

export interface ReasoningCallBudget {
  cost_cap_tokens?: number;
  max_prompt_chars?: number;
  max_response_chars?: number;
  max_combined_chars?: number;
  approval_required?: boolean;
}

/** DH-06: mission context required to audit a model-visible reasoning call. */
export interface ReasoningPromptVisibilityContext {
  missionPath: string;
  missionId: string;
  taskId?: string;
  contextPackId?: string;
  knowledgeRefs?: string[];
  source?: string;
  form?: string;
}

export interface ReasoningCallOptions {
  /** Parent-owned projection hints; structured payloads are always preserved. */
  delegation_result?: import('../agent/delegation-result-projection.js').DelegationResultProjection;
  /** Opt-in semantic inactivity timeout, independent of the hard wall-clock ceiling. */
  delegation_inactivity?: { timeoutMs: number; lateResultGraceMs?: number };
  /** Continuous execution requires a semantic-progress-capable dispatcher. */
  delegation_execution?: 'bounded' | 'continuous';
  /**
   * What a dispatcher call (`AgentDispatcher` / `dispatchWithConcurrencyGovernance`)
   * does on abort or wall-clock expiry before it rejects and releases its
   * concurrency slot. `child_exit` (default) waits until the provider call
   * settles — bounded by 2 × `KYBERION_DELEGATION_KILL_GRACE_MS` + 1s — so the
   * slot stays held while the adapter stops its child process, and rejects with
   * the adapter's child-exit observation (`child_exit=unconfirmed` after the
   * bound). `immediate` rejects at once and releases the slot while the child
   * may still be terminating: only for callers that must return immediately.
   */
  delegation_abort_wait?: 'child_exit' | 'immediate';
  /** Governed role used to resolve a runtime/model profile. */
  role?: string;
  /** Optional resolved profile override; security constraints still apply. */
  profile?: string;
  /** Selected reasoning-route profile (distinct from provider permission profile). */
  route_profile?: string;
  /** Provider-neutral permission tier projected by the provider adapter. */
  capability_profile?: string;
  /** Governed provider permission mode selected by the reasoning route. */
  permission_mode?: 'readonly' | 'edit' | 'full';
  effort?: 'low' | 'medium' | 'high';
  budget?: ReasoningCallBudget;
  /**
   * Task-weight routing hint (from resolveTaskModelHint / cognitive routing):
   * backends map this to a concrete model according to their own provider
   * policy. Absent = backend default.
   */
  model_tier?: 'fast' | 'standard' | 'deep';
  /** Explicit provider model selected by governed task routing. */
  model?: string;
  /** Cancellation propagated by delegateTaskHandle to killable providers. */
  signal?: AbortSignal;
  /** Whether this call starts a fresh task context or continues the current one. */
  context_mode?: import('../contracts/context-boundary.js').AgentContextMode;
  /** DH-12: persist a child session that can be cold-resumed once. */
  continuable?: boolean;
  /** CE-11: this call is advice-only and must never produce a tool call. */
  advisory?: boolean;
  /** PI-17: role-visible tools to announce in the message tail, not the stable prefix. */
  deferred_tool_names?: string[];
  /** PI-17: governed definitions passed to a provider-native deferred-tool wire. */
  deferred_tool_definitions?: ToolDefinition[];
  /** PI-10: provider-native constrained sampling, after capability resolution. */
  constrainedSampling?: ConstrainedSampling;
  /** DH-06: append a metadata-only visibility receipt before provider execution. */
  prompt_visibility?: ReasoningPromptVisibilityContext;
  /**
   * R5: caller-supplied idempotency key for `delegateTask` (see
   * `deriveDelegationIdempotencyKey`). The same key with the same normalized
   * payload runs at most once — concurrent calls join, later calls replay the
   * stored result; a different payload under the same key is a typed conflict.
   * With a key, a failure whose start state is unknown never fails over.
   */
  idempotencyKey?: string;
}

/**
 * Provider-native text deltas for latency-sensitive surfaces such as voice.
 *
 * This is intentionally optional: CLI providers may only expose a completed
 * response, in which case callers must fall back to `prompt()` and emit one
 * delta. Providers that support HTTP/SSE or an equivalent native stream can
 * yield deltas without changing the existing reasoning contract.
 */
export type ReasoningTextStream = AsyncIterable<string>;

export interface StructuredDelegationOptions {
  signal?: AbortSignal;
  context?: string;
  maxRetries?: number;
  /** Optional native constrained-sampling request. Validation remains the fallback. */
  constrainedSampling?: ConstrainedSampling;
  /** Required when constrainedSampling is used; no profile means fail-closed for `require`. */
  capabilityProfile?: Pick<
    BackendCapabilityProfile['capabilities'],
    'supportsStrictTools' | 'supportsGrammarTools'
  >;
}

export interface BestOfDelegationOptions extends StructuredDelegationOptions {
  candidateCount?: number;
  judgeInstructions?: string;
}

export interface PeerAdviceInput {
  question: string;
  context?: string;
  tone?: 'concise' | 'careful' | 'adversarial';
  preferred_provider?: string;
  preferred_label?: string;
}

export interface PeerAdviceResult {
  advisor_label: string;
  advisor_provider?: string;
  recommendation: string;
  risks: string[];
  follow_up_questions: string[];
  confidence: 'low' | 'medium' | 'high';
  peer_used: boolean;
}

/**
 * Hosted tools: tools the backend's own runtime is connected to (for the claude
 * CLI, the MCP connectors of the operator's claude.ai login), as opposed to the
 * caller-defined tools of `generateWithTools`. They act with the identity of the
 * backend's launch, so a tenant-bound launch exposes none.
 */
export interface HostedToolDescriptor {
  /** Fully qualified tool name, e.g. mcp__claude_ai_Slack__slack_read_channel. */
  name: string;
  /** Server segment of the name, e.g. claude_ai_Slack. */
  server: string;
}
export interface HostedToolInventory {
  backend: string;
  /** Whose connections the tools act with. */
  identity: 'operator' | 'tenant_bound';
  observed_at: string;
  /** Discovery keywords that were searched (servers). */
  queried: string[];
  tools: HostedToolDescriptor[];
  cost_usd?: number;
  /** Backend or server discovery failures. Errors must exclude connector credentials. */
  unavailable?: Array<{ backend: string; server?: string; error: string }>;
}
export interface HostedToolInvocation {
  tool: string;
  /** Exact arguments; the call is rejected when the runtime used different ones. */
  args: Record<string, unknown>;
  /** Model that drives the call when the runtime needs one (e.g. haiku). */
  model?: string;
  timeoutMs?: number;
  /**
   * Tool-name patterns (regex sources) of write effects. A runtime that cannot
   * grant exactly one tool denies every tool that matches `write` or matches
   * neither list; reads it cannot exclude are tolerated (the result is still
   * verified to come from the one registered call).
   */
  effectPatterns?: { read: string[]; write: string[] };
}
export interface HostedToolResult {
  tool: string;
  args: Record<string, unknown>;
  captured_at: string;
  /** Raw result content blocks, as the tool returned them. */
  content: unknown[];
  content_sha256: string;
  cost_usd?: number;
}

export interface ReasoningBackend {
  name: string;
  /** Optional provider-specific notes; never overrides Kyberion governance. */
  getRuntimeInstructions?(options?: ReasoningCallOptions): string[];
  /** Provider identity selected by a routing wrapper for runtime notes. */
  getRuntimeProviderName?(options?: ReasoningCallOptions): string;
  /** Divergence — produce independent hypotheses per persona. */
  divergePersonas(
    input: DivergeHypothesisInput,
    options?: ReasoningCallOptions
  ): Promise<HypothesisSketch[]>;
  /** Cross-critique — each persona critiques the others' hypotheses. */
  crossCritique(input: CritiqueInput, options?: ReasoningCallOptions): Promise<CritiqueResult>;
  /** Persona synthesis — derive a counterparty persona from a relationship node. */
  synthesizePersona(
    input: PersonaSynthesisInput,
    options?: ReasoningCallOptions
  ): Promise<SynthesizedPersona>;
  /** Fork — propose N short-horizon branches from surviving hypotheses. */
  forkBranches(input: BranchForkInput, options?: ReasoningCallOptions): Promise<ForkedBranch[]>;
  /** Simulate — run short-horizon simulations of branches. */
  simulateBranches(
    input: SimulationInput,
    options?: ReasoningCallOptions
  ): Promise<SimulationResult>;
  /** Extract structured requirements from raw elicitation-source text. */
  extractRequirements(
    input: ExtractRequirementsInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedRequirements>;
  /** Derive an architectural design spec from a requirements draft. */
  extractDesignSpec(
    input: ExtractDesignSpecInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedDesignSpec>;
  /** Derive a test plan (test-case-adf-compatible cases) from requirements + optional design. */
  extractTestPlan(
    input: ExtractTestPlanInput,
    options?: ReasoningCallOptions
  ): Promise<ExtractedTestPlan>;
  /** Decompose requirements + design into an ordered implementation task plan. */
  decomposeIntoTasks(
    input: DecomposeIntoTasksInput,
    options?: ReasoningCallOptions
  ): Promise<DecomposedTaskPlan>;
  /**
   * Delegate a complex, multi-step task to an autonomous sub-agent.
   *
   * R5 execution-start contract: an implementation reports the moment its
   * delegation's side effects become possible — wrap the body in
   * `runStartReportingDelegation` and make every dispatch path call
   * `markDelegationExecutionStarted()` before it can act (a child spawned
   * through `spawnWithDelegationEnv` marks itself; an SDK / ACP / harness
   * path marks right before it hands over the prompt; a tool loop marks
   * before its first tool). A failure before that mark is then provably
   * pre-start, so a keyed delegation may retry or fail over. A backend that
   * does not report is treated conservatively: an unknown start state on a
   * keyed delegation counts as started (no retry, no failover, terminal
   * replay). Report measured usage / served model with
   * `reportDelegationResultMetadata` — never zero-fill. Gate:
   * `tests/delegation-start-reporting.test.ts` (documented exceptions in
   * `tests/fixtures/delegation-start-reporting-allowlist.json`).
   */
  delegateTask(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): Promise<string>;
  /**
   * QM-06: drop any provider-side session state. Called on both sides of a
   * failover switch so neither backend serves a later call with a stale
   * provider session. Optional — backends without session continuity omit it.
   */
  resetSession?(): Promise<void> | void;
  /** Optional adopter for a provider-native subagent surface. */
  getNativeSubagentAdopter?(): NativeSubagentAdopter | null;
  /**
   * Governed adapter identifiers of every candidate that could serve a call,
   * in try order — failover chains list all candidates; single adapters omit
   * it (callers fall back to `name`). Advisory callers evaluate the tier
   * contract per identifier rather than trusting the chain head.
   */
  advisoryCandidateNames?(): string[];
  /** Whether this backend requires the native adopter when delegation is requested. */
  requiresNativeSubagent?(): boolean;
  /** Start an id-addressable delegation that can be joined or cancelled. */
  delegateTaskHandle?(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): DelegationHandle;
  /** Run a plain prompt against the active reasoning backend. */
  prompt(prompt: string, options?: ReasoningCallOptions): Promise<string>;
  /** Optional provider-native text stream; callers must support prompt fallback. */
  streamPrompt?(prompt: string, options?: ReasoningCallOptions): ReasoningTextStream;
  /** (Optional) Execute a prompt with tool access (Function Calling / Tool Use). */
  generateWithTools?(
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ): Promise<GenerateWithToolsResult>;
  /**
   * (Optional) Discover hosted tools whose server matches one of `servers`
   * (keywords such as "Slack" or "Box"). Read-only; no hosted tool is called.
   */
  listHostedTools?(query: { servers: string[] }): Promise<HostedToolInventory>;
  /**
   * (Optional) Call exactly one hosted tool with exactly the given arguments and
   * return its raw result. Implementations must not grant any other tool.
   */
  invokeHostedTool?(request: HostedToolInvocation): Promise<HostedToolResult>;
  /** (Optional) Whether this backend serves `tool`; absent means every hosted tool it lists. */
  handlesHostedTool?(tool: string): boolean;
  /**
   * (Optional) Run a prompt with images attached.
   *
   * Optional because most backends here are CLI bridges that take text on
   * stdin and have nowhere to put an image. Callers must check
   * `backendSupportsVision` and degrade explicitly — a caller that silently
   * falls back to a text prompt would be asking a model to describe pictures
   * it was never shown, and would get confident answers about nothing.
   */
  promptWithImages?(
    prompt: string,
    images: ReasoningImageAttachment[],
    options?: ReasoningCallOptions
  ): Promise<string>;
  /** Explicit capability override for adapters that expose an optional image path. */
  supportsVision?: boolean;
}

/** A local image file to attach to a reasoning call. */
export interface ReasoningImageAttachment {
  /** Absolute path to the image on this host. */
  path: string;
  media_type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
}

/** True when this backend can actually look at images. */
export function backendSupportsVision(
  backend: Pick<ReasoningBackend, 'promptWithImages' | 'supportsVision'>
): boolean {
  return backend.supportsVision !== false && typeof backend.promptWithImages === 'function';
}

/** Images larger than this are refused rather than silently truncated. */
export const MAX_REASONING_IMAGE_BYTES = 5 * 1024 * 1024;
/** More attachments than this in one call is almost always a mistake. */
export const MAX_REASONING_IMAGES = 20;
export const MAX_REASONING_IMAGE_BYTES_TOTAL = 20 * 1024 * 1024;

export function validateReasoningImageAttachmentPaths(
  images: readonly ReasoningImageAttachment[]
): void {
  const root = pathResolver.rootDir();
  const scope = getReasoningPayloadScope();
  for (const image of images) {
    const resolved = path.resolve(image.path);
    const relative = path.relative(root, resolved).replace(/\\/g, '/');
    if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) {
      throw new Error('[VISION_PATH_DENIED] image attachment must stay under the project root');
    }
    if (scope && scope.tier !== 'public') {
      const expected = `active/missions/${scope.tier}/`;
      const projectExpected = `active/projects/${scope.tier}/`;
      if (!relative.startsWith(expected) && !relative.startsWith(projectExpected)) {
        throw new Error(
          `[VISION_TIER_MISMATCH] ${scope.tier} image must remain in a tiered mission/project path`
        );
      }
    }
  }
}

export interface ReasoningBackendCandidate {
  backend: ReasoningBackend;
  provider?: string;
  label?: string;
  model?: string;
  instance?: string;
}

export interface ReasoningFailoverPolicy {
  max_attempts: number;
  max_in_place_retries: number;
  on_unsupported_parameter?: 'reject' | 'warn-and-drop' | 'translate';
}
