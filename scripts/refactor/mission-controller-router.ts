import { formatMissionTeamPlanView } from '@agent/core/mission/mission-team-view';
/**
 * scripts/refactor/mission-controller-router.ts
 * Command routing for the Mission Controller CLI.
 */

import { logger } from '@agent/core/core';
import { hasCliFlag, hasHelpFlag } from '@agent/core/cli-guard';
import { parseTaskEvidenceBinding } from '@agent/core/mission/mission-task-evidence-binding';
import { auditChain } from '@agent/core/governance/audit-chain';
import { executionAgentId } from '@agent/core/governance/execution-agent-id';
import type { resolveIntentTrackGate } from '@agent/core/intent/intent-track-resolver';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import type { MissionRelationships } from '@agent/core/mission/mission-types';
import { parseCsvOption } from './mission-cli-args.js';
import {
  type Awaitable,
  type MissionControllerRoutingContext,
  type MissionStartCreateInput,
  type Print,
} from './mission-controller-routing-context.js';
export type { MissionControllerRoutingContext } from './mission-controller-routing-context.js';
import { parseMissionVisionRef } from '@agent/core/mission/mission-vision-ref';
import { resolveDecidedByFromArgv } from '../lib/decided-by-args.js';

const MISSION_TIERS = ['personal', 'confidential', 'public'] as const;
const MEMORY_QUEUE_STATUSES = ['queued', 'approved', 'rejected', 'promoted'] as const;
const MEMORY_EXECUTION_ROLES = ['mission_controller', 'chronos_gateway'] as const;
const MEMORY_APPROVAL_CHANNELS = ['steward', 'pr_review'] as const;
const ACTOR_TYPES = ['agent', 'human', 'service'] as const;
const REVIEWER_TEAM_ROLES = ['reviewer', 'qa'] as const;

