import type { FactoryDeliveryEnvelope } from '../governance/factory-delivery-envelope.js';
import * as path from 'node:path';
import { findMissionPath } from '../path-resolver.js';
import { safeExistsSync, safeReadFileSnapshot } from '../secure-io.js';
import { parseSafeJsonObjectInput } from '../foundation/safe-json.js';
import { loadMissionStateIncludingArchive } from './mission-state.js';
import { readProjectDeliveryExecutionReservation } from '../project/project-delivery-budget-store.js';
import { assertProjectDeliveryRecordedSpend } from '../finance/project-delivery-spend.js';
import { missionDevelopmentWorkspaceRelativePath } from './mission-development-workspace-path.js';
import type { MissionState } from './mission-types.js';
import type { ContextSecurityScope } from '../governance/context-security-scope.js';

type VerifyProjectDelivery = (envelope: FactoryDeliveryEnvelope, reservedMinor: number) => void;
let verifyProjectDelivery: VerifyProjectDelivery | undefined;

/** Trusted host composition. Each invocation still resolves the current authority. */
export function registerProjectDeliveryDispatchVerifier(verify: VerifyProjectDelivery): void {
  verifyProjectDelivery = verify;
}

function requiresFactoryReservation(missionPath: string): boolean {
  const marker = path.join(missionPath, 'evidence/continuous-owner.json');
  if (!safeExistsSync(marker)) return false;
  const body = parseSafeJsonObjectInput(
    safeReadFileSnapshot(marker, 65_536).toString('utf8'), 'Continuous Mission owner evidence'
  );
  if (!body) throw new Error('Continuous Mission owner evidence is empty.');
  const development = body.development;
  return !!development && typeof development === 'object' && Object.hasOwn(development, 'project_delivery');
}

export function assertFactoryMissionHasDispatchReservation(
  state: MissionState,
  missionPath: string
): void {
  if (!state.requires_factory_project_delivery &&
    (state.tier !== 'confidential' || !requiresFactoryReservation(missionPath))) return;
  const projectId = state.relationships?.project?.project_id;
  if (
    !state.tenant_slug || !state.organization_id || !projectId ||
    !readProjectDeliveryExecutionReservation({
      tenant_slug: state.tenant_slug,
      organization_id: state.organization_id,
      project_id: projectId,
    }, state.mission_id)?.dispatch_envelope
  ) throw new Error('Factory Mission is waiting for its approved Project delivery reservation.');
}

/** Apply living Project authority at the common dispatch boundary, including deferred CLI turns. */
export function assertMissionProjectDeliveryDispatchCurrent(
  missionId: string,
  scope: Pick<ContextSecurityScope, 'mission_id' | 'tenant_slug' | 'organization_id' | 'project_id' | 'write_tier'>,
  task?: { state: MissionState; taskId: string; sourcePaths: readonly string[] }
): void {
  const { mission_id, tenant_slug, organization_id, project_id } = scope;
  if (
    mission_id !== missionId || scope.write_tier !== 'confidential' ||
    !tenant_slug || !organization_id || !project_id
  ) return;
  const reservation = readProjectDeliveryExecutionReservation(
    { tenant_slug, organization_id, project_id }, mission_id
  );
  if (!reservation) {
    const missionPath = findMissionPath(mission_id);
    const state = task?.state ?? loadMissionStateIncludingArchive(mission_id, { tenantSlug: tenant_slug });
    if (state?.requires_factory_project_delivery || (missionPath && requiresFactoryReservation(missionPath)))
      throw new Error('Factory Mission is waiting for its approved Project delivery reservation.');
    return;
  }
  if (reservation.settled_minor !== undefined)
    throw new Error('Settled Project delivery execution cannot dispatch another WorkItem.');
  const envelope = reservation.dispatch_envelope;
  const grant = envelope?.project_grant;
  const mission = task?.state ?? loadMissionStateIncludingArchive(mission_id, { tenantSlug: tenant_slug });
  if (
    !envelope || !grant ||
    envelope.mission_id !== mission_id ||
    envelope.tenant_slug !== tenant_slug ||
    grant.organization_id !== organization_id ||
    grant.project_id !== project_id ||
    grant.grant_id !== reservation.grant_id ||
    grant.principal_id !== reservation.principal_id ||
    mission?.mission_id !== mission_id ||
    mission.tier !== 'confidential' ||
    mission.tenant_slug !== tenant_slug ||
    mission.organization_id !== organization_id ||
    mission.relationships?.project?.project_id !== project_id ||
    mission.relationships?.track?.track_id !== grant.phase_id
  ) throw new Error('Project delivery dispatch requires the current scoped Factory envelope.');
  if (!verifyProjectDelivery)
    throw new Error('Factory Project delivery authority verifier is unavailable.');
  verifyProjectDelivery(envelope, reservation.reserved_minor);
  if (task?.sourcePaths.length) {
    const workspace = missionDevelopmentWorkspaceRelativePath(mission, task.taskId);
    const allowed = new Set(envelope.allowed_paths.map((source) => `${workspace}/${source}`));
    if (task.sourcePaths.some((source) => !allowed.has(source)))
      throw new Error('Factory task source paths exceed the approved Deliverable scope.');
  }
  if (!task && reservation.currency === 'USD')
    assertProjectDeliveryRecordedSpend({
      tenantSlug: tenant_slug,
      organizationId: organization_id,
      missionId: mission_id,
      reservedMinor: reservation.reserved_minor,
    });
}
