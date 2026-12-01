// Task types executeApprovedClaudeTaskSession can run; others stop at session creation.
import { compileUserIntentFlow } from '@agent/core/intent/intent-contract';
import { resolveAcceptedPipelineBinding } from '@agent/core/accepted-pipeline-bindings';
import { createAssistantCompilerRequest } from '@agent/core/assistant-compiler-request';
import { createAssistantDelegationRequest } from '@agent/core/mission/delegation-request';
import {
  createTaskSession,
  getTaskIntentBuilder,
  saveTaskSession,
  validateTaskSession,
  type TaskSession,
} from '@agent/core/task/task-session';
import { requireTaskSessionWorkItem } from '@agent/core/task/task-session-tracking';
import { executeApprovedClaudeTaskSession } from '@agent/core/provider/claude-task-session-executor';
import { formatClarificationPacket } from '@agent/core/intent/intent-clarification-format';
import { installReasoningBackends } from '@agent/core/reasoning/reasoning-bootstrap';
import { buildOrganizationWorkLoopSummary } from '@agent/core/workforce/work-design';
import { currentScope, resolveScopeContext } from '@agent/core/scope-context';
import { safeExistsSync } from '@agent/core/secure-io';
import {
  chooseExecutionIntent,
  gatherImprovementHints,
  type IntentResolutionPacket,
} from '@agent/core/intent/intent-resolution';
import { resolveRoutingDecision } from '@agent/core/intent';
import { issueMissionFromProposal } from '@agent/core/surface/surface-mission-proposals';
import { createStandardYargs } from '@agent/core/cli-utils';
import { resolveIntentToSteps } from '../libs/actuators/orchestrator-actuator/src/super-nerve/resolver.js';
import { executeRegisteredSuperPipeline } from '@agent/core/super-nerve-execution-port';
import { readJsonInput, resolveAdfInputPath } from './refactor/adf-input.js';
import { defineScript, isDirectScript, ScriptExitError } from './lib/harness.js';
import { executePipelineFile } from './run_pipeline.js';
import { PipelineSuspendedError } from './pipeline/pipeline-execution-part-bootstrap.js';
const CLAUDE_TASK_SESSION_TYPES = new Set(['browser', 'report_document', 'document_generation']);

export const RUN_INTENT_USAGE =
  'Usage: pnpm intent:run -- <intent_id> [--input <context.json>] [--scenario-only] [--work-item-id <id>]';

type IntentGatewayResult = Record<string, unknown>;

