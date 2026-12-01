import { appendJsonLine } from '../foundation/json.js';
import { nowIso } from '../foundation/time.js';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { pathResolver, rootDir } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeWriteFile,
} from '../secure-io.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { resolveSharedObservabilityDir } from '../analysis/observability-gate.js';
import { spawnManagedProcess } from '../tool/managed-process.js';
import { appendMissionOrchestrationJournalEntry } from './mission-orchestration-journal.js';
import { resolveMissionDir } from '../governance/owner-scope.js';
import { getDefaultWorkerEventStream } from '../workforce/worker-event-stream.js';
import {
  redactEventScopeForShared,
  type EventScope,
  type EventScopeInput,
} from '../event/event-scope.js';
import { redactCollaborationMetadata } from '../agent/agent-collaboration-events.js';
import {
  loadMissionOrchestrationEvent,
  resolveMissionOrchestrationScope,
  validateMissionOrchestrationPayloadEnvelope,
} from './mission-orchestration-event-loader.js';
export {
  loadMissionOrchestrationEvent,
  loadMissionOrchestrationPayloadEnvelopeAtPath,
  resolveMissionOrchestrationScope,
  validateMissionOrchestrationPayloadEnvelope,
} from './mission-orchestration-event-loader.js';
export {
  MISSION_ORCHESTRATION_EVENT_TYPES,
  type MissionOrchestrationEvent,
  type MissionOrchestrationEventType,
} from './mission-orchestration-event-contract.js';
import type {
  MissionOrchestrationEvent,
  MissionOrchestrationEventType,
} from './mission-orchestration-event-contract.js';
import { sha256Hex } from '../foundation/hash.js';

const EVENTS_DIR = pathResolver.shared('coordination/orchestration/events');
const OBS_DIR = pathResolver.shared('observability/mission-control');
const PAYLOAD_SUBDIR = path.join('coordination', 'orchestration', 'payloads');

function ensureDirs(): void {
  safeMkdir(EVENTS_DIR);
  safeMkdir(OBS_DIR);
}

export function getMissionOrchestrationEventPath(eventId: string): string {
  ensureDirs();
  const normalized = String(eventId || '').trim();
  if (!normalized || normalized === '.' || normalized === '..' || /[\\/\0]/u.test(normalized)) {
    throw new Error(`[mission-orchestration-events] invalid event id: ${eventId}`);
  }
  return assertSafeRepositoryPath(path.join(EVENTS_DIR, `${normalized}.json`), {
    allowMissingLeaf: true,
  });
}

export function emitMissionOrchestrationObservation(event: Record<string, unknown>): void {
  const sharedEvent = {
    ...redactCollaborationMetadata(event),
    ...(event.scope && typeof event.scope === 'object'
      ? { scope: redactEventScopeForShared(event.scope as EventScope) }
      : {}),
  };
  try {
    getDefaultWorkerEventStream().emit('mission_event', sharedEvent, {
      ...(typeof event.mission_id === 'string' ? { mission_id: event.mission_id } : {}),
    });
  } catch {
    /* stream projection is best-effort; the jsonl observation below is the SSoT */
  }
  const obsDir = resolveSharedObservabilityDir(OBS_DIR);
  if (!obsDir) return;
  safeMkdir(EVENTS_DIR);
  safeMkdir(obsDir);
  appendJsonLine(`${obsDir}/orchestration-events.jsonl`, {
    ts: nowIso(),
    ...sharedEvent,
  });
}

function missionPayloadPath(
  missionId: string,
  tier: EventScope['tier'],
  eventId: string,
  scopeTenantSlug?: string
): string {
  // The payload lives beside the existing mission; the event scope only
  // narrows that location and an unknown mission fails closed.
  // Tenant only: the mission's tier can be raised after the event was scoped.
  const missionPath = resolveMissionDir(
    missionId,
    scopeTenantSlug ? { tenant: scopeTenantSlug } : undefined
  );
  return assertSafeRepositoryPath(path.join(missionPath, PAYLOAD_SUBDIR, `${eventId}.json`), {
    allowMissingLeaf: true,
  });
}

interface MissionOrchestrationEnqueueInput<TPayload> {
  eventType: MissionOrchestrationEventType;
  missionId: string;
  requestedBy: string;
  payload: TPayload;
  correlationId?: string;
  causationId?: string;
  scope?: EventScopeInput;
}

