/**
 * Reads the facts `evaluateWorkLane` decides on, from the stores that already
 * hold them: the charter registry and ledger (as `kyberion now` reads them),
 * the charter decision vocabulary, the operations halt, the bound tenant
 * (KYBERION_TENANT, the persisted scope or the execution scope), the process
 * tier, the missions under the configured mission roots and the audit chain since
 * the lane window started. Shared by `kyberion now` and `kyberion goal|done`.
 *
 * Fail closed throughout: the audit chain is read by day
 * (`auditChain.loadSince`) from the window start, never whole; a store that
 * cannot be read makes the facts unavailable (the full lane); missions are
 * classified by the configured mission roots, and a mission outside every
 * root, one whose state cannot be read outside the public root, or a
 * MISSION_ID that cannot be resolved to a public mission counts as non-public.
 */
import * as path from 'node:path';
import { withExecutionContext } from '@agent/core/authority';
import { currentExecutionScope, getRegisteredEnvText } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeReadFile } from '@agent/core/secure-io';
import { auditChain } from '@agent/core/governance/audit-chain';
import { isOperationsHalted } from '@agent/core/governance/operations-halt';
import {
  listActiveCharters,
  loadCharterUsage,
} from '@agent/core/governance/accountability-charter-registry';
import { loadCharterDecisionVocabulary } from '@agent/core/governance/charter-decision-vocabulary';
import { listMissionsInSearchDirs, loadState } from '@agent/core/mission/mission-state';
import { loadMissionManagementConfig } from '@agent/core/mission/mission-management-config';
import {
  isBoundTenantInvalid,
  resolveProjectScope,
} from '@agent/core/foundation/project-scope-env';
import { SESSION_ACCEPTANCE_CONDITION_ACTION } from '@agent/core/mission/mission-acceptance';
import {
  collectLaneEscalations,
  collectLaneMissions,
  evaluateWorkLane,
  workLaneWindowStart,
  type WorkLaneEvaluation,
  type WorkLaneFacts,
  type WorkLaneMission,
} from '@agent/core/governance/work-lane';

/**
 * Missions that keep the lane full, classified by the configured mission
 * roots (mission-management-config.json): personal missions live under
 * `knowledge/personal/missions`, not `active/missions/`. A missing config
 * throws, which makes the facts unavailable (full lane).
 */
function readLaneMissions(boundMissionId: string | undefined): WorkLaneMission[] {
  const config = loadMissionManagementConfig();
  if (!config) throw new Error('mission-management-config.json is unreadable');
  const root = pathResolver.rootDir();
  return collectLaneMissions(
    listMissionsInSearchDirs().map(({ missionId, missionPath }) => ({
      missionId,
      relativePath: path.relative(root, path.resolve(missionPath)).split(path.sep).join('/'),
    })),
    config.directories,
    (missionId) => loadState(missionId),
    boundMissionId
  );
}

/** The persisted scope must be readable when it exists; otherwise the binding is unknown. */
function assertPersistedScopeReadable(): void {
  const configured = getRegisteredEnvText('KYBERION_SCOPE_ENV_PATH')?.trim();
  const scopePath = configured
    ? pathResolver.rootResolve(configured)
    : pathResolver.shared('runtime/scope.env');
  if (safeExistsSync(scopePath)) safeReadFile(scopePath, { encoding: 'utf8' });
}

/** The lane facts, or null when a store could not be read (fail closed). */
export function readWorkLaneFacts(now: Date = new Date()): WorkLaneFacts | null {
  try {
    // Read the caller's own scope (tenant and bound mission) before assuming
    // the mission controller role, whose scope would hide them.
    const executionScope = currentExecutionScope();
    const executionTenant = Boolean(executionScope?.tenantBound || executionScope?.tenantSlug);
    const projectScope = resolveProjectScope();
    const boundMissionId = (
      executionScope?.executionIdentity?.missionId ?? projectScope.missionId
    )?.toUpperCase();
    const tenantInvalid = isBoundTenantInvalid();
    const processTier = getRegisteredEnvText('KYBERION_TIER')?.trim();
    return withExecutionContext('mission_controller', () => {
      assertPersistedScopeReadable();
      const personCharters = listActiveCharters(now)
        .filter((charter) => charter.scope.kind === 'person')
        .map((charter) => ({
          charter,
          tripwires_hit: loadCharterUsage(charter, now).tripwires_hit,
        }));
      const since = workLaneWindowStart(
        personCharters.map(({ charter }) => charter),
        now
      );
      const escalations = collectLaneEscalations(
        auditChain.loadSince(since.toISOString().slice(0, 10)),
        since
      );
      return {
        operations_halted: isOperationsHalted(),
        tenant_selected: executionTenant || Boolean(projectScope.tenantSlug) || tenantInvalid,
        non_public_tier: Boolean(processTier) && processTier !== 'public',
        active_missions: readLaneMissions(boundMissionId),
        person_charters: personCharters,
        decision_vocabulary: loadCharterDecisionVocabulary().decisions.map((d) => ({
          decision_type: d.decision_type,
          action_class: d.action_class,
          reversible: d.reversible,
        })),
        escalations,
      };
    });
  } catch {
    return null;
  }
}

/** The lane right now, from the stores. */
export function readWorkLane(now: Date = new Date()): WorkLaneEvaluation {
  return evaluateWorkLane(readWorkLaneFacts(now));
}

/**
 * The latest session-scoped acceptance condition recorded in the lane window
 * (for this host session when there is one), or null. A session verdict needs one.
 */
export function readSessionAcceptanceCondition(
  hostSession: string,
  now: Date = new Date()
): { at: string; condition: string } | null {
  try {
    return withExecutionContext('mission_controller', () => {
      const charters = listActiveCharters(now).filter((c) => c.scope.kind === 'person');
      const since = workLaneWindowStart(charters, now);
      let found: { at: string; condition: string } | null = null;
      for (const entry of auditChain.loadSince(since.toISOString().slice(0, 10))) {
        if (entry.action !== SESSION_ACCEPTANCE_CONDITION_ACTION || entry.tenantSlug) continue;
        if (Date.parse(entry.timestamp) < since.getTime()) continue;
        const meta = entry.metadata ?? {};
        // Same host session only; without one, only records that carry none.
        if (hostSession ? meta.host_session !== hostSession : meta.host_session !== undefined)
          continue;
        if (typeof meta.condition === 'string' && meta.condition)
          found = { at: entry.timestamp, condition: meta.condition };
      }
      return found;
    });
  } catch {
    return null;
  }
}
