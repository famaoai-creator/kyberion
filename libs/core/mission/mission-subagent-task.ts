import { randomUUID } from 'node:crypto';
import { createLogger } from '../logger.js';
import { isRecord } from '../foundation/text.js';
import { getRegisteredEnvText, setRegisteredEnv } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import { normalizeEventScope, type EventScope } from '../event/event-scope.js';
import { appendSupervisorEvent } from '../agent/agent-runtime-events.js';
import { executeWithServedModel } from '../workforce/delegation-execution-tracker.js';
import { normalizeDelegationUsage } from '../workforce/delegation-result.js';
import { loadModelRegistry, type TaskModelHint } from '../reasoning/reasoning-model-routing.js';
import { resolveObservedModelId } from '../reasoning/model-performance-index.js';
import {
  ReasoningSelectionError,
  resolveReasoningRouteCandidates,
} from '../reasoning/reasoning-route-resolver.js';
import type { AgentExecutionReceipt } from '../agent/agent-execution-port.js';
import type { AgentContextMode } from '../contracts/context-boundary.js';
import type { ReasoningBackend } from '../reasoning/reasoning-backend.js';
import {
  buildTaskReasoningBackend,
  type TaskReasoningBackendOptions,
} from '../workforce/task-execution-port.js';
import type { WorkItem } from '../workforce/work-coordination.js';
import type { ContextSecurityScope } from '../governance/context-security-scope.js';
import { currentScopeEnvelope } from '../scope-envelope.js';
import {
  delegateCoordinatedCliSubagentTask,
  type CoordinatedAgentExecutionReceipt,
} from '../agent/coordinated-agent-execution-port.js';
import { HarnessSubagentDispatcher } from '../agent/agent-dispatch.js';
import {
  assertProviderCanProjectProfile,
  resolveCliProviderDescriptorOrNull,
} from '../provider/provider-permission-profiles.js';
import { isAgentRuntimeApprovalPendingError } from '../agent/agent-prompt-approval-port.js';
import type {
  WorkItemDispatchAdapters,
  WorkItemExecutionOutcome,
} from './mission-workitem-dispatch-review.js';

const logger = createLogger('mission-subagent-task');

/** WorkItem metadata pins its implementation. Independent reviews use their own role binding. */
export function explicitWorkItemModel(
  item: WorkItem,
  purpose?: 'implementation' | 'review'
): string | undefined {
  const raw = item.metadata?.model_id;
  if (purpose === 'review' || typeof raw !== 'string' || !raw.trim()) return undefined;
  const models = loadModelRegistry().models;
  const id = resolveObservedModelId(raw, models);
  const entry = models.find((model) => model.model_id === id);
  if (!entry || entry.status === 'blocked' || entry.status === 'deprecated') {
    throw new Error(
      '[WORKITEM_MODEL_INVALID] Explicit WorkItem model is not eligible in the model registry'
    );
  }
  return raw.trim();
}

export function getWorkItemTaskId(item: WorkItem): string | undefined {
  const metadata = (item.metadata || {}) as Record<string, unknown>;
  const taskId = metadata.task_id;
  if (typeof taskId === 'string' && taskId.trim()) return taskId.trim();
  const sourceRef = String(item.source_ref || '').trim();
  const match = sourceRef.match(/^mission:[^:]+:(.+)$/u);
  return match?.[1] || undefined;
}

export function workItemExpectsFiles(item: WorkItem): boolean {
  const metadata = (item.metadata || {}) as Record<string, unknown>;
  return Boolean(
    metadata.deliverable ||
    metadata.target_path ||
    String(metadata.expected_output_format || '') === 'files'
  );
}

