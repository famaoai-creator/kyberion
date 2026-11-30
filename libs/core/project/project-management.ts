import { resolveLinkedProjectRoot } from './project-linked-repository.js';
import {
  reconcileCommittedProjectWorkRoot,
  reconcileProjectWorkHierarchy,
} from './project-work-root.js';
import * as path from 'node:path';
import { executionAgentId } from '../governance/execution-agent-id.js';
import { getRegisteredEnvText, isVitestProcess } from '../foundation/env.js';
import { executionBaseRoleText } from '../foundation/execution-scope.js';
import { currentResourceAccessScope } from '../foundation/resource-access-scope.js';
import { conciergeManagementGrantKind } from '../foundation/concierge-management-capability.js';
import { listTenantProfileSlugs } from '../organization/tenant-registry.js';
import { withEntityLifecycleLock } from '../organization/entity-lifecycle-lock.js';
import { readTextFile } from '../foundation/text.js';
import {
  buildProjectBootstrapWorkItems,
  listProjectRecords,
  loadProjectRecord,
  projectRecordPath,
  saveProjectRecord,
  assertValidProjectDeliverableUpdate,
  mergeScopedProjectAssetIds,
  type ManagedProjectPatch,
  type ProjectBootstrapWorkItem,
  type ProjectRecord,
} from './project-registry.js';
import {
  loadProjectOperationalState,
  validateProjectOperationalState,
  listProjectOperationalStates,
  listProjectOperationalStatePaths,
  projectOperationalStatePath,
  saveProjectOperationalState,
  type ProjectOperationalState,
} from './project-operational-state-registry.js';
import {
  listProjectTracksForProject,
  loadProjectTrackRecord,
  projectTrackMissionChanges,
  saveProjectTrackRecord,
} from './project-track-registry.js';
import { assertManagedProjectTrackScope } from './project-track-scope.js';

import { missionSeedRecordPath, saveMissionSeedRecord } from '../mission/mission-seed-registry.js';
import {
  createTaskSession,
  loadTaskSession,
  saveTaskSession,
  taskSessionPath,
  type TaskSession,
} from '../task/task-session.js';
import { requireMissionScopeRegistration } from '../mission/mission-creation.js';
import { loadState, saveState } from '../mission/mission-state.js';
import type { MissionState } from '../mission/mission-types.js';
import { auditChain } from '../governance/audit-chain.js';
import { pathResolver } from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { nowIso } from '../foundation/time.js';
import { validateWritePermission } from '../tier-guard.js';
import {
  removeMissionFromProjectLedger,
  resolveProjectLedgerPath,
  syncProjectLedger,
} from '../mission/mission-project-ledger.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeRmSync,
  safeUnlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import type { ArtifactOwnershipRecord } from '../workforce/artifact-registry.js';
import { projectOperationalMissionLinkPath } from './project-operational-state-links.js';
import {
  ACTIVE_PROJECT_MISSION_STATUSES,
  projectMissionMembership,
  projectArchivedMissions,
  projectArtifactRecords,
  projectScopeOf,
} from './project-mission-index.js';
import { assertProjectObjectiveLinks } from './project-objective-links.js';
import {
  loadOrganizationOperationalState,
  saveOrganizationOperationalState,
} from '../organization/organization-operating-model.js';
import {
  readCanonicalProjectWorkItems,
  readCanonicalWorkGraph,
} from '../workforce/work-graph-projection.js';
import { withProjectDeliveryBudgetPlanChange } from './project-delivery-budget-store.js';
import type { WorkItem } from '../workforce/work-coordination.js';
import {
  assertWorkerProjectScope,
  isInProjectScope,
  isMissionInProjectScope,
  isOperationalStateInProjectScope,
  isTrackInProjectScope,
  isWorkerProjectContext,
  projectMissions,
  projectMissionScope,
  projectSessionScope,
  projectSessions,
  workerProjectScopeId,
} from './project-view-scope.js';
import { projectDependencyWaits, projectLineageTasks } from './project-task-view.js';
import { createProjectTrackMutations } from './project-track-mutations.js';
import {
  ACTIVE_TASK_SESSION_STATUSES,
  assertProjectCanArchive,
  projectStatusAfterRestore,
  assertProjectLifecycleOwner,
} from './project-lifecycle-guards.js';
import { STORAGE_DATA_TIERS } from '../storage-layout.js';

import {
  assertManagedProjectId,
  buildManagedProjectRecord,
  normalizeId,
  sortedUnique,
  sameIds,
  type ManagedProjectCreateInput,
} from './project-managed-record.js';

export {
  assertManagedProjectId,
  buildManagedProjectRecord,
  type ManagedProjectCreateInput,
} from './project-managed-record.js';

export interface ProjectManagementView {
  project: ProjectRecord;
  tracks: ReturnType<typeof listProjectTracksForProject>;
  tasks: ProjectBootstrapWorkItem[];
  work_items: WorkItem[];
  dependency_waits?: ReturnType<typeof projectDependencyWaits>;
  missions: MissionState[];
  /** Finished missions of this project, read from the mission archive. */
  archived_missions: MissionState[];
  /** Artifact ownership records of the project or of its missions. */
  artifacts: ArtifactOwnershipRecord[];
  task_sessions: TaskSession[];
  operational_states: ProjectOperationalState[];
  lineage: ProjectLineageView;
}

export interface ProjectLineageView {
  project: { project_id: string; name: string; role: 'durable_context' };
  tracks: Array<{ track_id: string; name: string; status: string; role: 'planning_slice' }>;
  tasks: Array<{
    work_id: string;
    title: string;
    status: string;
    task_session_id?: string;
    role: 'work_item';
  }>;
  missions: Array<{
    mission_id: string;
    status: string;
    track_id?: string;
    role: 'governed_ownership';
  }>;
  task_sessions: Array<{ session_id: string; status: string; role: 'resumable_execution_context' }>;
  pipelines: Array<{ pipeline_id: string; role: 'replayable_execution_procedure' }>;
  role_explanations: {
    project: string;
    track: string;
    mission: string;
    task: string;
    task_session: string;
    pipeline: string;
  };
}

export interface ProjectReconciliationIssue {
  kind:
    | 'project_active_missions'
    | 'project_active_tracks'
    | 'track_active_missions'
    | 'project_active_task_sessions'
    | 'operational_state_missions'
    | 'operational_state_tracks'
    | 'operational_state_task_sessions'
    | 'missing_operational_state'
    | 'out_of_scope_task_session'
    | 'out_of_scope_mission'
    | 'out_of_scope_track'
    | 'out_of_scope_operational_state';
  scope?: string;
  expected: string[];
  actual: string[];
}

export interface ProjectReconciliationReport {
  project_id: string;
  status: 'clean' | 'drift' | 'repaired';
  expected: {
    active_missions: string[];
    active_tracks: string[];
    active_task_sessions: string[];
  };
  issues: ProjectReconciliationIssue[];
  repaired_paths: string[];
}

export interface ProjectBootstrapInput extends ManagedProjectCreateInput {
  utterance?: string;
  track_id?: string;
  track_name?: string;
  service_bindings?: string[];
  onCommit?: (result: ProjectBootstrapResult) => void;
  onRollback?: (result: ProjectBootstrapResult, error: unknown) => void;
}

export interface ProjectBootstrapResult {
  project: ProjectRecord;
  kickoff_task_session: TaskSession;
  mission_seed_ids: string[];
  work_items: ProjectBootstrapWorkItem[];
}