export function enqueueMissionOrchestrationEvent<TPayload = Record<string, unknown>>(
  input: MissionOrchestrationEnqueueInput<TPayload>
): MissionOrchestrationEvent<TPayload> {
  const eventId = `ME-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
  return persistMissionOrchestrationEvent(input, eventId);
}

function persistMissionOrchestrationEvent<TPayload>(
  input: MissionOrchestrationEnqueueInput<TPayload>,
  eventId: string
): MissionOrchestrationEvent<TPayload> {
  ensureDirs();
  pathResolver.assertMissionIdArgument(input.missionId);
  const scope = resolveMissionOrchestrationScope(input.missionId, input.scope);
  const payloadPath = missionPayloadPath(input.missionId, scope.tier, eventId, scope.tenant_slug);
  const payloadRef = pathResolver.toRepoRelative(payloadPath);
  safeMkdir(path.dirname(payloadPath), { recursive: true });
  const payloadEnvelope = validateMissionOrchestrationPayloadEnvelope(
    { event_id: eventId, mission_id: input.missionId.toUpperCase(), payload: input.payload },
    payloadPath
  );
  safeWriteFile(payloadPath, JSON.stringify(payloadEnvelope, null, 2));
  const event: MissionOrchestrationEvent<TPayload> = {
    event_id: eventId,
    event_type: input.eventType,
    mission_id: input.missionId.toUpperCase(),
    requested_by: input.requestedBy,
    created_at: nowIso(),
    correlation_id: input.correlationId,
    causation_id: input.causationId,
    scope,
    payload_ref: payloadRef,
    payload: input.payload,
  };
  const queueEvent = {
    ...event,
    scope: redactEventScopeForShared(scope),
    payload: {},
  };
  safeWriteFile(
    getMissionOrchestrationEventPath(event.event_id),
    JSON.stringify(queueEvent, null, 2)
  );
  appendMissionOrchestrationJournalEntry({
    missionId: event.mission_id,
    eventId: event.event_id,
    eventType: event.event_type,
    status: 'enqueued',
    payload: event.payload,
    requestedBy: event.requested_by,
    causationId: event.causation_id,
    correlationId: event.correlation_id,
    scope,
  });
  emitMissionOrchestrationObservation({
    decision: 'mission_orchestration_event_enqueued',
    event_id: event.event_id,
    event_type: event.event_type,
    mission_id: event.mission_id,
    requested_by: event.requested_by,
    scope: event.scope,
  });
  return event;
}

function missionIssuanceKey(missionId: string, scope: EventScope): string {
  return JSON.stringify([
    missionId,
    scope.tier,
    scope.tenant_slug,
    scope.organization_id,
    scope.project_id,
  ]);
}

/** Publish and launch one issuance event for a Mission's resolved scope. */
export function queueMissionIssuanceOnce<TPayload>(
  input: Omit<MissionOrchestrationEnqueueInput<TPayload>, 'eventType' | 'correlationId'>
): string {
  pathResolver.assertMissionIdArgument(input.missionId);
  const missionId = input.missionId.toUpperCase();
  const scope = resolveMissionOrchestrationScope(missionId, input.scope);
  const key = missionIssuanceKey(missionId, scope);
  const digest = sha256Hex(key).slice(0, 24).toUpperCase();
  const eventId = `ME-ISSUE-${digest}`;
  return withLockSync(`mission-issue:${digest}`, () => {
    const eventPath = getMissionOrchestrationEventPath(eventId);
    if (safeExistsSync(eventPath)) {
      const existing = loadMissionOrchestrationEvent(eventPath);
      if (
        existing.event_id !== eventId ||
        existing.event_type !== 'mission_issue_requested' ||
        existing.mission_id !== missionId ||
        !existing.scope ||
        missionIssuanceKey(existing.mission_id, existing.scope) !== key
      )
        throw new Error(
          '[MISSION_ISSUANCE_EVENT_CONFLICT] Existing event does not match this scope.'
        );
      // A published event may already be running, or the first launch may
      // have stopped mid-ceremony. The Mission controller owns replay.
      return eventPath;
    }
    const event = persistMissionOrchestrationEvent(
      { ...input, missionId, scope, eventType: 'mission_issue_requested', correlationId: eventId },
      eventId
    );
    return startMissionOrchestrationWorker(event);
  });
}

export function startMissionOrchestrationWorker<TPayload = Record<string, unknown>>(
  event: MissionOrchestrationEvent<TPayload>
): string {
  const eventPath = getMissionOrchestrationEventPath(event.event_id);
  spawnManagedProcess({
    resourceId: `mission-orchestration:${event.event_id}`,
    kind: 'service',
    ownerId: event.mission_id,
    ownerType: 'mission-orchestration-worker',
    command: process.execPath,
    args: ['dist/scripts/run_mission_orchestration_event_worker.js', '--event', eventPath],
    spawnOptions: {
      cwd: rootDir(),
      env: process.env,
      detached: true,
      stdio: 'ignore',
    },
    shutdownPolicy: 'detached',
    metadata: {
      eventId: event.event_id,
      missionId: event.mission_id,
      eventType: event.event_type,
    },
  });
  return eventPath;
}