export async function delegateSubagentTask(input: {
  item: WorkItem;
  teamRole?: string;
  taskModelHint?: TaskModelHint;
  operatorModel?: string;
  assigneePeerId?: string;
  prompt: string;
  routingOptions: Record<string, unknown>;
  adapters: WorkItemDispatchAdapters;
  notes: string[];
  signal: AbortSignal;
  securityScope: ContextSecurityScope;
  contextMode: AgentContextMode;
  purpose?: 'implementation' | 'review';
  /**
   * KD-05 tier the delegation must run under — resolved by the caller from
   * the team role × purpose ceiling (resolveDelegationCapabilityProfile).
   * Falls back to the purpose-only floor for legacy callers.
   */
  capabilityProfile?: string;
}): Promise<WorkItemExecutionOutcome> {
  const delegationContext = input.purpose === 'review' ? 'workitem-review' : 'workitem';
  const capabilityProfile =
    input.capabilityProfile ?? (input.purpose === 'review' ? 'explorer' : 'implementer');
  const delegationIdentity = input.assigneePeerId || input.item.assignee_peer_id;
  const delegationContextRef = delegationIdentity
    ? `${delegationContext}:${input.item.item_id}:agent=${delegationIdentity}`
    : `${delegationContext}:${input.item.item_id}`;
  const missionId = input.securityScope.mission_id || input.item.context?.mission_id;
  const taskId =
    input.securityScope.task_id ||
    input.item.context?.task_id ||
    getWorkItemTaskId(input.item) ||
    input.item.item_id;
  let telemetryScope: EventScope | undefined;
  if (missionId && input.securityScope.write_tier && input.teamRole && input.taskModelHint) {
    try {
      telemetryScope = normalizeEventScope({
        scope_kind: 'task',
        tier: input.securityScope.write_tier,
        tenant_slug: input.securityScope.tenant_slug || input.securityScope.tenant_id,
        organization_id: input.securityScope.organization_id,
        project_id: input.securityScope.project_id,
        mission_id: missionId,
        task_id: taskId,
      });
    } catch {
      // An incomplete legacy scope cannot identify a statistics partition.
    }
  }
  const executeText = async (): Promise<AgentExecutionReceipt> => {
    const startedAt = nowIso();
    let provider = input.adapters.nativeSubagentTask
      ? 'injected-native-subagent'
      : 'injected-task-adapter';
    let backend: ReasoningBackend | undefined;
    let selecting = true;
    try {
      // The coordinated port has now claimed the WorkItem and bound its task
      // credentials. Never capture the host singleton before this boundary.
      const { model: suggested, ...callOptions } = input.routingOptions;
      const explicitModel = explicitWorkItemModel(input.item, input.purpose) ?? input.operatorModel;
      const model = explicitModel ?? suggested;
      const advisory =
        !explicitModel && typeof model === 'string' && model === input.taskModelHint?.model_id;
      const reasoningRole =
        typeof input.routingOptions.role === 'string'
          ? input.routingOptions.role
          : input.purpose === 'review'
            ? 'background_review'
            : 'subagent';
      const requestedOptions = explicitModel
        ? { ...callOptions, model: explicitModel }
        : input.routingOptions;
      let injectedOptions = requestedOptions;
      if (
        (advisory || explicitModel) &&
        (input.adapters.nativeSubagentTask || input.adapters.delegateTask)
      ) {
        const [effective] = resolveReasoningRouteCandidates({
          role: reasoningRole,
          ...(explicitModel
            ? { requestedModel: explicitModel }
            : { advisoryModel: model as string }),
          ...(typeof input.routingOptions.mode === 'string'
            ? { requestedMode: input.routingOptions.mode }
            : {}),
          ...(typeof input.routingOptions.route_profile === 'string'
            ? { requestedProfile: input.routingOptions.route_profile }
            : {}),
          scope: currentScopeEnvelope()?.identity ?? telemetryScope,
        });
        injectedOptions = effective?.model
          ? { ...callOptions, model: explicitModel ?? effective.model }
          : callOptions;
      }
      if (!input.adapters.nativeSubagentTask && !input.adapters.delegateTask) {
        backend = buildTaskReasoningBackend({
          ...(typeof input.routingOptions.mode === 'string'
            ? { mode: input.routingOptions.mode as TaskReasoningBackendOptions['mode'] }
            : {}),
          ...(typeof model === 'string' ? (advisory ? { advisoryModel: model } : { model }) : {}),
          ...(isRecord(input.routingOptions.samplingParams)
            ? {
                samplingParams: input.routingOptions
                  .samplingParams as TaskReasoningBackendOptions['samplingParams'],
              }
            : {}),
          role: reasoningRole,
          ...(typeof input.routingOptions.route_profile === 'string'
            ? { profile: input.routingOptions.route_profile }
            : typeof input.routingOptions.profile === 'string'
              ? { profile: input.routingOptions.profile }
              : {}),
        });
        provider = backend.name;
        if (resolveCliProviderDescriptorOrNull(backend.name)) {
          assertProviderCanProjectProfile(backend.name, capabilityProfile);
        }
      }
      selecting = false;
      const nativeDispatcher = new HarnessSubagentDispatcher();
      const nativeAdopter = backend?.getNativeSubagentAdopter?.() ?? null;
      let nativeSubagent: Record<string, unknown> | undefined;
      const run = async () => {
        if (input.adapters.nativeSubagentTask) {
          const result = await input.adapters.nativeSubagentTask(
            input.prompt,
            delegationContextRef,
            {
              ...injectedOptions,
              context_mode: input.contextMode,
              signal: input.signal,
            }
          );
          nativeSubagent = result.nativeSubagent;
          return result.text;
        }
        if (input.adapters.delegateTask) {
          return input.adapters.delegateTask(input.prompt, delegationContextRef, {
            ...injectedOptions,
            context_mode: input.contextMode,
            signal: input.signal,
          });
        }
        return nativeDispatcher.dispatch(input.prompt, delegationContextRef, backend!, {
          ...(advisory ? callOptions : requestedOptions),
          context_mode: input.contextMode,
          profile: capabilityProfile,
          role: input.purpose === 'review' ? 'reviewer' : 'implementer',
          signal: input.signal,
        });
      };
      const runTurn = async () => {
        const start = Date.now();
        let started = false;
        let turn: Awaited<ReturnType<typeof executeWithServedModel>> | undefined;
        try {
          turn = await executeWithServedModel(run, () => {
            started = true;
          });
          return turn;
        } finally {
          const hint = input.taskModelHint;
          if (telemetryScope && hint && (turn || started)) {
            const usage = normalizeDelegationUsage(turn?.usage);
            appendSupervisorEvent({
              decision: turn?.text.trim()
                ? 'task_model_routing_completed'
                : 'task_model_routing_failed',
              routing_attempt_id: randomUUID(),
              mission_id: missionId,
              task_id: taskId,
              team_role: input.teamRole,
              agent_id: delegationIdentity || `task-agent-${taskId}`,
              scope: telemetryScope,
              task_model_hint: { tier: hint.tier, effort: hint.effort, model_id: hint.model_id },
              model_identity_source: turn?.served_model ? 'provider_reported' : 'unreported',
              model_id: turn?.served_model,
              duration_ms: Date.now() - start,
              input_tokens: usage?.input_tokens,
              output_tokens: usage?.output_tokens,
              total_tokens: usage?.total_tokens,
            });
          }
        }
      };
      let turn = await runTurn();
      if (!turn.text.trim()) {
        input.notes.push('empty subagent response; retrying once');
        turn = await runTurn();
      }
      return {
        execution_kind: 'agent_delegation',
        task_id: getWorkItemTaskId(input.item) || input.item.item_id,
        agent_id: delegationIdentity || `task-agent-${input.item.item_id}`,
        provider,
        ...(turn.served_model ? { model_id: turn.served_model } : {}),
        ...(nativeAdopter?.getInfo?.()
          ? { native_subagent: nativeAdopter.getInfo() || undefined }
          : nativeSubagent
            ? { native_subagent: nativeSubagent }
            : {}),
        status: 'succeeded',
        started_at: startedAt,
        completed_at: nowIso(),
        output_ref: `${input.item.item_id}:result`,
        output: turn.text,
      };
    } catch (error) {
      if (isAgentRuntimeApprovalPendingError(error)) throw error;
      return {
        execution_kind: 'agent_delegation',
        task_id: getWorkItemTaskId(input.item) || input.item.item_id,
        agent_id: delegationIdentity || `task-agent-${input.item.item_id}`,
        provider,
        status: 'failed',
        started_at: startedAt,
        completed_at: nowIso(),
        error:
          selecting && error instanceof ReasoningSelectionError
            ? `[WORKITEM_MODEL_SELECTION_FAILED] ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error),
      };
    } finally {
      // The private chain belongs to this claimed task, so teardown must run
      // before the coordinated port leaves its trusted credential binding.
      try {
        await backend?.resetSession?.();
      } catch (error) {
        logger.warn(
          `task backend session cleanup failed — ${error instanceof Error ? error.message : String(error)} | next: inspect task provider session cleanup | evidence: work_item=${input.item.item_id}`
        );
      }
    }
  };

  const wantsFiles = workItemExpectsFiles(input.item);
  const previousTools = getRegisteredEnvText('KYBERION_CLAUDE_AGENT_TOOLS');
  if (input.purpose !== 'review' && wantsFiles && previousTools === undefined) {
    setRegisteredEnv('KYBERION_CLAUDE_AGENT_TOOLS', '1');
    input.notes.push('agentic tools auto-enabled (work item expects file output)');
  }
  try {
    const receipt: CoordinatedAgentExecutionReceipt = await delegateCoordinatedCliSubagentTask(
      {
        work_item_id: input.item.item_id,
        task_id: getWorkItemTaskId(input.item) || input.item.item_id,
        ...(missionId ? { mission_id: missionId } : {}),
        ...(delegationIdentity ? { agent_id: delegationIdentity } : {}),
        security_scope: input.securityScope,
        context_mode: input.contextMode,
        // Transport success still awaits task_result validation and final reflection.
        success_status: 'review',
        instruction: input.prompt,
        context_refs: [delegationContextRef, JSON.stringify(input.routingOptions)],
        idempotency_key: `${delegationContext}:${input.item.item_id}:${input.item.version}`,
      },
      executeText,
      delegationIdentity || `workitem:${input.item.item_id}`
    );
    if (receipt.status !== 'succeeded') {
      throw new Error(receipt.error || `work item delegation ${receipt.status}`);
    }
    return {
      responseText: receipt.output || '',
      attemptId: receipt.attempt_id,
      runtimeId: receipt.runtime_id,
      outputRef: receipt.output_ref,
      executorAgentId: receipt.agent_id,
      provider: receipt.provider,
      ...(receipt.model_id ? { modelId: receipt.model_id } : {}),
      ...(receipt.native_subagent ? { nativeSubagent: receipt.native_subagent } : {}),
    };
  } finally {
    if (wantsFiles && previousTools === undefined) {
      setRegisteredEnv('KYBERION_CLAUDE_AGENT_TOOLS', previousTools);
    }
  }
}