export type { ManagedProjectTrackCreateInput } from './project-track-mutations.js';

const ACTIVE_MISSION_STATUSES = ACTIVE_PROJECT_MISSION_STATUSES;

export const { createManagedProjectTrack, updateManagedProjectTrack } = createProjectTrackMutations(
  {
    reconcile: (projectId) => {
      reconcileProjectOperationalState(projectId, { apply: true });
    },
  }
);

export { assertManagedProjectTrackScope, projectStatusAfterRestore };

function scopeKey(tier: ProjectRecord['tier'], tenantSlug?: string): string {
  return `${tier}:${tenantSlug || 'shared'}`;
}

function expectedForScope(
  projectId: string,
  tier: ProjectRecord['tier'],
  tenantSlug?: string
): { missions: string[]; tracks: string[]; sessions: string[] } {
  const tenant = tenantSlug || 'shared';
  const project = loadProjectRecord(projectId);
  const projectTenant = project?.tenant_slug || 'shared';
  const missions = project
    ? projectMissions(projectId).filter(
        (mission) =>
          isMissionInProjectScope(mission, project) &&
          mission.tier === tier &&
          (projectMissionScope(mission).tenant || 'shared') === tenant &&
          ACTIVE_MISSION_STATUSES.has(mission.status)
      )
    : [];
  const sessions = projectSessions(projectId).filter((session) => {
    if (!project) return false;
    const scope = projectSessionScope(session, project);
    return (
      scope.tier === tier &&
      scope.tenant === tenant &&
      ACTIVE_TASK_SESSION_STATUSES.has(session.status)
    );
  });
  const tracks = project
    ? listProjectTracksForProject(projectId).filter(
        (track) =>
          isTrackInProjectScope(track, project) &&
          track.tier === tier &&
          track.status === 'active' &&
          (track.tenant_slug || projectTenant) === tenant
      )
    : [];
  const scopedTrackIds = new Set(
    (project
      ? listProjectTracksForProject(projectId).filter((track) =>
          isTrackInProjectScope(track, project)
        )
      : []
    ).map((track) => track.track_id)
  );
  return {
    missions: missions.map((mission) => mission.mission_id).sort(),
    tracks: [
      ...tracks.map((track) => track.track_id),
      ...missions
        .map((mission) => mission.relationships?.track?.track_id)
        .filter((trackId): trackId is string => Boolean(trackId) && scopedTrackIds.has(trackId)),
    ]
      .sort()
      .filter((trackId, index, values) => values.indexOf(trackId) === index),
    sessions: sessions.map((session) => session.session_id).sort(),
  };
}

const PROJECT_OS_PHASE_DIRS: Record<string, string> = {
  initiate: '01_initiate',
  define: '02_define',
  design: '03_design',
  build: '04_control',
  validate: '05_validate',
  transfer_run: '06_transfer_run',
};

function assertProjectOsPathSegment(value: string, label: string): string {
  const normalized = String(value || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(normalized)) {
    throw new Error(`[RESOURCE_PATH_SCOPE] invalid project OS ${label}: ${value}`);
  }
  return normalized;
}

export interface ProjectOperatingSystemArtifactMap {
  concept: string;
  layers: Array<{
    id: string;
    name: string;
    scope: 'project' | 'track' | 'mixed';
    artifacts: string[];
  }>;
  lifecycle: Array<{
    phase: string;
    scope: 'project' | 'track' | 'mixed';
    required: string[];
  }>;
  dependencies: string[][];
}

const PROJECT_OS_ARTIFACT_MAP_PATH = pathResolver.knowledge(
  'product/orchestration/project-operating-system-artifact-map.json'
);
const PROJECT_OS_ARTIFACT_MAP_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/project-operating-system-artifact-map.schema.json'
);
const projectOsArtifactMapCatalog = defineCatalog<ProjectOperatingSystemArtifactMap>({
  id: 'project-operating-system-artifact-map',
  path: PROJECT_OS_ARTIFACT_MAP_PATH,
  schema: PROJECT_OS_ARTIFACT_MAP_SCHEMA_PATH,
});

export function loadProjectOperatingSystemArtifactMap(): ProjectOperatingSystemArtifactMap {
  return projectOsArtifactMapCatalog.load();
}

export function ensureProjectOsScaffold(
  projectId: string,
  projectName: string,
  tier: ProjectRecord['tier'],
  tenantSlug = 'shared',
  rootDir = pathResolver.rootDir()
): string {
  const targetDir = assertSafeRepositoryPath(
    pathResolver.projectOsDir(projectId, tier, tenantSlug, rootDir),
    { allowMissingLeaf: true, rootDir }
  );
  const artifactMap = loadProjectOperatingSystemArtifactMap();
  const blueprintsRoot = pathResolver.knowledge('public/templates/blueprints');
  for (const phase of artifactMap.lifecycle || []) {
    const phaseSegment = assertProjectOsPathSegment(
      PROJECT_OS_PHASE_DIRS[phase.phase] || phase.phase,
      'phase'
    );
    const phaseDir = assertSafeRepositoryPath(path.join(targetDir, phaseSegment), {
      allowMissingLeaf: true,
      rootDir,
    });
    safeMkdir(phaseDir, { recursive: true });
    for (const artifact of phase.required || []) {
      const artifactSegment = assertProjectOsPathSegment(artifact, 'artifact');
      const sourcePath = assertSafeRepositoryPath(
        path.join(blueprintsRoot, `${artifactSegment}.md`),
        { allowMissingLeaf: true }
      );
      const targetPath = assertSafeRepositoryPath(path.join(phaseDir, `${artifactSegment}.md`), {
        allowMissingLeaf: true,
        rootDir,
      });
      if (!safeExistsSync(sourcePath) || safeExistsSync(targetPath)) continue;
      if (!safeLstat(sourcePath).isFile()) {
        throw new Error(`project OS blueprint must be a regular file: ${sourcePath}`);
      }
      const content = readTextFile(sourcePath);
      safeWriteFile(
        targetPath,
        `<!-- Generated by project-management bootstrap for ${projectName} -->\n<!-- Source blueprint: ${sourcePath} -->\n\n> Project: ${projectName}\n\n${content.trimEnd()}\n`
      );
    }
  }
  const readmePath = assertSafeRepositoryPath(path.join(targetDir, 'README.md'), {
    allowMissingLeaf: true,
    rootDir,
  });
  if (!safeExistsSync(readmePath)) {
    safeWriteFile(
      readmePath,
      `# ${projectName} Project Operating System\n\nProject: ${projectId}\n\nThis scaffold is the document face of the Project. Live state is maintained under the sibling \`state/\` directory.\n`
    );
  }
  return targetDir;
}

export function createManagedProject(input: ManagedProjectCreateInput): ProjectRecord {
  return withEntityLifecycleLock(() => createManagedProjectInternal(input, false));
}

/**
 * Only the admitted surface mediator (a live Concierge management writer grant) may defer the
 * legacy ambient-persona audit.
 */
export function createManagedProjectForSurface(input: ManagedProjectCreateInput): ProjectRecord {
  assertSurfaceProjectMutationScope(input.project_id, input.tenant_slug, input.organization_id);
  return withEntityLifecycleLock(() => createManagedProjectInternal(input, true));
}