export async function executeAcceptedPipelineRoute(input: {
  pipelineRef: string;
  context: Record<string, unknown>;
  execute?: typeof executePipelineFile;
}): Promise<IntentGatewayResult> {
  try {
    const result = await (input.execute || executePipelineFile)(input.pipelineRef, {
      context: input.context,
      trustResolved: true,
      quiet: true,
    });
    const failed = result.results.some((entry) => entry.status === 'failed');
    return {
      status: failed ? 'failed' : 'completed',
      route: 'accepted_pipeline_binding',
      pipeline_ref: input.pipelineRef,
      results: result.results,
      trace_path: result.persistedPath,
    };
  } catch (error) {
    if (error instanceof PipelineSuspendedError) {
      return {
        status: 'suspended',
        route: 'accepted_pipeline_binding',
        pipeline_ref: input.pipelineRef,
        approval_request_id: error.suspension.approval_request_id,
      };
    }
    return {
      status: 'failed',
      route: 'accepted_pipeline_binding',
      pipeline_ref: input.pipelineRef,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Dispatch a catalog intent whose resolution shape is `task_session` to the
 * governed task-session route (same one the surface orchestrator uses).
 * Returns true when the intent was handled here; false hands control back to
 * the LLM-compile fallback.
 */
async function tryTaskSessionDispatch(
  packet: IntentResolutionPacket,
  utterance: string,
  scope: TaskSession['project_context'],
  itemId?: string
): Promise<IntentGatewayResult | false> {
  if (packet.selected_resolution?.shape !== 'task_session' || !packet.selected_intent_id) {
    return false;
  }
  const builder = getTaskIntentBuilder(packet.selected_intent_id);
  if (!builder) return false;

  const sessionIntent = builder(utterance.trim());
  const missing = sessionIntent.requirements?.missing || [];
  const session = createTaskSession({
    surface: 'terminal',
    taskType: sessionIntent.taskType,
    status: missing.length ? 'collecting_requirements' : 'planning',
    intentId: sessionIntent.intentId || packet.selected_intent_id,
    goal: sessionIntent.goal,
    projectContext: {
      ...sessionIntent.projectContext,
      ...(scope?.project_id ? { project_id: scope.project_id } : {}),
      ...(scope?.organization_id ? { organization_id: scope.organization_id } : {}),
      ...(scope?.tenant_slug ? { tenant_slug: scope.tenant_slug } : {}),
      ...(scope?.tier ? { tier: scope.tier } : {}),
      scope_verified: true,
    },
    requirements: sessionIntent.requirements,
    payload: sessionIntent.payload,
  });
  if (itemId) {
    session.work_item_id = requireTaskSessionWorkItem(itemId, session.project_context).item_id;
  }
  const validation = validateTaskSession(session);
  if (!validation.valid) {
    throw new Error(`generated task session is invalid: ${validation.errors.join('; ')}`);
  }
  const sessionPath = saveTaskSession(session);

  if (missing.length || !CLAUDE_TASK_SESSION_TYPES.has(session.task_type)) {
    return {
      status: missing.length ? 'collecting_requirements' : 'task_session_created',
      session_id: session.session_id,
      session_path: sessionPath,
      ...(session.work_item_id ? { work_item_id: session.work_item_id } : {}),
      intent_id: packet.selected_intent_id,
      task_type: session.task_type,
      missing_inputs: missing,
    };
  }

  const result = await executeApprovedClaudeTaskSession({
    session,
    queryText: utterance,
    agentId: 'run-intent-gateway',
    channel: 'terminal',
  });
  return {
    status: 'completed',
    session_id: result.session.session_id,
    ...(session.work_item_id ? { work_item_id: session.work_item_id } : {}),
    kind: result.kind,
    output_path: result.outputPath,
    output_preview: result.output.slice(0, 500),
  };
}

export async function main(args: string[] = []): Promise<IntentGatewayResult> {
  if (args.includes('--help') || args.includes('-h')) {
    return { status: 'help', usage: RUN_INTENT_USAGE };
  }

  const argv = await createStandardYargs(['node', 'run_intent', ...args])
    .option('intent', { alias: 'n', type: 'string', description: 'Semantic intent ID or keyword' })
    .option('work-item-id', {
      type: 'string',
      description: 'Track a Task Session under an existing Issue',
    })
    .option('input', { alias: 'i', type: 'string', description: 'Context ADF path' })
    .option('compiler-provider', {
      type: 'string',
      choices: ['codex', 'gemini', 'claude'],
      description: 'LLM provider for intent/work-loop compilation',
    })
    .option('compiler-model', {
      type: 'string',
      description: 'LLM model for intent/work-loop compilation',
    })
    .option('compiler-model-provider', {
      type: 'string',
      description: 'Provider-specific model backend identifier',
    })
    .option('delegate-via-assistant', {
      type: 'boolean',
      default: false,
      description:
        'Emit an assistant delegation request artifact instead of running deterministically',
    })
    .option('compile-via-assistant', {
      type: 'boolean',
      default: false,
      description:
        'Emit an assistant compiler request artifact without running the local LLM compiler',
    })
    .option('scenario-only', {
      type: 'boolean',
      default: false,
      description:
        'Resolve the user request into a governed use-case scenario without executing side effects',
    })
    .option('delegate-mode', {
      type: 'string',
      choices: ['plan_only', 'investigate', 'implement'],
      default: 'plan_only',
      description: 'Delegation mode for the assistant request',
    })
    .option('delegate-provider', {
      type: 'string',
      choices: ['codex', 'gemini', 'claude'],
      description: 'Preferred provider for assistant-side delegation',
    })
    .option('delegate-model', {
      type: 'string',
      description: 'Preferred model for assistant-side delegation',
    })
    .option('delegate-model-provider', {
      type: 'string',
      description: 'Preferred backend/provider hint for assistant-side delegation',
    })
    .parseSync();

  const intent = argv.intent || (argv._[0] as string);
  if (!intent) {
    throw new ScriptExitError(
      1,
      'Usage: node dist/scripts/run_intent.js <intent_id> [--input context.json]'
    );
  }

  // Bootstrap the reasoning backend before any compile/clarification step, so
  // the gateway degrades loudly (LC-08) instead of silently serving stub output.
  installReasoningBackends();

  let context = {};
  if (argv.input && safeExistsSync(resolveAdfInputPath(argv.input as string))) {
    context = readJsonInput(argv.input as string);
  }
  const tier = (context as any)?.tier as 'personal' | 'confidential' | 'public' | undefined;
  const tenantId =
    (context as any)?.tenant_id ||
    (context as any)?.tenantId ||
    (context as any)?.tenant_slug ||
    (context as any)?.tenantSlug ||
    resolveScopeContext().tenant_slug;
  // D7: the request is resolved once here; everything downstream reads the
  // carried packet and RoutingDecision instead of re-resolving the utterance.
  const { packet, decision: routingDecision } = resolveRoutingDecision(intent, {
    tier,
    tenantId: typeof tenantId === 'string' ? tenantId : undefined,
  });
  const runtimeContext = {
    ...(packet.selected_parameters || {}),
    ...(context as Record<string, unknown>),
    resolution_packet: packet,
    routing_decision: routingDecision,
    // Preserve the utterance for intent-specific parameter extraction after
    // the canonical resolver has selected an intent ID.
    source_text: intent,
  };
  const contextText = (key: string): string | undefined => {
    const value = (context as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  };
  const fastPathWorkScope = buildOrganizationWorkLoopSummary({
    intentId: packet.selected_intent_id,
    shape: packet.selected_resolution?.shape,
    utterance: intent,
    tier,
    projectId: contextText('project_id'),
  });

  const scope = resolveScopeContext({
    tier: tier || 'public',
    tenant_slug: typeof tenantId === 'string' ? tenantId : undefined,
    organization_id: contextText('organization_id'),
    project_id: contextText('project_id'),
  });
  const acceptedBinding = resolveAcceptedPipelineBinding({
    packet,
    scope,
    governance: {
      execution_shape: fastPathWorkScope.work_scope_decision?.execution_shape,
      requires_approval: fastPathWorkScope.authority.requires_approval,
      active_mission: Boolean(contextText('mission_id')),
      viewer_scope_authorized: true,
    },
  });

  if (argv.workItemId !== undefined) {
    if (
      !argv.workItemId.trim() ||
      argv.scenarioOnly ||
      argv.compileViaAssistant ||
      argv.delegateViaAssistant ||
      acceptedBinding ||
      routingDecision.promotion.execution_shape !== 'task_session' ||
      fastPathWorkScope.work_scope_decision?.execution_shape !== 'task_session'
    ) {
      throw new ScriptExitError(1, '--work-item-id requires an executable Task Session route');
    }
  }

  const compilerOptions = {
    provider: argv.compilerProvider as 'codex' | 'gemini' | 'claude' | undefined,
    model: argv.compilerModel as string | undefined,
    modelProvider: argv.compilerModelProvider as string | undefined,
  };

  const compileFlow = async () =>
    compileUserIntentFlow(
      {
        text: intent,
        locale: String((context as any)?.locale || ''),
        projectId: contextText('project_id'),
        projectName: (context as any)?.project_name,
        trackId: (context as any)?.track_id,
        trackName: (context as any)?.track_name,
        tier,
        tenantId: typeof tenantId === 'string' ? tenantId : undefined,
        serviceBindings: Array.isArray((context as any)?.service_bindings)
          ? (context as any).service_bindings
          : [],
        runtimeContext,
        resolutionPacket: packet,
      },
      compilerOptions
    );

  if (argv.scenarioOnly) {
    const compiled = await compileFlow();
    return {
      status: compiled.useCaseScenario?.handoff.status || 'blocked',
      next_action: compiled.useCaseScenario?.handoff.next_action,
      use_case_scenario: compiled.useCaseScenario,
      clarification_packet: compiled.clarificationPacket,
      ...(compiled.clarificationPacket
        ? { clarification_text: formatClarificationPacket(compiled.clarificationPacket) }
        : {}),
      routing_decision: compiled.routingDecision,
    };
  }

  if (argv.compileViaAssistant) {
    const compilerRequest = createAssistantCompilerRequest({
      source: { origin: 'cli', channel: 'run_intent' },
      sourceText: intent,
      locale: String((context as any)?.locale || ''),
      projectId: contextText('project_id'),
      projectName: (context as any)?.project_name,
      trackId: (context as any)?.track_id,
      trackName: (context as any)?.track_name,
      tier,
      serviceBindings: Array.isArray((context as any)?.service_bindings)
        ? (context as any).service_bindings
        : [],
      runtimeContext,
      preferredProvider:
        (argv.delegateProvider as 'codex' | 'gemini' | 'claude' | undefined) ||
        compilerOptions.provider,
      preferredModel: (argv.delegateModel as string | undefined) || compilerOptions.model,
      preferredModelProvider:
        (argv.delegateModelProvider as string | undefined) || compilerOptions.modelProvider,
    });
    return {
      compiler_request_path: compilerRequest.requestPath,
      write_back_path: compilerRequest.request.expected_output.write_back_path,
      compiler_request: compilerRequest.request,
    };
  }

  if (argv.delegateViaAssistant) {
    const compiled = await compileFlow();
    const delegation = createAssistantDelegationRequest({
      source: { origin: 'cli', channel: 'run_intent' },
      sourceText: intent,
      intentContract: compiled.intentContract,
      workLoop: compiled.workLoop,
      clarificationPacket: compiled.clarificationPacket,
      locale: String((context as any)?.locale || ''),
      projectId: contextText('project_id'),
      projectName: (context as any)?.project_name,
      trackId: (context as any)?.track_id,
      trackName: (context as any)?.track_name,
      tier: (context as any)?.tier,
      serviceBindings: Array.isArray((context as any)?.service_bindings)
        ? (context as any).service_bindings
        : [],
      mode: argv.delegateMode as 'plan_only' | 'investigate' | 'implement',
      preferredProvider:
        (argv.delegateProvider as 'codex' | 'gemini' | 'claude' | undefined) ||
        compilerOptions.provider,
      preferredModel: (argv.delegateModel as string | undefined) || compilerOptions.model,
      preferredModelProvider:
        (argv.delegateModelProvider as string | undefined) || compilerOptions.modelProvider,
    });
    return {
      delegation_request_path: delegation.requestPath,
      write_back_path: delegation.request.expected_output.write_back_path,
      compiled,
      execution_brief: compiled.executionBrief,
      routing_decision: compiled.routingDecision,
      delegation_request: delegation.request,
      ...(compiled.clarificationPacket
        ? { clarification_text: formatClarificationPacket(compiled.clarificationPacket) }
        : {}),
    };
  }

  if (acceptedBinding) {
    const execution = await executeAcceptedPipelineRoute({
      pipelineRef: acceptedBinding.pipeline_ref,
      context: runtimeContext,
    });
    return {
      ...execution,
      intent_id: packet.selected_intent_id,
      binding_id: acceptedBinding.binding_id,
    };
  }

  try {
    // GAP1 convergence: drive execution off the canonical resolver's confident
    // selection (packet) rather than re-resolving the raw utterance separately.
    // The engine registers the Super-Nerve execution port as a side effect;
    // defer that registration until an execution branch actually needs it so
    // importing this gateway or asking for help remains side-effect free.
    await import('../libs/actuators/orchestrator-actuator/src/super-nerve/index.js');
    const executionIntent = chooseExecutionIntent(packet, intent);
    // Improvement loop (④→①): surface accumulated lessons (feedback-loop hints +
    // promoted memory, ingested into the knowledge index) into the execution
    // context so past learning biases this run. Best-effort; never blocks.
    const improvementHints = await gatherImprovementHints(executionIntent);
    const executionContext = improvementHints.length
      ? { ...runtimeContext, knowledge_hints: improvementHints }
      : runtimeContext;
    const steps = await resolveIntentToSteps(executionIntent, executionContext);
    if (argv.workItemId !== undefined) {
      throw new ScriptExitError(
        1,
        'This intent uses a deterministic route. Run it without --work-item-id.'
      );
    }
    const result = await executeRegisteredSuperPipeline(steps, executionContext, {});
    return result as IntentGatewayResult;
  } catch (err: any) {
    if (argv.workItemId !== undefined && err instanceof ScriptExitError) throw err;
    const deterministicExecutionError = err instanceof Error ? err.message : String(err);
    // Catalog intents shaped `task_session` (e.g. generate-report) have no
    // pipeline steps by design — run them through the governed task-session
    // route instead of degrading to a compile-only contract.
    const activeScope = currentScope();
    const taskSessionResult = await tryTaskSessionDispatch(
      packet,
      intent,
      {
        tier: activeScope.tier,
        tenant_slug: activeScope.tenant_slug,
        organization_id: activeScope.organization_id,
        project_id: activeScope.project_id,
      },
      argv.workItemId?.trim()
    );
    if (taskSessionResult) {
      return {
        ...taskSessionResult,
        deterministic_execution_error: deterministicExecutionError,
      };
    }
    if (argv.workItemId !== undefined) {
      throw new ScriptExitError(1, 'This intent has no Task Session handler');
    }
    const compiled = await compileFlow();
    // SN-01: mission-shaped requests from the CLI ride the same orchestration
    // chain as Slack/Chronos instead of stopping at a compile-only contract.
    const executionShape =
      compiled.workLoop?.work_scope_decision?.execution_shape ||
      compiled.workLoop?.resolution?.execution_shape;
    if (executionShape === 'mission') {
      const scope = resolveScopeContext({
        tier,
        tenant_slug: typeof tenantId === 'string' ? tenantId : undefined,
        organization_id: contextText('organization_id'),
        project_id: contextText('project_id'),
      });
      const issued = await issueMissionFromProposal({
        surface: 'terminal',
        channel: 'terminal',
        thread: Date.now().toString(),
        proposal: {
          intent: 'create_mission',
          summary: compiled.intentContract?.goal?.summary || intent,
          mission_type: 'development',
          tier: scope.tier,
          why: 'CLI request classified as mission-shaped by the intent compiler.',
        },
        sourceText: intent,
        routingDecision: compiled.routingDecision,
        requestedBy: 'mission_controller',
        ...(scope.tenant_slug || (scope.tier === 'public' && scope.project_id)
          ? {
              scope: {
                ...(scope.tenant_slug ? { tenant_slug: scope.tenant_slug } : {}),
                ...(scope.organization_id ? { organization_id: scope.organization_id } : {}),
                ...(scope.project_id ? { project_id: scope.project_id } : {}),
                ...(scope.tier ? { tier: scope.tier } : {}),
              },
            }
          : {}),
      });
      return {
        status: 'mission_issued',
        deterministic_execution_error: deterministicExecutionError,
        mission_id: issued.missionId,
        orchestration_status: issued.orchestrationStatus,
        orchestration_job_path: issued.orchestrationJobPath,
        follow: `node dist/scripts/mission_controller.js status ${issued.missionId}`,
      };
    }
    return {
      ...compiled,
      deterministic_execution_error: deterministicExecutionError,
      ...(compiled.clarificationPacket
        ? { clarification_text: formatClarificationPacket(compiled.clarificationPacket) }
        : {}),
    };
  }
}

export const runIntent = defineScript({
  name: 'intent:run',
  flags: ['json'],
  run: async ({ argv, print }) => {
    const result = await main(argv);
    print(result);
    return result;
  },
});

if (
  isDirectScript(import.meta.url, 'run_intent.ts') ||
  isDirectScript(import.meta.url, 'run_intent.js')
)
  void runIntent();