function parseAllowedValue<T extends string>(
  value: string | undefined,
  flag: string,
  allowed: readonly T[]
): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${flag} must be one of: ${allowed.join(', ')}`);
}

function requireAllowedValue<T extends string>(
  value: string | undefined,
  flag: string,
  allowed: readonly T[]
): T {
  const parsed = parseAllowedValue(value, flag, allowed);
  if (parsed === undefined) throw new Error(`${flag} is required`);
  return parsed;
}

function parseIntegerArgument(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/u.test(raw)) throw new Error(`${flag} must be an integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${flag} must be a safe integer`);
  return parsed;
}

function parseJsonRecord(raw: string | undefined, flag: string): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') return {};
  try {
    const parsed = parseSafeJsonInput(raw, flag);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${flag} must contain a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.message.includes('dangerous JSON key')) throw error;
    if (error instanceof Error && error.message.endsWith('must contain a JSON object')) {
      throw error;
    }
    throw new Error(`${flag} must contain valid JSON`);
  }
}

function parseJsonArray(raw: string | undefined, flag: string): unknown[] {
  if (raw === undefined || raw.trim() === '') return [];
  try {
    const parsed = parseSafeJsonInput(raw, flag);
    if (!Array.isArray(parsed)) {
      throw new Error(`${flag} must contain a JSON array`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && error.message.includes('dangerous JSON key')) throw error;
    if (error instanceof Error && error.message.endsWith('must contain a JSON array')) {
      throw error;
    }
    throw new Error(`${flag} must contain valid JSON`);
  }
}

/**
 * SN-01 Phase 2: terminal is a first-class result surface. Mission workers
 * enqueue progress/result messages into the terminal outbox; these helpers
 * are the CLI's read side (durable until acknowledged with --ack).
 */
async function showTerminalOutbox(
  options: { ack: boolean; missionId?: string },
  print: Print
): Promise<void> {
  const { clearSurfaceOutboxMessage, listSurfaceOutboxMessages } =
    await import('@agent/core/surface/surface-coordination-store');
  const messages = listSurfaceOutboxMessages('terminal', { includeTenantNamespaces: true }).filter(
    (message) => !options.missionId || message.correlation_id === options.missionId.toUpperCase()
  );
  if (messages.length === 0) {
    logger.info(
      options.missionId
        ? `No terminal outbox messages for ${options.missionId}.`
        : 'The terminal outbox is empty.'
    );
    return;
  }
  for (const message of messages) {
    print([`── ${message.created_at}  ${message.correlation_id}`, message.text, ''].join('\n'));
  }
  if (options.ack) {
    for (const message of messages) {
      clearSurfaceOutboxMessage('terminal', message.message_id, message.scope);
    }
    logger.info(`Acknowledged ${messages.length} terminal outbox message(s).`);
  } else {
    logger.info(
      `${messages.length} message(s). Acknowledge with: mission_controller outbox${options.missionId ? ` ${options.missionId}` : ''} --ack`
    );
  }
}

async function showTerminalOutboxHint(): Promise<void> {
  try {
    const { listSurfaceOutboxMessages } =
      await import('@agent/core/surface/surface-coordination-store');
    const pending = listSurfaceOutboxMessages('terminal', { includeTenantNamespaces: true }).length;
    if (pending > 0) {
      logger.info(
        `📬 ${pending} unread mission result(s) in the terminal outbox — view with: mission_controller outbox`
      );
    }
  } catch {
    // The hint must never break status output.
  }
}

function parseRoutingDecision(raw?: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = parseSafeJsonInput(raw, 'routing decision');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return { raw };
  }
}

function buildVisionRefRoutingSummary(
  visionRef: string | undefined,
  tenantSlug: string | undefined
): Record<string, unknown> | null {
  const parsed = parseMissionVisionRef(visionRef, tenantSlug);
  if (!parsed) return null;
  return {
    raw: parsed.raw,
    kind: parsed.kind,
    tenant_slug: parsed.tenant_slug,
    path: parsed.path,
    query: parsed.query,
  };
}

function parseIntentConfidence(value?: string): number {
  if (!value) throw new Error('--intent-confidence is required when --intent-id is provided');
  const confidence = Number(value);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error(`--intent-confidence must be a number between 0 and 1: ${value}`);
  }
  return confidence;
}

export function assertMissionIdArgument(
  command: string | undefined,
  missionId: string | undefined
): void {
  const missionCommands = new Set([
    'create',
    'start',
    'kickoff',
    'status',
    'pause',
    'cancel',
    'finish',
    'resume',
    'verify',
    'distill',
    'dispatch-tickets',
    'dispatch-workitems',
    'reconcile-work',
    'reconcile-revert',
    'supersede-task',
    'review-reenter',
    'review-worker-output',
    'publish-artifact',
  ]);
  const requiredMissionIdCommands = new Set([
    'create',
    'start',
    'kickoff',
    'status',
    'pause',
    'cancel',
    'finish',
    'verify',
    'distill',
    'sync-project-ledger',
    'reassign-project',
    'publish-artifact',
    'team',
    'staff',
    'classify',
    'workflow-select',
    'plan-tasks',
    'dispatch-tickets',
    'dispatch-workitems',
    'reconcile-work',
    'reconcile-revert',
    'supersede-task',
    'review-reenter',
    'review-worker-output',
    'handoff',
  ]);
  if (command && requiredMissionIdCommands.has(command) && !missionId) {
    throw new Error(
      `${command} requires a mission ID: ${command} <MISSION_ID>. ` +
        `Convention: <PREFIX>-<TOPIC>-<YYYYMMDD> (e.g. MSN-LOG-OPT-20260930).`
    );
  }
  if (
    command &&
    missionCommands.has(command) &&
    missionId &&
    !/^[A-Za-z0-9][A-Za-z0-9._-]+$/u.test(missionId)
  ) {
    throw new Error(
      `Invalid mission ID '${missionId}'. Use an ID containing only letters, numbers, '.', '_' or '-'. ` +
        `Convention: <PREFIX>-<TOPIC>-<YYYYMMDD> (e.g. MSN-LOG-OPT-20260930).`
    );
  }
}

function summarizeIntentTrackGate(
  gate: Awaited<ReturnType<typeof resolveIntentTrackGate>> | null
): Record<string, unknown> | null {
  if (!gate) return null;
  if (gate.status === 'escalation_required') return gate;
  return {
    status: gate.status,
    confidence: gate.confidence,
    intent_id: gate.policy.intent_id,
    track_type: gate.policy.track_type,
    lifecycle_model: gate.policy.lifecycle_model,
    min_confidence_to_autostart: gate.policy.mapping.min_confidence_to_autostart,
    override_count: gate.policy.override_paths.length,
    relationship: gate.relationship,
    track_record: {
      track_id: gate.track_record.track_id,
      project_id: gate.track_record.project_id,
      name: gate.track_record.name,
      status: gate.track_record.status,
      track_type: gate.track_record.track_type,
      lifecycle_model: gate.track_record.lifecycle_model,
      tier: gate.track_record.tier,
      gate_profile_id: gate.track_record.gate_profile_id,
      active_missions: gate.track_record.active_missions,
    },
  };
}

async function applyIntentTrackGate(
  context: MissionControllerRoutingContext,
  input: MissionStartCreateInput,
  missionId: string | undefined
): Promise<{
  input: MissionStartCreateInput;
  intentTrackGate: Awaited<ReturnType<typeof resolveIntentTrackGate>> | null;
}> {
  const intentId = context.getOptionValue('--intent-id', context.argv);
  if (!intentId) return { input, intentTrackGate: null };

  const executionShape = context.getOptionValue('--execution-shape', context.argv);
  if (executionShape && !['mission', 'project_bootstrap'].includes(executionShape)) {
    return { input, intentTrackGate: null };
  }
  const project = input.relationships?.project;
  if (!project?.project_id || (!project.project_path && input.preflight?.ready !== false)) {
    throw new Error(
      '--intent-id requires --project-id and --project-path so the generated track remains linked to a governed project'
    );
  }

  if (input.preflight?.ready === false) return { input, intentTrackGate: null };
  const { resolveIntentTrackGate } = await import('@agent/core/intent/intent-track-resolver');
  const result = await resolveIntentTrackGate({
    intentId,
    confidence: parseIntentConfidence(context.getOptionValue('--intent-confidence', context.argv)),
    tenantId: input.tenantSlug || input.tenantId,
    targetTier: input.tier || 'confidential',
    projectId: input.relationships?.project?.project_id,
    missionId,
    confirmationReason: context.getOptionValue('--confirm-intent-track', context.argv),
    persist: false,
  });

  if (result.status === 'escalation_required') {
    const issue = `Intent-to-track gate requires confirmation: ${result.intent_id} confidence ${result.confidence} is below ${result.min_confidence_to_autostart}`;
    if (context.hasDryRun)
      return {
        input: { ...input, preflight: { ...input.preflight, ready: false, issues: [issue] } },
        intentTrackGate: result,
      };
    throw new Error(issue);
  }

  // Keep the project-validated selection after the intent confidence gate.
  if (input.relationships?.track?.track_id) return { input, intentTrackGate: null };
  const { loadProjectRecord } = await import('@agent/core/project/project-registry');
  const { loadProjectTrackRecord } = await import('@agent/core/project/project-track-registry');
  const { assertManagedProjectTrackScope } =
    await import('@agent/core/project/project-track-scope');
  const registeredProject = loadProjectRecord(project.project_id);
  if (!registeredProject) throw new Error('An intent-created track requires a registered project.');
  const existing = loadProjectTrackRecord(result.track_record.track_id);
  if (existing) {
    assertManagedProjectTrackScope(registeredProject, existing);
    if (existing.status !== 'active')
      throw new Error('Intent-created work requires an active track.');
  }
  const trackRecord = {
    ...(existing ?? result.track_record),
    tier: registeredProject.tier,
    ...(registeredProject.tenant_slug ? { tenant_slug: registeredProject.tenant_slug } : {}),
    active_missions: [
      ...new Set([
        ...(existing?.active_missions ?? []),
        ...(result.track_record.active_missions ?? []),
      ]),
    ],
  };
  const relationship = {
    track: {
      ...result.relationship.track,
      track_name: trackRecord.name,
      track_type: trackRecord.track_type,
      lifecycle_model: trackRecord.lifecycle_model,
    },
  };
  return {
    input: {
      ...input,
      relationships: {
        ...(input.relationships || {}),
        track: relationship.track,
      } as MissionRelationships,
    },
    intentTrackGate: { ...result, relationship, track_record: trackRecord },
  };
}

async function persistIntentTrackGate(
  intentTrackGate: Awaited<ReturnType<typeof resolveIntentTrackGate>> | null
): Promise<void> {
  if (intentTrackGate?.status !== 'ready_to_provision') return;
  const { loadProjectTrackRecord, saveProjectTrackRecord } =
    await import('@agent/core/project/project-track-registry');
  const { assertManagedProjectTrackScope } =
    await import('@agent/core/project/project-track-scope');
  const record = intentTrackGate.track_record;
  const existing = loadProjectTrackRecord(record.track_id);
  if (!existing) {
    saveProjectTrackRecord(record);
    return;
  }
  assertManagedProjectTrackScope(record, existing);
  if (existing.status !== 'active')
    throw new Error('Intent-created work requires an active track.');
  saveProjectTrackRecord({
    ...existing,
    active_missions: [
      ...new Set([...(existing.active_missions ?? []), ...(record.active_missions ?? [])]),
    ],
  });
}

/**
 * Manual CLI mission creation used to have no way to carry the user's goal
 * unless the caller prepared an intent-handoff JSON file first. That made a
 * bare `create` emit a company-vision origin snapshot and a subsequent
 * `start` emit a generated "Start mission ..." snapshot; the drift gate then
 * correctly classified two different machine placeholders as blocking user
 * intent drift. Keep the file-based contract, but make the common CLI path
 * create the governed handoff for the operator.
 */
async function resolveIntentGoalHandoffPath(
  context: MissionControllerRoutingContext,
  missionId: string | undefined
): Promise<string | undefined> {
  const explicit = context.getOptionValue('--intent-goal', context.argv);
  if (explicit) return explicit;
  const goal = context.getOptionValue('--goal', context.argv)?.trim();
  if (!goal || !missionId) return undefined;
  const { writeIntentGoalHandoff } = await import('@agent/core/intent/intent-handoff');
  return writeIntentGoalHandoff(missionId, {
    source_text: goal,
    correlation_id: context.getOptionValue('--correlation-id', context.argv),
    origin_intent_id: context.getOptionValue('--intent-id', context.argv),
    origin_utterance_ref: context.getOptionValue('--origin-utterance-ref', context.argv),
    goal: {
      summary: goal,
      success_condition: context.getOptionValue('--success-condition', context.argv),
    },
  });
}

function syncRoutingDecisionSummary(
  context: MissionControllerRoutingContext,
  missionId: string,
  routingDecision: Record<string, unknown> | null,
  event: 'CREATE' | 'START'
): Awaitable<void> {
  return context.recordRoutingDecisionInMissionState(missionId, routingDecision, event);
}

export async function runMissionControllerAction(
  context: MissionControllerRoutingContext
): Promise<void> {
  const { action, arg1, arg2, arg3, arg4, hasDryRun, getOptionValue: getValue } = context;

  if (hasHelpFlag(context.argv)) {
    context.showHelp();
    return;
  }

  assertMissionIdArgument(action, arg1);
  const json = hasCliFlag(context.argv, '--json');

  // FD-10 wave 1b: resolved once for the whole action dispatch and only
  // consumed by the human decision verbs below (start/kickoff/pause/cancel/
  // memory-approve/memory-reject) — every other command ignores it.
  const decidedBy = resolveDecidedByFromArgv(context.argv);
  // The approval-mediated verbs (scope-approve, triage, reconcile-work,
  // supersede-task, …) file a human approval request instead of applying.
  const requestApproval = hasCliFlag(context.argv, '--request-approval');

  {
    // Action dispatch: governed handler map — one entry per verb; shared
    // bodies hoist to named functions. New verbs register here instead of
    // extending a switch. See canonical-registry-consolidation.md.
    const handle_start = async (): Promise<void> => {
      let input = context.validateMissionStartCreateInput(
        action as 'start' | 'kickoff',
        arg1,
        context.argv
      );
      const intentTrack = await applyIntentTrackGate(context, input, arg1);
      input = intentTrack.input;
      const visionRefSummary = buildVisionRefRoutingSummary(
        input?.visionRef,
        input?.tenantSlug || input?.tenantId
      );
      const routingDecision = {
        ...(parseRoutingDecision(input?.routingDecision) || {}),
        ...(visionRefSummary ? { vision_ref_summary: visionRefSummary } : {}),
      };
      if (hasDryRun) {
        context.print?.(
          JSON.stringify(
            {
              action,
              mission_id: arg1,
              input,
              routingDecision,
              intentTrackGate: summarizeIntentTrackGate(intentTrack.intentTrackGate),
            },
            null,
            2
          )
        );
        return;
      }
      const started = await context.startMission(
        arg1!,
        (input?.tier || 'confidential') as 'personal' | 'confidential' | 'public',
        input?.persona,
        input?.tenantId,
        input?.missionType,
        input?.visionRef,
        input?.relationships,
        input?.tenantSlug,
        input?.organizationId,
        {
          ephemeral: hasCliFlag(context.argv, '--ephemeral'),
          intentGoal: await resolveIntentGoalHandoffPath(context, arg1),
          force: hasCliFlag(context.argv, '--force'),
          decidedBy,
          ...(getValue('--admission-work-item', context.argv)
            ? { admissionWorkItem: getValue('--admission-work-item', context.argv) }
            : {}),
        }
      );
      await persistIntentTrackGate(intentTrack.intentTrackGate);
      await syncRoutingDecisionSummary(context, arg1!, routingDecision, 'START');
      if (Object.keys(routingDecision).length > 0) {
        auditChain.record({
          agentId: executionAgentId('mission_controller'),
          action: 'mission.routing_decision_recorded',
          operation: `${action}:${arg1}`,
          result: 'completed',
          metadata: {
            mission_id: arg1?.toUpperCase(),
            routing_decision: routingDecision,
          },
        });
      }
      if (json) {
        context.print?.({
          ok: true,
          action,
          mission_id: arg1?.toUpperCase(),
          knowledge: started ? started.knowledgeLines : [],
        });
      }
      return;
    };
    const handle__h = async (): Promise<void> => {
      context.showHelp();
    };
    const ACTION_HANDLERS: Record<string, () => Promise<void>> = {
      create: async () => {
        {
          const positionalTier = parseAllowedValue(context.arg2, 'mission tier', MISSION_TIERS);
          let createInput = context.validateMissionStartCreateInput('create', arg1, context.argv);
          const intentTrack = await applyIntentTrackGate(context, createInput, arg1);
          createInput = intentTrack.input;
          const visionRefSummary = buildVisionRefRoutingSummary(
            createInput?.visionRef,
            createInput?.tenantSlug || createInput?.tenantId
          );
          const routingDecision = {
            ...(parseRoutingDecision(createInput?.routingDecision) || {}),
            ...(visionRefSummary ? { vision_ref_summary: visionRefSummary } : {}),
          };
          if (hasDryRun) {
            context.print?.(
              JSON.stringify(
                {
                  action: 'create',
                  mission_id: arg1,
                  input: createInput,
                  routingDecision,
                  intentTrackGate: summarizeIntentTrackGate(intentTrack.intentTrackGate),
                },
                null,
                2
              )
            );
            return;
          }
          await context.createMission(
            arg1!,
            (createInput?.tier || positionalTier || 'confidential') as
              'personal' | 'confidential' | 'public',
            createInput?.tenantId,
            createInput?.missionType,
            createInput?.visionRef,
            createInput?.persona,
            createInput?.relationships,
            createInput?.tenantSlug,
            createInput?.organizationId,
            {
              ephemeral: hasCliFlag(context.argv, '--ephemeral'),
              ...(createInput?.requiresFactoryProjectDelivery ? { requiresFactoryProjectDelivery: true } : {}),
              intentGoal: await resolveIntentGoalHandoffPath(context, arg1),
            }
          );
          await persistIntentTrackGate(intentTrack.intentTrackGate);
          await syncRoutingDecisionSummary(context, arg1!, routingDecision, 'CREATE');
          if (Object.keys(routingDecision).length > 0) {
            auditChain.record({
              agentId: executionAgentId('mission_controller'),
              action: 'mission.routing_decision_recorded',
              operation: `create:${arg1}`,
              result: 'completed',
              metadata: {
                mission_id: arg1?.toUpperCase(),
                routing_decision: routingDecision,
              },
            });
          }
          if (json) {
            context.print?.({ ok: true, action, mission_id: arg1?.toUpperCase() });
          }
          return;
        }
        // 'kickoff' deliberately shares the start path: startMission already
        // creates the mission when no state exists, so the verb is a one-step
        // create+start alias that keeps --goal/--success-condition semantics.
      },
      kickoff: handle_start,
      start: handle_start,
      grant: async () => {
        await context.grantMissionAccess(arg1!, arg2!, arg3 ? parseInt(arg3) : undefined);
      },
      sudo: async () => {
        await context.grantMissionSudo(arg1!, arg2 !== 'OFF', arg3 ? parseInt(arg3) : undefined);
      },
      checkpoint: async () => {
        if (getValue('--mission-id', context.argv) || getValue('--mission', context.argv)) {
          await context.createCheckpoint(
            arg1 || 'manual',
            arg2 || 'progress update',
            getValue('--mission-id', context.argv) || getValue('--mission', context.argv)
          );
        } else if (arg3) {
          await context.createCheckpoint(arg2 || 'manual', arg3 || 'progress update', arg1);
        } else {
          await context.createCheckpoint(arg1 || 'manual', arg2 || 'progress update');
        }
      },
      'scope-approve': async () => {
        if (requestApproval) {
          // Positional order matches the apply half below (arg2=reason,
          // arg3=goal, arg4=success-condition) so both sides bind identically.
          await context.requestMissionScopeApproval(arg1!, {
            reason: getValue('--reason', context.argv) || arg2 || 'Approved scope adjustment.',
            goalSummary: getValue('--goal', context.argv) || arg3 || '',
            successCondition: getValue('--success-condition', context.argv) || arg4,
            requestedBy: getValue('--requested-by', context.argv),
          });
          return;
        }
        await context.approveScopeChange(arg1!, {
          approvedBy: getValue('--approved-by', context.argv) || getValue('--by', context.argv),
          reason: getValue('--reason', context.argv) || arg2 || 'Approved scope adjustment.',
          goalSummary: getValue('--goal', context.argv) || arg3 || '',
          successCondition: getValue('--success-condition', context.argv) || arg4,
          approvalRequestId: getValue('--approval-request-id', context.argv),
        });
      },
      triage: async () => {
        await context.triageMission(arg1!, {
          json,
          requestApproval,
          goal: getValue('--goal', context.argv),
          reason: getValue('--reason', context.argv),
          successCondition: getValue('--success-condition', context.argv),
          requestedBy: getValue('--requested-by', context.argv),
        });
      },
      'publish-artifact': async () => {
        await context.publishMissionArtifact(arg1!, {
          path: getValue('--path', context.argv),
          artifactClass: getValue('--class', context.argv),
          name: getValue('--name', context.argv),
          kind: getValue('--kind', context.argv),
          json,
        });
      },
      delegate: async () => {
        await context.delegateMission(arg1!, arg2!, arg3!);
      },
      import: async () => {
        await context.importMission(arg1!, arg2!);
      },
      verify: async () => {
        const allowOpenTasks = getValue('--allow-open-tasks', context.argv);
        if (allowOpenTasks) {
          await context.verifyMission(
            arg1!,
            (arg2 as 'verified' | 'rejected') || 'verified',
            arg3 || '',
            allowOpenTasks
          );
        } else {
          await context.verifyMission(
            arg1!,
            (arg2 as 'verified' | 'rejected') || 'verified',
            arg3 || ''
          );
        }
      },
      distill: async () => {
        await context.distillMission(arg1!);
      },
      'dispatch-tickets': async () => {
        await context.dispatchMissionTickets(arg1!);
      },
      'dispatch-workitems': async () => {
        await context.dispatchMissionWorkItems(arg1!);
      },
      suggestions: async () => {
        const { collectMissionReviewSuggestions } =
          await import('@agent/core/mission/mission-review-suggestions');
        const suggestions = collectMissionReviewSuggestions({
          includeBlocking: hasCliFlag(context.argv, '--include-blocking'),
        });
        if (json) {
          context.print?.(JSON.stringify(suggestions, null, 2));
          return;
        }
        if (suggestions.length === 0) {
          context.print?.('No non-blocking review findings recorded across missions.');
          return;
        }
        let currentMission = '';
        for (const finding of suggestions) {
          if (finding.mission_id !== currentMission) {
            currentMission = finding.mission_id;
            context.print?.(`${finding.mission_id}${finding.archived ? ' (archived)' : ''}`);
          }
          context.print?.(
            `  [${finding.severity}] ${finding.review_task_id}: ${finding.description}${finding.location ? ` (${finding.location})` : ''}`
          );
        }
        return;
      },
      hygiene: async () => {
        const staleDaysRaw = getValue('--stale-days', context.argv);
        const abandonedDaysRaw = getValue('--abandoned-days', context.argv);
        const { collectMissionHygieneReport, formatMissionHygieneLine, notifyMissionHygiene } =
          await import('@agent/core/mission/mission-hygiene');
        const report = collectMissionHygieneReport({
          ...(staleDaysRaw ? { staleDays: Number(staleDaysRaw) } : {}),
          ...(abandonedDaysRaw ? { abandonedDays: Number(abandonedDaysRaw) } : {}),
        });
        context.print?.(formatMissionHygieneLine(report));
        for (const finding of [
          ...report.abandoned,
          ...report.stale,
          ...(report.active_stale || []),
          ...(report.distilling_stale || []),
        ]) {
          context.print?.(
            `  [${finding.age_days ?? '?'}d] ${finding.mission_id} (${finding.reason}, tasks=${finding.task_count})`
          );
          context.print?.(
            `      → ${finding.recommendation.replaceAll('<ID>', finding.mission_id)}`
          );
        }
        if (hasCliFlag(context.argv, '--notify')) {
          const sent = await notifyMissionHygiene(report);
          // i18n-exempt: JA operator output
          context.print?.(sent ? '通知を送信しました。' : '要対応のミッションはありません。');
        }
        return;
      },
      improvements: async () => {
        const approveId = getValue('--approve', context.argv);
        const rejectId = getValue('--reject', context.argv);
        const applyId = getValue('--apply', context.argv);
        const {
          applyProcessImprovementProposal,
          decideProcessImprovementProposal,
          listProcessImprovementProposals,
          migrateLegacyProcessImprovementProposals,
        } = await import('@agent/core/mission/mission-retrospective');
        if (hasCliFlag(context.argv, '--migrate')) {
          // D8 one-release migration of the legacy shared proposal queue.
          context.print?.(
            JSON.stringify(
              migrateLegacyProcessImprovementProposals({
                apply: hasCliFlag(context.argv, '--write'),
              }),
              null,
              2
            )
          );
        } else if (approveId) {
          context.print?.(
            JSON.stringify(decideProcessImprovementProposal(approveId, 'approved'), null, 2)
          );
        } else if (rejectId) {
          context.print?.(
            JSON.stringify(decideProcessImprovementProposal(rejectId, 'rejected'), null, 2)
          );
        } else if (applyId) {
          context.print?.(JSON.stringify(applyProcessImprovementProposal(applyId), null, 2));
        } else {
          const proposals = listProcessImprovementProposals();
          if (proposals.length === 0) {
            // i18n-exempt: JA operator output
            context.print?.('プロセス改善提案はありません。');
          }
          for (const proposal of proposals) {
            context.print?.(
              `[${proposal.status}] ${proposal.proposal_id} (${proposal.kind}) ${proposal.target} — ${proposal.proposal.slice(0, 100)}`
            );
          }
        }
        return;
      },
      retrospective: async () => {
        const { runMissionRetrospective } =
          await import('@agent/core/mission/mission-retrospective');
        const result = await runMissionRetrospective(arg1!);
        context.print?.(
          JSON.stringify(
            {
              report_path: result.report_path,
              proposals: result.proposals.length,
              stats: result.stats,
            },
            null,
            2
          )
        );
        return;
      },
      seal: async () => {
        await context.sealMission(arg1!);
      },
      enqueue: async () => {
        await context.enqueueMission(
          arg1!,
          requireAllowedValue(arg2, 'mission tier', MISSION_TIERS),
          parseIntegerArgument(arg3, 5, 'enqueue priority'),
          arg4 ? arg4.split(',') : []
        );
      },
      dispatch: async () => {
        await context.dispatchNextMission();
      },
      'accept-with-override': async () => {
        await context.acceptRubricOverride(
          arg1!,
          getValue('--reason', context.argv),
          getValue('--severity', context.argv),
          context.print
        );
      },
      'memory-queue': async () => {
        await context.listMemoryQueue(
          parseAllowedValue(arg1, 'memory-queue status', MEMORY_QUEUE_STATUSES),
          context.print
        );
      },
      'memory-review': async () => {
        await context.showMemoryReview(
          arg1!,
          getValue('--tenant-slug', context.argv),
          json,
          context.print
        );
      },
      'memory-approve': async () => {
        await context.approveMemoryCandidate(
          arg1!,
          getValue('--note', context.argv),
          getValue('--tenant-slug', context.argv),
          getValue('--knowledge-domain', context.argv) as
            | import('@agent/core/knowledge/memory-promotion-queue').MemoryKnowledgeDomain
            | undefined,
          getValue('--owner-nhi', context.argv),
          getValue('--curation-json', context.argv),
          decidedBy,
          parseAllowedValue(
            getValue('--approval-channel', context.argv),
            '--approval-channel',
            MEMORY_APPROVAL_CHANNELS
          ),
          context.print,
          {
            requestApproval,
            approvalRef: getValue('--approval-ref', context.argv),
          }
        );
      },
      'memory-reject': async () => {
        await context.rejectMemoryCandidate(
          arg1!,
          getValue('--note', context.argv),
          getValue('--tenant-slug', context.argv),
          hasCliFlag(context.argv, '--all-duplicates'),
          decidedBy,
          context.print
        );
      },
      'memory-promote': async () => {
        await context.promoteMemoryCandidate(
          arg1!,
          parseAllowedValue(
            getValue('--execution-role', context.argv),
            '--execution-role',
            MEMORY_EXECUTION_ROLES
          ) || 'mission_controller',
          getValue('--note', context.argv),
          getValue('--supersedes', context.argv),
          getValue('--tenant-slug', context.argv),
          getValue('--target-root', context.argv),
          context.print
        );
      },
      'memory-promote-pending': async () => {
        await context.promotePendingMemoryCandidates(
          {
            executionRole:
              parseAllowedValue(
                getValue('--execution-role', context.argv),
                '--execution-role',
                MEMORY_EXECUTION_ROLES
              ) || 'mission_controller',
            note: getValue('--note', context.argv),
            supersedes: getValue('--supersedes', context.argv),
            targetRoot: getValue('--target-root', context.argv),
            missionId: getValue('--mission', context.argv),
            dryRun: hasDryRun,
          },
          context.print
        );
      },
      finish: async () => {
        await context.finishMission(arg1!, hasCliFlag(context.argv, '--seal'));
      },
      resume: async () => {
        await context.resumeMission(arg1, getValue('--guidance-id', context.argv), json);
      },
      pause: async () => {
        await context.pauseMission(arg1!, getValue('--note', context.argv), decidedBy);
      },
      cancel: async () => {
        await context.cancelMission(arg1!, getValue('--note', context.argv), decidedBy);
      },
      repair: async () => {
        await context.repairLegacyMissionState(arg1!, getValue('--note', context.argv));
      },
      'record-task': async () => {
        await context.recordTask(
          arg1!,
          arg2!,
          parseJsonRecord(context.arg3, 'record-task details')
        );
      },
      'prepare-source-workspace': async () => {
        const baseline = getValue('--baseline-commit', context.argv);
        if (!arg1 || !arg2 || !baseline)
          throw new Error(
            'prepare-source-workspace requires <mission> <task> --baseline-commit <full SHA>'
          );
        // The canonical CLI role is inferred from its entrypoint, not assumed here.
        const prepare =
          context.prepareSourceWorkspace ??
          (await import('@agent/core/mission/mission-task-source-workspace'))
            .prepareMissionTaskSourceWorkspace;
        const result = await prepare(arg1, arg2, baseline);
        context.print?.(result);
        return;
      },
      'record-evidence': async () => {
        const knowledgeUsed = parseCsvOption('--knowledge-used', context.argv);
        if (hasCliFlag(context.argv, '--knowledge-used') && !knowledgeUsed?.length) {
          throw new Error(
            '--knowledge-used requires a comma-separated list of delivered references.'
          );
        }
        const knowledge = knowledgeUsed?.length
          ? await import('@agent/core/mission/mission-operator-knowledge-surface')
          : undefined;
        const requirement = knowledge?.inspectOperatorKnowledgeUse(arg1!, arg2 || 'manual');
        if (requirement && knowledgeUsed) {
          context.print?.({
            task_id: arg2 || 'manual',
            evidence_recorded: false,
            next_action: requirement.nextAction,
            knowledge_usage: knowledgeUsed.map((reference) => ({
              reference,
              status: requirement.status,
            })),
          });
          return;
        }
        const recorded = await context.recordEvidence(
          arg1!,
          arg2 || 'manual',
          arg3 || 'evidence recorded',
          parseCsvOption('--evidence', context.argv),
          getValue('--team-role', context.argv),
          getValue('--actor-id', context.argv),
          parseAllowedValue(getValue('--actor-type', context.argv), '--actor-type', ACTOR_TYPES),
          getValue('--provider', context.argv),
          getValue('--task-binding', context.argv)
            ? parseTaskEvidenceBinding(
                parseSafeJsonInput(getValue('--task-binding', context.argv)!, '--task-binding')
              )
            : undefined
        );
        // A task that stayed open says why (missing deliverable / pending dependencies).
        const evidence = recorded as
          { task_completion?: { completed?: boolean }; evidence_task_id?: string } | undefined;
        // Mid-mission knowledge touch (MEMORY_LOOP_CLOSURE): kickoff surfaces
        // promoted records for the goal topic once; when a task completes we
        // re-query on the task's own vocabulary. Fail-open, bounded to
        // completion events only.
        if (evidence?.task_completion?.completed) {
          try {
            const { printPromotedKnowledgeForTask } =
              await import('@agent/core/mission/mission-operator-knowledge-surface');
            await printPromotedKnowledgeForTask(arg1!, arg2 || 'manual');
          } catch {
            // Never block evidence recording on hint retrieval.
          }
        }
        if (recorded && knowledge && knowledgeUsed) {
          const usage = evidence?.evidence_task_id
            ? knowledge.recordOperatorKnowledgeUsage(
                arg1!,
                evidence.evidence_task_id,
                knowledgeUsed
              )
            : knowledgeUsed.map((reference) => ({ reference, status: 'task_not_recorded' }));
          context.print?.({ ...evidence, knowledge_usage: usage });
        } else if (
          recorded &&
          (json || (evidence?.task_completion && !evidence.task_completion.completed))
        ) {
          context.print?.(recorded);
        }
      },
      'review-task': async () => {
        const findingsRaw = getValue('--findings', context.argv);
        const findings = parseJsonArray(findingsRaw, '--findings');
        const reviewerTeamRole = parseAllowedValue(
          getValue('--reviewer-team-role', context.argv),
          '--reviewer-team-role',
          REVIEWER_TEAM_ROLES
        );
        const specialistRoles = parseCsvOption('--specialist-roles', context.argv);
        const result = await context.recordArtifactReview(
          arg1!,
          arg2!,
          arg3!,
          findings,
          reviewerTeamRole,
          specialistRoles,
          getValue('--provider', context.argv)
        );
        if (json) context.print?.(result);
        return;
      },
      'reconcile-revert': async () => {
        const itemId = getValue('--work-item-id', context.argv);
        const revertCommit = getValue('--revert-commit', context.argv);
        const discover = hasCliFlag(context.argv, '--discover');
        if (!itemId || discover === Boolean(revertCommit) || !hasCliFlag(context.argv, '--apply') || hasDryRun)
          throw new Error('reconcile-revert requires --work-item-id, --apply and one of --revert-commit or --discover.');
        const { loadMissionStateIncludingArchive } = await import('@agent/core/mission/mission-state');
        const { getWorkItem } = await import('@agent/core/workforce/work-coordination');
        const { pathResolver } = await import('@agent/core/path-resolver');
        const tenantSlug = getValue('--tenant-slug', context.argv);
        const mission = loadMissionStateIncludingArchive(arg1!, { tenantSlug });
        const item = getWorkItem(itemId);
        if (!mission || !item || (tenantSlug && mission.tenant_slug !== tenantSlug))
          throw new Error('Published revert requires a visible Mission and implementation WorkItem.');
        const { discoverPublishedDevelopmentRevert, reconcilePublishedDevelopmentRevert } =
          await import('@agent/core/mission/mission-development-revert');
        const publication = { mission, item, cwd: pathResolver.rootDir() };
        const proof = revertCommit
          ? await reconcilePublishedDevelopmentRevert({ ...publication, revertCommit })
          : await discoverPublishedDevelopmentRevert(publication);
        if (!proof) {
          context.print?.(JSON.stringify({ reconciled: false }, null, 2));
          return;
        }
        auditChain.recordDurable({
          agentId: executionAgentId('mission_controller'),
          action: 'mission.convergence_revert_reconciled',
          operation: `reconcile-revert:${mission.mission_id}`,
          result: 'completed',
          scope: {
            scope_kind: 'mission',
            tier: mission.tier,
            tenant_slug: mission.tenant_slug,
            organization_id: mission.organization_id,
            project_id: mission.relationships?.project?.project_id,
            mission_id: mission.mission_id,
          },
          metadata: { work_item_id: item.item_id, ...proof },
        });
        context.print?.(JSON.stringify(proof, null, 2));
      },
      'reconcile-work': async () => {
        if (hasCliFlag(context.argv, '--generate')) {
          const { generateMissionWorkReconciliationScaffold } =
            await import('@agent/core/mission/mission-work-reconciliation');
          const scaffold = generateMissionWorkReconciliationScaffold({
            missionId: arg1!,
            outputPath: getValue('--output', context.argv),
            reason: getValue('--reason', context.argv),
          });
          context.print?.(JSON.stringify(scaffold, null, 2));
          return;
        }
        const manifestPath = getValue('--manifest', context.argv);
        if (!manifestPath) throw new Error('reconcile-work requires --manifest <PATH>');
        if (requestApproval) {
          await context.requestMissionWorkReconciliationApproval(
            arg1!,
            manifestPath,
            getValue('--requested-by', context.argv)
          );
          return;
        }
        await context.reconcileExistingWork(
          arg1!,
          manifestPath,
          hasDryRun,
          getValue('--approval-request-id', context.argv)
        );
        return;
      },
      'supersede-task': async () => {
        // Always human-approved (PI-05): --request-approval opens the hash-bound
        // request; the apply run needs --approval-request-id; --dry-run checks.
        const taskId = arg2;
        const byTaskId = getValue('--by', context.argv);
        const reason = getValue('--reason', context.argv);
        if (!taskId || !byTaskId || !reason) {
          throw new Error(
            'supersede-task requires: supersede-task <MISSION_ID> <task_id> --by <new_task_id> --reason <text> (--request-approval | --approval-request-id <id> | --dry-run)'
          );
        }
        if (requestApproval) {
          await context.requestMissionTaskSupersedeApproval({
            missionId: arg1!,
            taskId,
            byTaskId,
            reason,
            requestedBy: getValue('--requested-by', context.argv),
          });
          return;
        }
        await context.supersedeMissionTask({
          missionId: arg1!,
          taskId,
          byTaskId,
          reason,
          dryRun: hasDryRun,
          approvalRequestId: getValue('--approval-request-id', context.argv),
        });
        return;
      },
      'review-reenter': async () => {
        await context.reenterMissionFromReview(arg1!);
      },
      'sweep-empty-dirs': async () => {
        // Ledger-free directory debris under active/missions/: removes only
        // dirs whose whole subtree holds no real file (dry-run by default).
        const { sweepEmptyMissionDirs } = await import('@agent/core/storage-janitor');
        const execute = hasCliFlag(context.argv, '--execute');
        const result = sweepEmptyMissionDirs({ dryRun: !execute });
        context.print?.(
          execute
            ? `sweep-empty-dirs: removed ${result.removed.length} dirs (${result.candidates.length} candidates, ${result.errors.length} errors)`
            : `sweep-empty-dirs (dry-run): ${result.candidates.length} candidates — rerun with --execute to remove`
        );
        const shown = (execute ? result.removed : result.candidates).slice(0, 50);
        for (const dir of shown) context.print?.(`  ${dir}`);
        if ((execute ? result.removed : result.candidates).length > shown.length) {
          context.print?.('  … (truncated; re-run for full list)');
        }
        for (const error of result.errors.slice(0, 20)) context.print?.(`  ERROR: ${error}`);
        return;
      },
      purge: async () => {
        await context.purgeMissions(!hasCliFlag(context.argv, '--execute'));
      },
      archive: async () => {
        // AL-03: governed archive verb. `purge` above keeps its exact argv
        // contract; `archive` routes through the mission-lifecycle-service
        // facade, optionally targeting one mission via --mission <ID>.
        await context.archiveMissions({
          missionId: getValue('--mission', context.argv),
          execute: hasCliFlag(context.argv, '--execute'),
        });
      },
      list: async () => {
        await context.listMissions(arg1, json);
      },
      'organization-catalogs': async () => {
        await context.listOrganizationCatalogs(
          getValue('--organization-id', context.argv) || getValue('--org', context.argv),
          json,
          context.print
        );
      },
      'organization-profiles': async () => {
        await context.listOrganizationProfiles(
          getValue('--organization-id', context.argv) || getValue('--org', context.argv),
          context.print
        );
      },
      'organization-profile': async () => {
        await context.showOrganizationProfile(
          getValue('--organization-id', context.argv) || getValue('--org', context.argv),
          hasCliFlag(context.argv, '--summary') || hasCliFlag(context.argv, '--compact'),
          json,
          context.print
        );
      },
      'organization-discovery': async () => {
        await context.showOrganizationDiscovery(
          json,
          hasCliFlag(context.argv, '--summary') || hasCliFlag(context.argv, '--compact'),
          context.print
        );
      },
      status: async () => {
        const follow = hasCliFlag(context.argv, '--follow');
        if (json && follow) throw new Error('--follow is not available with --json.');
        const tenantSlug = getValue('--tenant-slug', context.argv);
        if (hasCliFlag(context.argv, '--tenant-slug') && !tenantSlug)
          throw new Error('--tenant-slug requires a tenant.');
        const outcome = getValue('--outcome', context.argv);
        if (hasCliFlag(context.argv, '--outcome') && !outcome)
          throw new Error('--outcome requires helpful or missed.');
        if (outcome && (follow || tenantSlug))
          throw new Error(
            '--outcome uses the selected scope and cannot be combined with --follow or --tenant-slug.'
          );
        await context.showMissionStatus(arg1!, { follow, json, tenantSlug, outcome });
        if (json || outcome) return;
        await context.showReasoningBackendStatus();
        await showTerminalOutboxHint();
      },
      outbox: async () => {
        await showTerminalOutbox(
          {
            ack: hasCliFlag(context.argv, '--ack'),
            missionId: arg1 && !arg1.startsWith('--') ? arg1 : undefined,
          },
          context.print ?? (() => undefined)
        );
      },
      'sync-project-ledger': async () => {
        await context.syncProjectLedger(arg1!);
      },
      'reassign-project': async () => {
        await context.reassignMissionProject(arg1!, {
          projectId: getValue('--project-id', context.argv),
          projectPath: getValue('--project-path', context.argv),
          tier: getValue('--tier', context.argv) as
            'personal' | 'confidential' | 'public' | undefined,
          trackId: getValue('--track-id', context.argv),
          trackName: getValue('--track-name', context.argv),
          relationshipType: getValue('--project-relationship', context.argv) as
            'belongs_to' | 'supports' | 'governs' | 'independent' | undefined,
          note: getValue('--project-note', context.argv) || getValue('--note', context.argv),
          force: hasCliFlag(context.argv, '--force'),
          dryRun: hasDryRun,
        });
      },
      team: async () => {
        if (getValue('--model', context.argv) && !getValue('--provider', context.argv)) {
          throw new Error('[TEAM_PROVIDER_REQUIRED] --model requires --provider.');
        }
        const teamPlan = await context.showMissionTeam(
          arg1!,
          context.hasRefresh,
          getValue('--organization-id', context.argv) || getValue('--org', context.argv),
          getValue('--provider', context.argv)
            ? {
                provider: getValue('--provider', context.argv)!,
                ...(getValue('--model', context.argv)
                  ? { modelId: getValue('--model', context.argv)! }
                  : {}),
              }
            : undefined
        );
        if (teamPlan !== undefined) {
          // TC-05: the roster / staffed / standby / unfilled distinction is the
          // thing an operator is asking about, and it disappears into the raw
          // plan JSON. `--summary` reads it out; JSON stays the default so
          // existing consumers are untouched.
          context.print?.(
            hasCliFlag(context.argv, '--summary')
              ? formatMissionTeamPlanView(
                  teamPlan as Parameters<typeof formatMissionTeamPlanView>[0]
                )
              : JSON.stringify(teamPlan, null, 2)
          );
        }
        return;
      },
      staff: async () => {
        if (getValue('--model', context.argv) && !getValue('--provider', context.argv)) {
          throw new Error('[TEAM_PROVIDER_REQUIRED] --model requires --provider.');
        }
        const runtimePlan = await context.staffMissionTeam(
          arg1!,
          getValue('--organization-id', context.argv) || getValue('--org', context.argv),
          getValue('--provider', context.argv)
            ? {
                provider: getValue('--provider', context.argv)!,
                ...(getValue('--model', context.argv)
                  ? { modelId: getValue('--model', context.argv)! }
                  : {}),
              }
            : undefined
        );
        if (runtimePlan !== undefined) {
          context.print?.(JSON.stringify(runtimePlan, null, 2));
        }
        return;
      },
      prewarm: async () => {
        const prewarmSummary = await context.prewarmMissionTeam(
          arg1!,
          arg2,
          getValue('--organization-id', context.argv) || getValue('--org', context.argv)
        );
        if (prewarmSummary !== undefined) {
          context.print?.(JSON.stringify(prewarmSummary, null, 2));
        }
        return;
      },
      advise: async () => {
        const question = getValue('--question', context.argv);
        if (!question) {
          throw new Error(
            '[ADVISE_QUESTION_REQUIRED] Usage: advise <MISSION_ID> --question <TEXT>'
          );
        }
        const rolesValue = getValue('--roles', context.argv);
        const consultation = await context.adviseMission(
          arg1!,
          {
            question,
            topic: getValue('--topic', context.argv) || question.slice(0, 80),
            ...(getValue('--context', context.argv)
              ? { context: getValue('--context', context.argv)! }
              : {}),
            ...(rolesValue
              ? {
                  roles: rolesValue
                    .split(',')
                    .map((entry) => entry.trim())
                    .filter(Boolean),
                }
              : {}),
          },
          getValue('--organization-id', context.argv) || getValue('--org', context.argv)
        );
        if (consultation !== undefined) {
          context.print?.(JSON.stringify(consultation, null, 2));
        }
        return;
      },
      'propose-roster': async () => {
        const proposalView = await context.proposeMissionRoster(
          arg1!,
          {
            ...(getValue('--context', context.argv)
              ? { missionContext: getValue('--context', context.argv)! }
              : {}),
            ...(hasCliFlag(context.argv, '--force') ? { force: true } : {}),
          },
          getValue('--organization-id', context.argv) || getValue('--org', context.argv)
        );
        if (proposalView !== undefined) {
          context.print?.(JSON.stringify(proposalView, null, 2));
        }
        return;
      },
      restaff: async () => {
        if (!arg2) {
          throw new Error('[RESTAFF_ROLE_REQUIRED] Usage: restaff <MISSION_ID> <TEAM_ROLE>');
        }
        const csv = (value?: string) =>
          value
            ? value
                .split(',')
                .map((entry) => entry.trim())
                .filter(Boolean)
            : undefined;
        const restaffSummary = await context.restaffMissionTeam(
          arg1!,
          arg2,
          {
            ...(csv(getValue('--capabilities', context.argv))
              ? { requiredCapabilities: csv(getValue('--capabilities', context.argv))! }
              : {}),
            ...(csv(getValue('--exclude', context.argv))
              ? { excludeAgentIds: csv(getValue('--exclude', context.argv))! }
              : {}),
            ...(getValue('--reason', context.argv)
              ? { reason: getValue('--reason', context.argv)! }
              : {}),
          },
          getValue('--organization-id', context.argv) || getValue('--org', context.argv)
        );
        if (restaffSummary !== undefined) {
          context.print?.(JSON.stringify(restaffSummary, null, 2));
        }
        return;
      },
      classify: async () => {
        await context.classifyMission(arg1!, arg2, arg3);
      },
      'workflow-select': async () => {
        await context.selectMissionWorkflow(arg1!, arg2, arg3);
      },
      'plan-tasks': async () => {
        await context.planProcessTemplateTasks({
          id: arg1!,
          force: hasCliFlag(context.argv, '--force'),
          refreshCatalog: hasCliFlag(context.argv, '--refresh-catalog'),
        });
      },
      'review-worker-output': async () => {
        await context.reviewWorkerOutput(
          arg1!,
          (arg2 as 'verified' | 'rejected') || 'verified',
          arg3
        );
      },
      handoff: async () => {
        await context.handoffMission(arg1!, arg2!, arg3);
      },
      'gate-pass': async () => {
        await context.gatePass(arg1!, arg2!, getValue('--note', context.argv));
      },
      'gate-fail': async () => {
        await context.gateFail(arg1!, arg2!, getValue('--note', context.argv));
      },
      sync: async () => {
        logger.info('Syncing mission registry...');
      },
      help: handle__h,
      '--help': handle__h,
      '-h': handle__h,
    };
    const actionHandler = ACTION_HANDLERS[action];
    if (actionHandler) {
      await actionHandler();
    } else {
      context.showHelp();
    }
  }
}