function assertSurfaceProjectMutationScope(
  projectId: string,
  tenantSlug?: string,
  organizationId?: string
): void {
  const scope = currentResourceAccessScope();
  if (
    conciergeManagementGrantKind() !== 'writer' ||
    !scope ||
    scope.tenantSlug !== tenantSlug ||
    scope.organizationId !== organizationId ||
    scope.projectId !== projectId
  )
    throw new Error('Project surface mutation requires an admitted exact resource scope.');
}

/** Bounded facade: updates only metadata and its existing exact projection. */
export function updateManagedProjectMetadata(
  scope: { projectId: string; tenantSlug: string; organizationId: string },
  patch: { name?: string; summary?: string }
): ProjectRecord {
  return withEntityLifecycleLock(() => updateManagedProjectMetadataUnderLock(scope, patch));
}

function updateManagedProjectMetadataUnderLock(
  scope: Parameters<typeof updateManagedProjectMetadata>[0],
  patch: Parameters<typeof updateManagedProjectMetadata>[1]
): ProjectRecord {
  assertProjectLifecycleOwner();
  assertSurfaceProjectMutationScope(scope.projectId, scope.tenantSlug, scope.organizationId);
  if (
    !Object.keys(patch).length ||
    Object.keys(patch).some((key) => key !== 'name' && key !== 'summary')
  )
    throw new Error('Only project name and summary may be edited.');
  const current = loadProjectRecord(assertManagedProjectId(scope.projectId));
  if (
    !current ||
    current.tier !== 'confidential' ||
    current.tenant_slug !== scope.tenantSlug ||
    current.organization_id !== scope.organizationId
  )
    throw new Error('Project not found in the authorized organization.');
  const query = { tier: current.tier, tenantSlug: current.tenant_slug };
  const state = loadProjectOperationalState(current.project_id, query);
  const statePath = projectOperationalStatePath(
    current.project_id,
    current.tier,
    current.tenant_slug
  );
  if (safeExistsSync(statePath) && !state) throw new Error('Project operational state is invalid.');
  const recordPath = projectRecordPath(current.project_id);
  const oldRecord = readTextFile(recordPath);
  const oldState = state ? readTextFile(statePath) : null;
  const next = { ...current, ...patch };
  try {
    saveProjectRecord(next);
    if (state) {
      const projection = { ...state, name: next.name, summary: next.summary, updated_at: nowIso() };
      if (!validateProjectOperationalState(projection))
        throw new Error('Invalid project metadata projection.');
      // Preserve absence of optional fields; the general saver normalizes them.
      safeWriteFile(statePath, JSON.stringify(projection, null, 2));
    }
  } catch (error) {
    safeWriteFile(recordPath, oldRecord);
    if (oldState !== null) safeWriteFile(statePath, oldState);
    throw error;
  }
  return next;
}

function prepareManagedProjectCreation(input: ManagedProjectCreateInput) {
  assertProjectLifecycleOwner();
  const projectId = assertManagedProjectId(input.project_id);
  if (loadProjectRecord(projectId, { rootDir: input.rootDir }))
    throw new Error(`Project already exists: ${projectId}`);
  const record = buildManagedProjectRecord(input);
  assertProjectObjectiveLinks(record, input.rootDir);
  const enforceEntityGovernance =
    getRegisteredEnvText('KYBERION_ENTITY_GOVERNANCE') === 'enforce' || !isVitestProcess();
  const organizationState =
    enforceEntityGovernance && input.organization_id
      ? loadOrganizationOperationalState(input.organization_id, {
          tier: input.tier,
          tenantSlug: input.tenant_slug,
          rootDir: input.rootDir,
        })
      : null;
  if (input.organization_id && enforceEntityGovernance && !organizationState) {
    throw new Error(`Organization not found for project '${projectId}': ${input.organization_id}`);
  }
  if (organizationState && organizationState.status !== 'active' && record.status !== 'archived') {
    throw new Error(
      `Organization '${input.organization_id}' is ${organizationState.status}; project creation is denied.`
    );
  }
  if (
    organizationState &&
    input.tenant_slug &&
    organizationState.tenant_slug &&
    input.tenant_slug !== organizationState.tenant_slug
  ) {
    throw new Error(
      `Project '${projectId}' and organization '${input.organization_id}' belong to different tenants.`
    );
  }
  return { record, organizationState };
}

/** Exercise the normal create checks without registering a Project. */
export function previewManagedProjectCreation(input: ManagedProjectCreateInput): ProjectRecord {
  return prepareManagedProjectCreation(input).record;
}

function createManagedProjectInternal(
  input: ManagedProjectCreateInput,
  deferAudit: boolean
): ProjectRecord {
  const { record, organizationState } = prepareManagedProjectCreation(input);
  const projectId = record.project_id;
  const attach =
    organizationState &&
    record.status !== 'archived' &&
    !organizationState.active_project_ids?.includes(projectId);
  // Publish the association before the project. An interrupted creation
  // leaves a blocking reference that an identical project create can finish.
  if (attach && organizationState) {
    saveOrganizationOperationalState(
      {
        ...organizationState,
        active_project_ids: [
          ...new Set([...(organizationState.active_project_ids || []), projectId]),
        ].sort(),
        updated_at: nowIso(),
      },
      { rootDir: input.rootDir }
    );
  }
  try {
    saveProjectRecord(record, { rootDir: input.rootDir, createOnly: true });
  } catch (error) {
    if (attach && organizationState) {
      try {
        // A late I/O error can surface after the exclusive file is visible.
        // Keep the association whenever publication cannot be ruled out.
        if (!safeExistsSync(projectRecordPath(projectId, input.rootDir))) {
          saveOrganizationOperationalState(organizationState, { rootDir: input.rootDir });
        }
      } catch {
        // A retained association remains fail-closed and can be reconciled.
      }
    }
    throw error;
  }
  if (!deferAudit) {
    auditChain.record({
      agentId: executionAgentId('project_controller'),
      action: 'project.created',
      operation: `create:${projectId}`,
      result: 'completed',
      metadata: {
        project_id: projectId,
        tier: record.tier,
        ...(input.organization_id ? { organization_id: input.organization_id } : {}),
      },
    });
    reconcileCommittedProjectWorkRoot(record, input.rootDir);
  }
  return record;
}

export { submitProjectDeliverable } from './project-deliverable-submission.js';

export function updateManagedProject(
  projectId: string,
  patch: ManagedProjectPatch,
  assetScope?: { tenantSlug: string; organizationId: string }
): ProjectRecord {
  return withEntityLifecycleLock(() =>
    withProjectDeliveryBudgetPlanChange(projectId.trim(), patch, () => {
      if (patch.asset_ids === undefined) return updateManagedProjectInternal(projectId, patch);
      assertProjectLifecycleOwner();
      const project = loadProjectRecord(normalizeId(projectId, 'project_id'));
      const assetIds = mergeScopedProjectAssetIds(project, assetScope, patch.asset_ids);
      if (!assetIds && Object.keys(patch).length === 1) return project!;
      return updateManagedProjectInternal(projectId, {
        ...patch,
        asset_ids: assetIds ?? project!.asset_ids,
      });
    })
  );
}

function updateManagedProjectInternal(
  projectId: string,
  patch: Parameters<typeof updateManagedProject>[1],
  restoring = false
): ProjectRecord {
  assertProjectLifecycleOwner();
  const current = loadProjectRecord(normalizeId(projectId, 'project_id'));
  if (!current) throw new Error(`Project not found: ${projectId}`);
  if (
    current.status === 'archived' &&
    patch.status !== undefined &&
    patch.status !== 'archived' &&
    !restoring
  ) {
    throw new Error(
      `Archived project must be restored through an explicit lifecycle operation: ${projectId}`
    );
  }
  if (patch.status === 'archived') assertProjectCanArchive(current);
  const enteringArchived = patch.status === 'archived' && current.status !== 'archived';
  const nextMetadata =
    patch.metadata || enteringArchived
      ? {
          ...(current.metadata || {}),
          ...(patch.metadata || {}),
          ...(enteringArchived ? { status_before_archive: current.status } : {}),
        }
      : undefined;
  const next = {
    ...current,
    ...patch,
    ...(nextMetadata ? { metadata: nextMetadata } : {}),
    ...(patch.objective_ids ? { objective_ids: sortedUnique(patch.objective_ids) } : {}),
  } satisfies ProjectRecord;
  if (patch.objective_ids) assertProjectObjectiveLinks(next);
  if (patch.deliverables !== undefined) assertValidProjectDeliverableUpdate(current, next);
  const stateQuery = {
    projectId: current.project_id,
    tier: current.tier,
    tenantSlug: current.tenant_slug,
  };
  const previousStates = listProjectOperationalStates(stateQuery);
  const previousStatePaths = listProjectOperationalStatePaths(stateQuery);
  try {
    saveProjectRecord(next);
    reconcileProjectOperationalState(current.project_id, { apply: true, deferWorkRoot: true });
    for (const state of listProjectOperationalStates(stateQuery)) {
      saveProjectOperationalState({
        ...state,
        name: next.name,
        summary: next.summary,
        status: next.status,
        updated_at: nowIso(),
      });
    }
    auditChain.record({
      agentId: executionAgentId('project_controller'),
      action: restoring
        ? 'project.restored'
        : patch.status === 'archived'
          ? 'project.archived'
          : 'project.updated',
      operation: `update:${current.project_id}`,
      result: 'completed',
      metadata: { project_id: current.project_id, fields: Object.keys(patch) },
    });
  } catch (error) {
    try {
      saveProjectRecord(current);
      for (const statePath of listProjectOperationalStatePaths(stateQuery)) {
        if (!previousStatePaths.includes(statePath)) safeUnlinkSync(statePath);
      }
      for (const state of previousStates) saveProjectOperationalState(state);
    } catch {
      // Preserve the original failure; governed reconciliation reports any residue.
    }
    throw error;
  }
  reconcileCommittedProjectWorkRoot(next);
  return loadProjectRecord(current.project_id)!;
}

export function restoreManagedProject(
  projectId: string,
  reason = 'Project restored'
): ProjectRecord {
  return withEntityLifecycleLock(() => restoreManagedProjectUnderLock(projectId, reason));
}

function restoreManagedProjectUnderLock(projectId: string, reason: string): ProjectRecord {
  const current = loadProjectRecord(normalizeId(projectId, 'project_id'));
  if (!current) throw new Error(`Project not found: ${projectId}`);
  if (current.status !== 'archived') throw new Error(`Project is not archived: ${projectId}`);
  if (current.organization_id) {
    const organization = loadOrganizationOperationalState(current.organization_id, {
      tier: current.tier,
      tenantSlug: current.tenant_slug,
    });
    if (!organization || organization.status !== 'active')
      throw new Error(`Activate organization before restoring project: ${current.organization_id}`);
  }
  return updateManagedProjectInternal(
    projectId,
    {
      status: projectStatusAfterRestore(current),
      metadata: { lifecycle_reason: reason, restored_at: nowIso() },
    },
    true
  );
}

export function archiveManagedProject(
  projectId: string,
  reason = 'Project archived'
): ProjectRecord {
  const current = loadProjectRecord(normalizeId(projectId, 'project_id'));
  if (!current) throw new Error(`Project not found: ${projectId}`);
  return updateManagedProject(current.project_id, {
    status: 'archived',
    metadata: { lifecycle_reason: reason, archived_at: nowIso() },
  });
}

export function getProjectManagementView(
  projectId: string,
  rootDir = pathResolver.rootDir(),
  options: { includeDependencyWaits?: boolean } = {}
): ProjectManagementView {
  const normalizedProjectId = normalizeId(projectId, 'project_id');
  assertWorkerProjectScope(normalizedProjectId);
  const project = loadProjectRecord(normalizedProjectId, { rootDir });
  if (!project) throw new Error(`Project not found: ${projectId}`);
  assertWorkerProjectScope(project.project_id, project);
  const tracks = listProjectTracksForProject(project.project_id, { rootDir }).filter((track) =>
    isTrackInProjectScope(track, project)
  );
  const tasks = project.bootstrap_work_items || [];
  const workScope = { tenantSlug: project.tenant_slug || null, rootDir };
  const canonical =
    options.includeDependencyWaits === false ||
    isWorkerProjectContext() ||
    project.status === 'archived'
      ? undefined
      : readCanonicalWorkGraph(project.project_id, workScope);
  const workItems =
    canonical?.items ?? readCanonicalProjectWorkItems(project.project_id, workScope);
  const missions = projectMissions(project.project_id, rootDir).filter((mission) =>
    isMissionInProjectScope(mission, project)
  );
  const taskSessions = projectSessions(project.project_id, rootDir).filter((session) =>
    isInProjectScope(session, project)
  );
  const scope = projectScopeOf(project);
  const archivedMissions = isWorkerProjectContext()
    ? []
    : projectArchivedMissions(project.project_id, scope, rootDir);
  const visibleMissionIds = [
    ...missions.map((mission) => mission.mission_id),
    ...archivedMissions.map((mission) => mission.mission_id),
  ];
  // A worker sees only its own mission, so it sees only that mission's
  // artifacts — not project-wide records from sibling missions.
  const artifacts = projectArtifactRecords(project.project_id, scope, visibleMissionIds).filter(
    (record) =>
      !isWorkerProjectContext() ||
      Boolean(record.mission_id && visibleMissionIds.includes(record.mission_id))
  );
  const projectTrackIds = new Set(tracks.map((track) => track.track_id));
  const pipelineRefs = Array.isArray(project.pipeline_refs)
    ? project.pipeline_refs
    : Array.isArray(project.metadata?.pipeline_refs)
      ? project.metadata.pipeline_refs.filter((value): value is string => typeof value === 'string')
      : [];
  return {
    project,
    tracks,
    tasks,
    work_items: workItems,
    dependency_waits: canonical && projectDependencyWaits(project, workItems, canonical.graph),
    missions,
    archived_missions: archivedMissions,
    artifacts,
    task_sessions: taskSessions,
    operational_states: listProjectOperationalStates({
      projectId: project.project_id,
      tier: project.tier,
      tenantSlug: project.tenant_slug,
      rootDir,
    }).filter(
      (state) =>
        state.tier === project.tier &&
        (state.tenant_slug || 'shared') === (project.tenant_slug || 'shared')
    ),
    lineage: {
      project: { project_id: project.project_id, name: project.name, role: 'durable_context' },
      tracks: tracks.map((track) => ({
        track_id: track.track_id,
        name: track.name,
        status: track.status,
        role: 'planning_slice',
      })),
      tasks: projectLineageTasks(tasks, workItems, project.kickoff_task_session_id),
      missions: missions.map((mission) => ({
        mission_id: mission.mission_id,
        status: mission.status,
        ...(mission.relationships?.track?.track_id &&
        projectTrackIds.has(mission.relationships.track.track_id)
          ? { track_id: mission.relationships.track.track_id }
          : {}),
        role: 'governed_ownership',
      })),
      task_sessions: taskSessions.map((session) => ({
        session_id: session.session_id,
        status: session.status,
        role: 'resumable_execution_context',
      })),
      pipelines: sortedUnique(pipelineRefs).map((pipeline_id) => ({
        pipeline_id,
        role: 'replayable_execution_procedure',
      })),
      role_explanations: {
        project: 'Durable purpose, identity, service bindings, and long-lived context.',
        track: 'A planning and delivery slice inside a Project.',
        mission: 'Governed ownership and lifecycle boundary for work.',
        task: 'A bounded work item or requested unit of work.',
        task_session: 'A resumable execution context; it does not own the Task.',
        pipeline: 'A replayable execution procedure; it is not a parent container.',
      },
    },
  };
}

export function reconcileProjectOperationalState(
  projectId: string,
  options: { apply?: boolean; includeCrossScopeDiagnostics?: boolean; deferWorkRoot?: boolean } = {}
): ProjectReconciliationReport {
  const normalizedProjectId = normalizeId(projectId, 'project_id');
  assertWorkerProjectScope(normalizedProjectId);
  const project = loadProjectRecord(normalizedProjectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  assertWorkerProjectScope(project.project_id, project);
  const allMissions = projectMissions(project.project_id);
  const allTracks = listProjectTracksForProject(project.project_id);
  const allSessions = projectSessions(project.project_id);
  const projectStateQuery = {
    projectId: project.project_id,
    tier: project.tier,
    tenantSlug: project.tenant_slug,
  };
  const includeCrossScopeDiagnostics = options.includeCrossScopeDiagnostics === true;
  if (includeCrossScopeDiagnostics) {
    const persona = executionBaseRoleText();
    if (persona !== 'sovereign') {
      throw new Error(
        `[POLICY_VIOLATION] Cross-scope project reconciliation requires the sovereign persona (got ${persona || 'unset'}).`
      );
    }
    auditChain.record({
      agentId: persona,
      action: 'project.reconciliation',
      operation: 'diagnostic:cross_scope',
      result: 'allowed',
      metadata: {
        project_id: project.project_id,
        project_scope: `${project.tier}:${project.tenant_slug || 'shared'}`,
      },
    });
  }
  let allStateRecords = listProjectOperationalStates(projectStateQuery);
  if (includeCrossScopeDiagnostics) {
    const tenantSlugs = [
      ...new Set(
        [...listTenantProfileSlugs(), project.tenant_slug].filter((slug): slug is string =>
          Boolean(slug)
        )
      ),
    ];
    allStateRecords = [
      ...tenantSlugs.flatMap((tenantSlug) =>
        STORAGE_DATA_TIERS.flatMap((tier) =>
          listProjectOperationalStates({ projectId: project.project_id, tier, tenantSlug })
        )
      ),
      ...listProjectOperationalStates({
        projectId: project.project_id,
        tier: 'personal',
        tenantSlug: 'shared',
      }),
      ...listProjectOperationalStates({
        projectId: project.project_id,
        tier: 'public',
        tenantSlug: 'shared',
      }),
    ];
  }
  const scopedMissions = allMissions.filter((mission) => isMissionInProjectScope(mission, project));
  const scopedTracks = allTracks.filter((track) => isTrackInProjectScope(track, project));
  const scopedStateRecords = allStateRecords.filter((state) =>
    isOperationalStateInProjectScope(state, project)
  );
  const outOfScopeMissions = allMissions.filter(
    (mission) => !isMissionInProjectScope(mission, project)
  );
  const outOfScopeTracks = allTracks.filter((track) => !isTrackInProjectScope(track, project));
  const outOfScopeStateRecords = allStateRecords.filter(
    (state) => !isOperationalStateInProjectScope(state, project)
  );
  const outOfScopeSessions = allSessions.filter((session) => !isInProjectScope(session, project));
  const scopedSessions = allSessions.filter((session) => isInProjectScope(session, project));
  const membership = projectMissionMembership(scopedMissions);
  const phaseChanges = projectTrackMissionChanges(scopedTracks, membership.activeMissionIdsByTrack);
  const expected = {
    active_missions: membership.activeMissionIds,
    active_tracks: sortedUnique(
      scopedTracks
        .filter(
          (track) =>
            track.status === 'active' || membership.activeMissionIdsByTrack.has(track.track_id)
        )
        .map((track) => track.track_id)
    ),
    active_task_sessions: scopedSessions
      .filter((session) => ACTIVE_TASK_SESSION_STATUSES.has(session.status))
      .map((session) => session.session_id)
      .sort(),
  };
  const issues: ProjectReconciliationIssue[] = phaseChanges.map(({ issue }) => issue);
  if (outOfScopeMissions.length > 0) {
    issues.push({
      kind: 'out_of_scope_mission',
      scope: scopeKey(project.tier, project.tenant_slug),
      expected: [],
      actual: outOfScopeMissions.map((mission) => mission.mission_id).sort(),
    });
  }
  if (outOfScopeTracks.length > 0) {
    issues.push({
      kind: 'out_of_scope_track',
      scope: scopeKey(project.tier, project.tenant_slug),
      expected: [],
      actual: outOfScopeTracks.map((track) => track.track_id).sort(),
    });
  }
  if (outOfScopeStateRecords.length > 0) {
    issues.push({
      kind: 'out_of_scope_operational_state',
      scope: scopeKey(project.tier, project.tenant_slug),
      expected: [],
      actual: outOfScopeStateRecords
        .map((state) => `${state.tier}:${state.tenant_slug || 'shared'}`)
        .sort(),
    });
  }
  if (outOfScopeSessions.length > 0) {
    issues.push({
      kind: 'out_of_scope_task_session',
      scope: scopeKey(project.tier, project.tenant_slug),
      expected: [],
      actual: outOfScopeSessions.map((session) => session.session_id).sort(),
    });
  }
  if (!sameIds(project.active_missions, expected.active_missions)) {
    issues.push({
      kind: 'project_active_missions',
      expected: expected.active_missions,
      actual: sortedUnique(project.active_missions),
    });
  }
  if (!sameIds(project.active_tracks, expected.active_tracks)) {
    issues.push({
      kind: 'project_active_tracks',
      expected: expected.active_tracks,
      actual: sortedUnique(project.active_tracks),
    });
  }
  if (!sameIds(project.active_task_sessions, expected.active_task_sessions)) {
    issues.push({
      kind: 'project_active_task_sessions',
      expected: expected.active_task_sessions,
      actual: sortedUnique(project.active_task_sessions),
    });
  }

  const stateRecords = scopedStateRecords;
  const scopes = new Map<string, { tier: ProjectRecord['tier']; tenant?: string }>();
  for (const mission of scopedMissions) {
    const { tier, tenant } = projectMissionScope(mission);
    scopes.set(scopeKey(tier, tenant), { tier, tenant });
  }
  for (const session of allSessions) {
    if (!isInProjectScope(session, project)) continue;
    const { tier, tenant } = projectSessionScope(session, project);
    scopes.set(scopeKey(tier, tenant), { tier, tenant });
  }
  for (const track of scopedTracks.filter((item) => item.status === 'active')) {
    const tenant = track.tenant_slug || project.tenant_slug || 'shared';
    scopes.set(scopeKey(track.tier, tenant), { tier: track.tier, tenant });
  }
  for (const state of stateRecords) {
    scopes.set(scopeKey(state.tier, state.tenant_slug), {
      tier: state.tier,
      tenant: state.tenant_slug || 'shared',
    });
    const scoped = expectedForScope(project.project_id, state.tier, state.tenant_slug);
    if (!sameIds(state.active_mission_ids, scoped.missions)) {
      issues.push({
        kind: 'operational_state_missions',
        scope: scopeKey(state.tier, state.tenant_slug),
        expected: scoped.missions,
        actual: sortedUnique(state.active_mission_ids),
      });
    }
    if (!sameIds(state.active_track_ids, scoped.tracks)) {
      issues.push({
        kind: 'operational_state_tracks',
        scope: scopeKey(state.tier, state.tenant_slug),
        expected: scoped.tracks,
        actual: sortedUnique(state.active_track_ids),
      });
    }
    if (!sameIds(state.active_task_session_ids, scoped.sessions)) {
      issues.push({
        kind: 'operational_state_task_sessions',
        scope: scopeKey(state.tier, state.tenant_slug),
        expected: scoped.sessions,
        actual: sortedUnique(state.active_task_session_ids),
      });
    }
  }
  for (const scope of scopes.values()) {
    if (
      !stateRecords.some(
        (state) =>
          state.tier === scope.tier &&
          (state.tenant_slug || 'shared') === (scope.tenant || 'shared')
      )
    ) {
      issues.push({
        kind: 'missing_operational_state',
        scope: scopeKey(scope.tier, scope.tenant),
        expected: expectedForScope(project.project_id, scope.tier, scope.tenant).missions,
        actual: [],
      });
    }
  }

  const repairedPaths: string[] = [];
  if (options.apply && issues.length > 0) {
    const nextProject = {
      ...project,
      active_missions: expected.active_missions,
      active_tracks: expected.active_tracks,
      active_task_sessions: expected.active_task_sessions,
    };
    saveProjectRecord(nextProject);
    repairedPaths.push('project-registry');
    for (const { track, activeMissions } of phaseChanges)
      repairedPaths.push(saveProjectTrackRecord({ ...track, active_missions: activeMissions }));
    for (const scope of scopes.values()) {
      const scoped = expectedForScope(project.project_id, scope.tier, scope.tenant);
      const existing = listProjectOperationalStates(projectStateQuery).find(
        (state) =>
          state.tier === scope.tier &&
          (state.tenant_slug || 'shared') === (scope.tenant || 'shared')
      );
      const nextState: ProjectOperationalState = {
        ...(existing || {
          project_id: project.project_id,
          name: project.name,
          summary: project.summary,
          status: project.status,
          tier: scope.tier,
          // `shared` is the tenantless workspace partition, not a serialized
          // tenant — mirror syncProjectOperationalStateFromMission so the state
          // record stays schema-valid for shared-scope projects.
          tenant_slug: scope.tenant === 'shared' ? undefined : scope.tenant,
          source_refs: [],
          sources: [],
          distill_targets: [
            `knowledge/product/evolution/projects/${project.project_id}/project-state.md`,
          ],
          knowledge_refs: [],
        }),
        name: project.name,
        summary: project.summary,
        status: scoped.missions.length > 0 ? 'active' : project.status,
        tenant_slug:
          (existing?.tenant_slug ?? scope.tenant) === 'shared'
            ? undefined
            : (existing?.tenant_slug ?? scope.tenant),
        active_mission_ids: scoped.missions,
        active_track_ids: scoped.tracks,
        active_task_session_ids: scoped.sessions,
        updated_at: nowIso(),
      };
      repairedPaths.push(saveProjectOperationalState(nextState));
    }
    auditChain.record({
      agentId: executionAgentId('project_controller'),
      action: 'project.state_reconciled',
      operation: `reconcile:${project.project_id}`,
      result: 'completed',
      metadata: {
        project_id: project.project_id,
        issue_count: issues.length,
        repaired_paths: repairedPaths,
      },
    });
  }
  if (options.apply && !options.deferWorkRoot) reconcileProjectWorkHierarchy(project);
  return {
    project_id: project.project_id,
    status: options.apply && issues.length > 0 ? 'repaired' : issues.length > 0 ? 'drift' : 'clean',
    expected,
    issues,
    repaired_paths: repairedPaths,
  };
}

export async function reassignMissionToProject(input: {
  mission_id: string;
  project_id: string;
  project_path?: string;
  tier?: ProjectRecord['tier'];
  track_id?: string;
  track_name?: string;
  relationship_type?: 'belongs_to' | 'supports' | 'governs' | 'independent';
  note?: string;
  force?: boolean;
  dry_run?: boolean;
}): Promise<{
  mission_id: string;
  from_project_id?: string;
  to_project_id: string;
  dry_run: boolean;
}> {
  const missionId = normalizeId(input.mission_id, 'mission_id').toUpperCase();
  const state = loadState(missionId);
  if (!state) throw new Error(`Mission not found: ${missionId}`);
  const targetProjectId = normalizeId(input.project_id, 'project_id');
  const targetProject = loadProjectRecord(targetProjectId);
  if (!targetProject) throw new Error(`Project not found: ${targetProjectId}`);
  const oldProject = state.relationships?.project;
  const oldProjectId = oldProject?.project_id;
  if (!input.force && !['planned', 'paused', 'failed'].includes(state.status)) {
    throw new Error(
      `Mission must be paused before Project reassignment (current status: ${state.status})`
    );
  }
  const targetTrack = input.track_id ? loadProjectTrackRecord(input.track_id) : null;
  if (input.track_id && (!targetTrack || targetTrack.project_id !== targetProjectId)) {
    throw new Error(`Track ${input.track_id} does not belong to project ${targetProjectId}`);
  }
  const missionTenant = state.tenant_slug || state.tenant_id || 'shared';
  const targetTenant = targetProject.tenant_slug || 'shared';
  if (targetTrack) assertManagedProjectTrackScope(targetProject, targetTrack);
  if (state.tier !== targetProject.tier || missionTenant !== targetTenant) {
    throw new Error(
      `Mission scope (${state.tier}:${missionTenant}) must match target project scope (${targetProject.tier}:${targetTenant}); cross-tier or cross-tenant reassignment is denied.`
    );
  }
  // A project's organization is its owner's record. `start` copies it onto a
  // linked mission and refuses a mission that has none, so a link that left
  // the mission without it would strand the mission paused. Bind it here, and
  // refuse a mission that already belongs to a different organization.
  const targetOrganization = targetProject.organization_id;
  if (targetOrganization && state.organization_id && state.organization_id !== targetOrganization) {
    throw new Error(
      `Mission organization (${state.organization_id}) must match target project organization (${targetOrganization}); cross-organization reassignment is not supported`
    );
  }
  const bindOrganization = Boolean(targetOrganization && !state.organization_id);
  // `start` and `resume` verify the organization is configured for the tenant.
  // Refuse here, naming the cause, rather than leave the mission paused behind
  // an organization its tenant has no profile for.
  if (targetOrganization) {
    try {
      requireMissionScopeRegistration({
        tenantSlug: state.tenant_slug || state.tenant_id,
        organizationId: targetOrganization,
      });
    } catch (error) {
      throw new Error(
        `Target project ${targetProjectId} names organization '${targetOrganization}', which is not configured for tenant '${state.tenant_slug || state.tenant_id || 'shared'}'; ` +
          `the mission would no longer start | next: configure the organization profile or correct the project's organization_id before reassigning` +
          ` (${error instanceof Error ? error.message : String(error)})`
      );
    }
  }
  const targetPath = input.project_path || (await resolveLinkedProjectRoot(targetProject));
  if (!targetPath) throw new Error(`Target project has no project root path: ${targetProjectId}`);
  const targetLedger = resolveProjectLedgerPath(targetPath);
  const targetGuard = validateWritePermission(targetLedger);
  if (!input.dry_run && !targetGuard.allowed)
    throw new Error(`Target project path is not writable: ${targetGuard.reason || targetPath}`);
  if (oldProject?.project_path && !input.dry_run) {
    const oldGuard = validateWritePermission(resolveProjectLedgerPath(oldProject.project_path));
    if (!oldGuard.allowed)
      throw new Error(
        `Source project path is not writable: ${oldGuard.reason || oldProject.project_path}`
      );
  }
  if (input.dry_run)
    return {
      mission_id: missionId,
      from_project_id: oldProjectId,
      to_project_id: targetProjectId,
      dry_run: true,
    };

  const { track: _previousTrack, ...relationshipsWithoutTrack } = state.relationships || {};
  const inheritedTraceabilityRefs =
    oldProjectId === targetProjectId
      ? (oldProject?.traceability_refs || []).filter(
          (ref) => ref !== `previous_project:${targetProjectId}`
        )
      : oldProject?.traceability_refs || [];
  const nextState: MissionState = {
    ...state,
    ...(bindOrganization ? { organization_id: targetOrganization } : {}),
    relationships: {
      ...relationshipsWithoutTrack,
      project: {
        relationship_type: input.relationship_type || 'belongs_to',
        project_id: targetProjectId,
        project_path: targetPath,
        affected_artifacts: oldProject?.affected_artifacts || [],
        gate_impact: oldProject?.gate_impact || 'informational',
        traceability_refs: [
          ...inheritedTraceabilityRefs,
          ...(oldProjectId && oldProjectId !== targetProjectId
            ? [`previous_project:${oldProjectId}`]
            : []),
        ],
        note: input.note || `Mission reassigned to ${targetProjectId}`,
      },
      ...(input.track_id
        ? {
            track: {
              relationship_type: 'belongs_to' as const,
              track_id: input.track_id,
              track_name: input.track_name || targetTrack?.name,
              track_type: targetTrack?.track_type,
              lifecycle_model: targetTrack?.lifecycle_model,
              traceability_refs: [],
              note: input.note,
            },
          }
        : {}),
    },
    history: [
      ...(state.history || []),
      {
        ts: nowIso(),
        event: 'PROJECT_REASSIGNED',
        from: oldProjectId || 'independent',
        to: targetProjectId,
        note:
          (input.note || `Mission reassigned to ${targetProjectId}`) +
          (bindOrganization ? ` (organization ${targetOrganization} bound from the project)` : ''),
      },
    ],
  };
  await saveState(missionId, nextState);

  if (oldProjectId && oldProjectId !== targetProjectId && oldProject?.project_path) {
    removeMissionFromProjectLedger(oldProject.project_path, missionId);
    const oldRecord = loadProjectRecord(oldProjectId);
    if (oldRecord) {
      saveProjectRecord({
        ...oldRecord,
        active_missions: sortedUnique(oldRecord.active_missions).filter((id) => id !== missionId),
      });
    }
    safeUnlinkSync(
      projectOperationalMissionLinkPath(
        oldProjectId,
        state.tier,
        state.tenant_slug || state.tenant_id || 'shared',
        missionId
      )
    );
    reconcileProjectOperationalState(oldProjectId, { apply: true });
  }
  saveProjectRecord({
    ...targetProject,
    active_missions: sortedUnique([...(targetProject.active_missions || []), missionId]),
    active_tracks: sortedUnique([
      ...(targetProject.active_tracks || []),
      ...(input.track_id ? [input.track_id] : []),
    ]),
  });
  await syncProjectLedger(missionId, pathResolver.rootDir());
  reconcileProjectOperationalState(targetProjectId, { apply: true });
  auditChain.record({
    agentId: executionAgentId('project_controller'),
    action: 'mission.project_reassigned',
    operation: `reassign:${missionId}`,
    result: 'completed',
    metadata: {
      mission_id: missionId,
      from_project_id: oldProjectId,
      to_project_id: targetProjectId,
      track_id: input.track_id,
    },
  });
  return {
    mission_id: missionId,
    from_project_id: oldProjectId,
    to_project_id: targetProjectId,
    dry_run: false,
  };
}

export function bootstrapManagedProject(input: ProjectBootstrapInput): ProjectBootstrapResult {
  return withEntityLifecycleLock(() => bootstrapManagedProjectUnderLock(input));
}

function bootstrapManagedProjectUnderLock(input: ProjectBootstrapInput): ProjectBootstrapResult {
  assertProjectLifecycleOwner();
  const projectId = normalizeId(input.project_id, 'project_id');
  const rootDir = input.rootDir || pathResolver.rootDir();
  if (loadProjectRecord(projectId, { rootDir }))
    throw new Error(`Project already exists: ${projectId}`);
  const previousOrganizationState = input.organization_id
    ? loadOrganizationOperationalState(input.organization_id, {
        tier: input.tier,
        tenantSlug: input.tenant_slug,
        rootDir,
      })
    : null;
  const candidateProjectOsPath = pathResolver.projectOsDir(
    projectId,
    input.tier,
    input.tenant_slug,
    rootDir
  );
  const projectOsExisted = safeExistsSync(candidateProjectOsPath);
  let projectOsPath: string | undefined;
  let kickoffId: string | undefined;
  let kickoffExisted = false;
  let missionSeedIds: string[] = [];
  const existingSeedPaths = new Set<string>();
  const projectStatePath = projectOperationalStatePath(
    projectId,
    input.tier,
    input.tenant_slug,
    rootDir
  );
  const projectStateExisted = safeExistsSync(projectStatePath);
  let committedResult: ProjectBootstrapResult | undefined;
  let commitCallbackStarted = false;
  let commitCompleted = false;
  let projectPublished = false;
  try {
    projectOsPath = ensureProjectOsScaffold(
      projectId,
      input.name,
      input.tier,
      input.tenant_slug,
      rootDir
    );
    const workItems = buildProjectBootstrapWorkItems({
      projectId,
      projectName: input.name,
      utterance: input.utterance,
    });
    const kickoffWork = workItems.find((item) => item.kind === 'task_session');
    if (!kickoffWork)
      throw new Error('Project bootstrap requires a kickoff task session work item');
    kickoffId = `TSK-${kickoffWork.work_id.replace(/^WRK-/, '')}`;
    kickoffExisted = safeExistsSync(taskSessionPath(kickoffId, rootDir));
    if (loadTaskSession(kickoffId, { rootDir }))
      throw new Error(`Kickoff task session already exists: ${kickoffId}`);
    const kickoff = createTaskSession({
      sessionId: kickoffId,
      surface: 'project-controller',
      taskType: 'analysis',
      status: 'collecting_requirements',
      mode: 'interactive',
      intentId: 'bootstrap-project',
      shape: 'project_bootstrap',
      goal: { summary: kickoffWork.title, success_condition: kickoffWork.summary },
      projectContext: {
        project_id: projectId,
        project_name: input.name,
        ...(input.track_id ? { track_id: input.track_id } : {}),
        ...(input.track_name ? { track_name: input.track_name } : {}),
        ...(input.tenant_slug ? { tenant_slug: input.tenant_slug } : {}),
        tier: input.tier,
        ...(input.primary_locale ? { locale: input.primary_locale } : {}),
        ...(input.service_bindings ? { service_bindings: input.service_bindings } : {}),
      },
      requirements: { missing: ['project_brief'], collected: {} },
      payload: {
        bootstrap_kind: 'project_bootstrap',
        bootstrap_work_ids: workItems.map((item) => item.work_id),
      },
    });
    saveTaskSession(kickoff, { rootDir });
    missionSeedIds = workItems
      .filter((item) => item.kind === 'mission_seed')
      .map((item) => `MSD-${item.work_id.replace(/^WRK-/, '')}`);
    for (const seedId of missionSeedIds) {
      const seedPath = missionSeedRecordPath(seedId, rootDir);
      if (safeExistsSync(seedPath)) existingSeedPaths.add(seedPath);
    }
    const project = createManagedProjectInternal(
      {
        ...input,
        rootDir,
        status: input.status || 'active',
        metadata: { ...(input.metadata || {}), created_from: 'project-management-facade' },
      },
      true
    );
    projectPublished = true;
    const nextProject: ProjectRecord = {
      ...project,
      ...(input.track_id
        ? { default_track_id: input.track_id, active_tracks: [input.track_id] }
        : {}),
      ...(input.service_bindings ? { service_bindings: input.service_bindings } : {}),
      ...(input.pipeline_refs ? { pipeline_refs: sortedUnique(input.pipeline_refs) } : {}),
      project_os_path: projectOsPath,
      active_missions: [],
      active_task_sessions: [kickoff.session_id],
      bootstrap_work_items: workItems,
      kickoff_task_session_id: kickoff.session_id,
      proposed_mission_ids: missionSeedIds,
    };
    saveProjectRecord(nextProject, { rootDir });
    const now = nowIso();
    for (const item of workItems.filter((candidate) => candidate.kind === 'mission_seed')) {
      const seedId = `MSD-${item.work_id.replace(/^WRK-/, '')}`;
      saveMissionSeedRecord(
        {
          seed_id: seedId,
          project_id: projectId,
          ...(input.track_id ? { track_id: input.track_id } : {}),
          ...(input.track_name ? { track_name: input.track_name } : {}),
          source_task_session_id: kickoff.session_id,
          source_work_id: item.work_id,
          title: item.title,
          summary: item.summary,
          status: 'ready',
          specialist_id: item.specialist_id,
          ...(item.outcome_id ? { outcome_id: item.outcome_id } : {}),
          mission_type_hint: 'general',
          ...(input.primary_locale ? { locale: input.primary_locale } : {}),
          created_at: now,
          updated_at: now,
          metadata: { bootstrap_source: 'project-management-facade' },
        },
        { rootDir }
      );
    }
    saveProjectOperationalState(
      {
        project_id: projectId,
        name: nextProject.name,
        summary: nextProject.summary,
        status: nextProject.status,
        tier: nextProject.tier,
        // EG-14: the state file is partitioned by tier AND tenant. Omitting the
        // slug made saveProjectOperationalState fall back to `shared`, so a
        // confidential project's state landed in the shared partition — outside
        // the tenant boundary that was supposed to contain it, and invisible to
        // any tenant-scoped query.
        ...(nextProject.tenant_slug ? { tenant_slug: nextProject.tenant_slug } : {}),
        ...(input.project_path ? { project_path: input.project_path } : {}),
        active_track_ids: input.track_id ? [input.track_id] : [],
        active_mission_ids: [],
        active_task_session_ids: [kickoff.session_id],
        source_refs: [`project:${projectId}`, `task_session:${kickoff.session_id}`],
        sources: [
          {
            kind: 'task_session',
            ref: `task_session:${kickoff.session_id}`,
            summary: kickoffWork.title,
            captured_at: now,
          },
        ],
        distill_targets: [`knowledge/product/evolution/projects/${projectId}/project-state.md`],
        knowledge_refs: [],
        updated_at: now,
      },
      { rootDir }
    );
    const result = {
      project: nextProject,
      kickoff_task_session: kickoff,
      mission_seed_ids: missionSeedIds,
      work_items: workItems,
    };
    committedResult = result;
    if (input.onCommit) {
      commitCallbackStarted = true;
      input.onCommit(result);
    }
    commitCompleted = true;
    reconcileProjectWorkHierarchy(nextProject, rootDir);
    auditChain.record({
      agentId: executionAgentId('project_controller'),
      action: 'project.created',
      operation: `create:${projectId}`,
      result: 'completed',
      metadata: {
        project_id: projectId,
        tier: project.tier,
        ...(project.organization_id ? { organization_id: project.organization_id } : {}),
      },
    });
    auditChain.record({
      agentId: executionAgentId('project_controller'),
      action: 'project.bootstrap_created',
      operation: `bootstrap:${projectId}`,
      result: 'completed',
      metadata: {
        project_id: projectId,
        kickoff_task_session_id: kickoff.session_id,
        mission_seed_ids: missionSeedIds,
      },
    });
    return result;
  } catch (error) {
    if (projectPublished) safeUnlinkSync(projectRecordPath(projectId, rootDir));
    if (kickoffId && !kickoffExisted) safeUnlinkSync(taskSessionPath(kickoffId, rootDir));
    for (const seedId of missionSeedIds) {
      const seedPath = missionSeedRecordPath(seedId, rootDir);
      if (!existingSeedPaths.has(seedPath)) safeUnlinkSync(seedPath);
    }
    if (!projectStateExisted) safeUnlinkSync(projectStatePath);
    if (projectOsPath && !projectOsExisted)
      safeRmSync(projectOsPath, { recursive: true, force: true });
    if (
      previousOrganizationState &&
      (projectPublished || !safeExistsSync(projectRecordPath(projectId, rootDir)))
    ) {
      saveOrganizationOperationalState(previousOrganizationState, { rootDir });
    }
    if (commitCallbackStarted || commitCompleted) {
      try {
        if (committedResult) input.onRollback?.(committedResult, error);
      } catch {
        // Preserve the original bootstrap failure after best-effort commit compensation.
      }
    }
    try {
      auditChain.record({
        agentId: executionAgentId('project_controller'),
        action: 'project.bootstrap_rollback',
        operation: `rollback:${projectId}`,
        result: 'completed',
        metadata: { project_id: projectId, reason: String(error) },
      });
    } catch {
      // Audit failure must not hide the original bootstrap failure.
    }
    throw error;
  }
}

export function listManagedProjects(rootDir = pathResolver.rootDir()): ProjectManagementView[] {
  if (isWorkerProjectContext()) {
    const projectId = workerProjectScopeId();
    if (!projectId) {
      throw new Error('[PROJECT_SCOPE_MISSING] worker project list requires KYBERION_PROJECT_ID.');
    }
    return loadProjectRecord(projectId, { rootDir })
      ? [getProjectManagementView(projectId, rootDir)]
      : [];
  }
  return listProjectRecords(rootDir).map((project) =>
    getProjectManagementView(project.project_id, rootDir)
  );
}
