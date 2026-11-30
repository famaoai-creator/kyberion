import * as artifactOwnership from '../workforce/artifact-registry.js';
import { mintScopeEnvelope, withScopeEnvelope } from '../scope-envelope.js';
import { projectPhaseWorkItemId } from '../workforce/work-item-hierarchy.js';
import { readCanonicalWorkGraph } from '../workforce/work-graph-projection.js';
import { acceptInboxEntryWithHumanReceipt } from '../task/deliverable-inbox.js';
import { physicalScopedPath } from '../storage/physical-namespace.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import {
  safeReadFile,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
  safeRmdirSync,
  safeRmSync,
  safeUnlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import { createTaskSession, saveTaskSession } from '../task/task-session.js';
import {
  bootstrapManagedProject,
  createManagedProjectTrack,
  createManagedProject,
  previewManagedProjectCreation,
  ensureProjectOsScaffold,
  getProjectManagementView,
  listManagedProjects,
  loadProjectOperatingSystemArtifactMap,
  reconcileProjectOperationalState,
  archiveManagedProject,
  restoreManagedProject,
  submitProjectDeliverable,
  updateManagedProject,
  updateManagedProjectTrack,
} from './project-management.js';
import {
  loadProjectRecord,
  projectRecordPath,
  saveProjectRecord,
  type ProjectRecord,
} from './project-registry.js';
import { saveProjectOperationalState } from './project-operational-state-registry.js';
import { loadProjectTrackRecord, saveProjectTrackRecord } from './project-track-registry.js';
import { saveState } from '../mission/mission-state.js';
import { withExecutionContextAsync } from '../authority.js';
import { auditChain } from '../governance/audit-chain.js';
import * as organizationOperatingModel from '../organization/organization-operating-model.js';
import type { MissionState } from '../mission/mission-types.js';
import { removeMissionFixture } from '../testing/mission-fixture.js';
import {
  clearWorkCoordinationNamespace,
  clearWorkCoordinationStore,
  createWorkItem,
  claimWorkItem,
  renewWorkItemLease,
  handoffWorkItem,
  releaseWorkItem,
  updateWorkItem,
  getWorkItem,
  setWorkCoordinationNamespace,
} from '../workforce/work-coordination.js';

const PROJECT_ID = 'PRJ-PMC-TEST-001';
const TRACK_PROJECT_ID = 'PRJ-PMC-TRACK';
const BOOTSTRAP_PROJECT_ID = 'PRJ-PMC-TEST-BOOT';
const CALLBACK_ROOT = pathResolver.sharedTmp('project-management-callback-test');
const PERSISTED_SCOPE_ENV_PATH = pathResolver.sharedTmp('project-management-worker-scope.env');
const ORIGINAL_PERSONA = process.env.KYBERION_BASE_ROLE;
const ORIGINAL_ROLE = process.env.MISSION_ROLE;
const ORIGINAL_TENANT = process.env.KYBERION_TENANT;
const ORIGINAL_PROJECT_ID = process.env.KYBERION_PROJECT_ID;
const ORIGINAL_MISSION_ID = process.env.MISSION_ID;
const ORIGINAL_SCOPE_ENV_PATH = process.env.KYBERION_SCOPE_ENV_PATH;

function cleanupJsonFiles(directory: string, prefix: string): void {
  if (!safeExistsSync(directory)) return;
  for (const entry of safeReaddir(directory)) {
    if (entry.startsWith(prefix) && entry.endsWith('.json')) safeRmSync(`${directory}/${entry}`);
  }
}

function cleanup(): void {
  const lifecycleWorkspace = pathResolver.projectWorkspaceDir(
    PROJECT_ID,
    'confidential',
    'tenant-pmc-test'
  );
  safeRmSync(lifecycleWorkspace, { recursive: true, force: true });
  const tenantWorkspace = path.dirname(lifecycleWorkspace);
  if (safeExistsSync(tenantWorkspace) && safeReaddir(tenantWorkspace).length === 0)
    safeRmdirSync(tenantWorkspace);
  safeRmSync(PERSISTED_SCOPE_ENV_PATH, { force: true });
  cleanupJsonFiles(pathResolver.shared('runtime/projects'), 'PRJ-PMC-');
  cleanupJsonFiles(pathResolver.shared('runtime/project-tracks'), 'TRK-PMC-');
  cleanupJsonFiles(pathResolver.shared('runtime/task-sessions'), 'TSK-PMC-TEST-');
  cleanupJsonFiles(pathResolver.shared('runtime/mission-seeds'), 'MSD-PMC-TEST-');
  safeRmSync(CALLBACK_ROOT, { recursive: true, force: true });
  const foreignMissionPath = pathResolver.missionDir('MSN-PMC-FOREIGN', 'confidential');
  if (safeExistsSync(foreignMissionPath))
    safeRmSync(foreignMissionPath, { recursive: true, force: true });
  safeRmSync(
    pathResolver.tenantMissionDir('MSN-PMC-LIFECYCLE', 'tenant-pmc-test', 'confidential'),
    { recursive: true, force: true }
  );
  const workerMissionPath = pathResolver.tenantMissionDir(
    'MSN-PMC-WORKER-SCOPE',
    'tenant-pmc-test',
    'confidential'
  );
  if (safeExistsSync(workerMissionPath))
    safeRmSync(workerMissionPath, { recursive: true, force: true });
  const persistedWorkerMissionPath = pathResolver.tenantMissionDir(
    'MSN-PMC-PERSISTED-WORKER',
    'tenant-pmc-test',
    'confidential'
  );
  if (safeExistsSync(persistedWorkerMissionPath))
    safeRmSync(persistedWorkerMissionPath, { recursive: true, force: true });
  for (const tenant of ['tenant-pmc-test', 'other-tenant']) {
    const tenantMissionPath = pathResolver.tenantMissionDir(
      'MSN-PMC-FOREIGN',
      tenant,
      'confidential'
    );
    if (safeExistsSync(tenantMissionPath)) {
      const previousTenant = process.env.KYBERION_TENANT;
      process.env.KYBERION_TENANT = tenant;
      safeRmSync(tenantMissionPath, { recursive: true, force: true });
      if (previousTenant === undefined) delete process.env.KYBERION_TENANT;
      else process.env.KYBERION_TENANT = previousTenant;
    }
  }
  for (const tier of ['personal', 'confidential'] as const) {
    removeMissionFixture({ missionId: 'MSN-PMC-TIER-COLLISION', tier });
  }
  const workspace = pathResolver.projectWorkspaceDir(
    BOOTSTRAP_PROJECT_ID,
    'confidential',
    'tenant-pmc-test'
  );
  if (safeExistsSync(workspace)) safeRmSync(workspace);
  const sharedWorkspace = pathResolver.projectWorkspaceDir(
    BOOTSTRAP_PROJECT_ID,
    'confidential',
    'shared'
  );
  if (safeExistsSync(sharedWorkspace)) safeRmSync(sharedWorkspace);

  const trackProjectWorkspace = pathResolver.projectWorkspaceDir(
    TRACK_PROJECT_ID,
    'confidential',
    'tenant-pmc-test'
  );
  if (safeExistsSync(trackProjectWorkspace)) {
    safeRmSync(trackProjectWorkspace, { recursive: true, force: true });
  }
  const sharedProjectWorkspace = pathResolver.projectWorkspaceDir(
    'PRJ-PMC-SHARED',
    'public',
    'shared'
  );
  if (safeExistsSync(sharedProjectWorkspace)) {
    safeRmSync(sharedProjectWorkspace, { recursive: true, force: true });
  }
}

describe('project-management facade', () => {
  function lifecycleProject() {
    return createManagedProject({
      project_id: PROJECT_ID,
      name: 'Lifecycle',
      summary: 'Lifecycle fixture',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
  }
  beforeEach(() => {
    setWorkCoordinationNamespace('project-management-facade-test');
    clearWorkCoordinationStore();
    process.env.KYBERION_BASE_ROLE = 'sovereign';
    process.env.MISSION_ROLE = 'sovereign';
    process.env.KYBERION_TENANT = 'tenant-pmc-test';
    cleanup();
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.KYBERION_BASE_ROLE = 'sovereign';
    process.env.MISSION_ROLE = 'sovereign';
    process.env.KYBERION_TENANT = 'tenant-pmc-test';
    clearWorkCoordinationStore();
    clearWorkCoordinationNamespace();
    cleanup();
    process.env.KYBERION_BASE_ROLE = ORIGINAL_PERSONA;
    process.env.MISSION_ROLE = ORIGINAL_ROLE;
    if (ORIGINAL_TENANT === undefined) delete process.env.KYBERION_TENANT;
    else process.env.KYBERION_TENANT = ORIGINAL_TENANT;
    if (ORIGINAL_PROJECT_ID === undefined) delete process.env.KYBERION_PROJECT_ID;
    else process.env.KYBERION_PROJECT_ID = ORIGINAL_PROJECT_ID;
    if (ORIGINAL_MISSION_ID === undefined) delete process.env.MISSION_ID;
    else process.env.MISSION_ID = ORIGINAL_MISSION_ID;
    if (ORIGINAL_SCOPE_ENV_PATH === undefined) delete process.env.KYBERION_SCOPE_ENV_PATH;
    else process.env.KYBERION_SCOPE_ENV_PATH = ORIGINAL_SCOPE_ENV_PATH;
  });

  it('previews and persists initial Deliverables through the governed create facade', () => {
    const deliverables: NonNullable<ProjectRecord['deliverables']> = [
      {
        deliverable_id: 'DEL-INITIAL',
        accepting_actor_id: 'user:owner',
        outcome: {
          outcome_id: 'OUT-INITIAL',
          requested_result: 'Deliver report',
          deliverable_kind: 'report',
          success_criteria: ['Report complete'],
          evidence_required: true,
          expected_artifacts: [],
          verification_method: 'human_acceptance',
        },
      },
    ];
    const projectId = `PRJ-DELIVERABLE-CREATE-${randomUUID().toUpperCase()}`;
    const input = {
      project_id: projectId,
      name: 'Preview',
      summary: 'Test preview',
      tier: 'confidential' as const,
      tenant_slug: 'tenant-pmc-test',
      organization_id: 'ORG-PMC-DELIVERABLE',
      deliverables,
    };
    expect(() =>
      previewManagedProjectCreation({
        ...input,
        deliverables: [...deliverables, ...deliverables],
      })
    ).toThrow('Duplicate project deliverable ID.');
    expect(() =>
      previewManagedProjectCreation({
        ...input,
        deliverables: [{ ...deliverables[0]!, accepting_actor_id: ' user:owner ' }],
      })
    ).toThrow('exact nonblank accepting actor ID');
    expect(previewManagedProjectCreation(input)).toMatchObject({
      project_id: projectId,
      deliverables,
    });
    expect(loadProjectRecord(projectId)).toBeNull();
    try {
      createManagedProject(input);
      expect(loadProjectRecord(projectId)?.deliverables).toEqual(deliverables);
      expect(() => previewManagedProjectCreation(input)).toThrow('Project already exists');
    } finally {
      safeRmSync(projectRecordPath(projectId), { force: true });
    }
  });

  it('uses the same archive guard for dedicated and generic updates', () => {
    lifecycleProject();
    createManagedProjectTrack({
      project_id: PROJECT_ID,
      track_id: 'TRK-PMC-LIFECYCLE',
      name: 'Track',
      summary: 'Delivery',
    });
    expect(() => archiveManagedProject(PROJECT_ID)).toThrow(
      'Complete or archive project tracks first'
    );
    expect(() =>
      updateManagedProject(PROJECT_ID, { status: 'archived', name: 'Rejected' })
    ).toThrow('Complete or archive project tracks first');
    expect(loadProjectRecord(PROJECT_ID)?.name).toBe('Lifecycle');
  });

  it('edits archived metadata and restores explicitly with synchronized state', () => {
    lifecycleProject();
    saveProjectOperationalState({
      project_id: PROJECT_ID,
      name: 'Lifecycle',
      summary: 'Lifecycle fixture',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    archiveManagedProject(PROJECT_ID);
    expect(updateManagedProject(PROJECT_ID, { metadata: { note: 'Retained' } }).status).toBe(
      'archived'
    );
    expect(() => updateManagedProject(PROJECT_ID, { status: 'active' })).toThrow(
      'explicit lifecycle operation'
    );
    expect(restoreManagedProject(PROJECT_ID).status).toBe('active');
    const view = getProjectManagementView(PROJECT_ID);
    expect(view.project.metadata?.note).toBe('Retained');
    expect(view.operational_states.every((state) => state.status === 'active')).toBe(true);
    expect(() => restoreManagedProject(PROJECT_ID)).toThrow('not archived');
  });

  it('keeps live task sessions reachable through project and track lifecycle guards', () => {
    lifecycleProject();
    const trackId = 'TRK-PMC-LIFECYCLE';
    createManagedProjectTrack({
      project_id: PROJECT_ID,
      track_id: trackId,
      name: 'Track',
      summary: 'Delivery',
    });
    saveTaskSession(
      createTaskSession({
        sessionId: 'TSK-PMC-TEST-LIFECYCLE',
        surface: 'project-controller',
        taskType: 'analysis',
        status: 'paused',
        goal: { summary: 'Paused delivery', success_condition: 'Delivery resumed' },
        projectContext: {
          project_id: PROJECT_ID,
          track_id: trackId,
          tenant_slug: 'tenant-pmc-test',
          tier: 'confidential',
        },
      })
    );
    expect(() => archiveManagedProject(PROJECT_ID)).toThrow('active task sessions');
    expect(() => updateManagedProject(PROJECT_ID, { status: 'archived' })).toThrow(
      'active task sessions'
    );
    expect(() => updateManagedProjectTrack(trackId, { status: 'completed' })).toThrow(
      'active task sessions'
    );
    expect(loadProjectRecord(PROJECT_ID)?.status).toBe('active');
  });

  it('blocks both archive paths with a live mission and denies worker lifecycle writes', async () => {
    lifecycleProject();
    const mission: MissionState = {
      mission_id: 'MSN-PMC-LIFECYCLE',
      mission_type: 'development',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
      execution_mode: 'local',
      priority: 1,
      org_role: 'worker',
      confidence_score: 1,
      relationships: { project: { project_id: PROJECT_ID } },
      git: {
        branch: 'mission/lifecycle',
        start_commit: 'fixture',
        latest_commit: 'fixture',
        checkpoints: [],
      },
      history: [],
    };
    await saveState(mission.mission_id, mission);
    expect(() => archiveManagedProject(PROJECT_ID)).toThrow('active missions');
    expect(() => updateManagedProject(PROJECT_ID, { status: 'archived' })).toThrow(
      'active missions'
    );
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.MISSION_ROLE = 'worker';
    process.env.KYBERION_PROJECT_ID = PROJECT_ID;
    process.env.MISSION_ID = mission.mission_id;
    expect(() => updateManagedProject(PROJECT_ID, { status: 'archived' })).toThrow('mission owner');
    expect(() =>
      createManagedProjectTrack({
        project_id: PROJECT_ID,
        track_id: 'TRK-PMC-LIFECYCLE',
        name: 'Denied',
        summary: 'Denied',
      })
    ).toThrow('mission owner');
    expect(() =>
      createManagedProject({
        project_id: 'PRJ-PMC-WORKER-CREATE',
        name: 'Denied',
        summary: 'Denied',
        tier: 'confidential',
        tenant_slug: 'tenant-pmc-test',
      })
    ).toThrow('mission owner');
    expect(() =>
      bootstrapManagedProject({
        project_id: 'PRJ-PMC-WORKER-BOOTSTRAP',
        name: 'Denied',
        summary: 'Denied',
        tier: 'confidential',
        tenant_slug: 'tenant-pmc-test',
      })
    ).toThrow('mission owner');
  });

  it('rolls back project and operational state if lifecycle audit fails', () => {
    lifecycleProject();
    saveProjectOperationalState({
      project_id: PROJECT_ID,
      name: 'Lifecycle',
      summary: 'Lifecycle fixture',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const failAudit = vi.spyOn(auditChain, 'record').mockImplementation(() => {
      throw new Error('audit unavailable');
    });
    try {
      expect(() => archiveManagedProject(PROJECT_ID)).toThrow('audit unavailable');
      expect(loadProjectRecord(PROJECT_ID)?.status).toBe('active');
      expect(
        getProjectManagementView(PROJECT_ID).operational_states.every(
          (state) => state.status === 'active'
        )
      ).toBe(true);
    } finally {
      failAudit.mockRestore();
    }
  });

  it('requires an active scoped organization before restoring its project', () => {
    const project = lifecycleProject();
    saveProjectRecord({ ...project, organization_id: 'ORG-PMC-TEST', status: 'archived' });
    const organization = vi
      .spyOn(organizationOperatingModel, 'loadOrganizationOperationalState')
      .mockReturnValue({ status: 'paused' } as never);
    try {
      expect(() => restoreManagedProject(PROJECT_ID)).toThrow('Activate organization');
      expect(organization).toHaveBeenCalledWith('ORG-PMC-TEST', {
        tier: 'confidential',
        tenantSlug: 'tenant-pmc-test',
      });
      expect(loadProjectRecord(PROJECT_ID)?.status).toBe('archived');
    } finally {
      organization.mockRestore();
    }
  });

  it('reports a scoped dependency wait without including receipt contents', () => {
    const project = lifecycleProject();
    const context = { project_id: project.project_id, tenant_slug: project.tenant_slug };
    const predecessor = createWorkItem({
      title: 'Prepare',
      description: 'Prepare',
      projectId: project.project_id,
      context,
      status: 'done',
    });
    const successor = createWorkItem({
      title: 'Deliver',
      description: 'Deliver',
      projectId: project.project_id,
      context,
      dependsOn: [{ predecessor_item_id: predecessor.item_id, condition: 'accepted' }],
    });
    createWorkItem({
      title: 'Previously delivered',
      description: 'Historical delivery',
      projectId: project.project_id,
      context,
      status: 'done',
      dependsOn: [{ predecessor_item_id: predecessor.item_id, condition: 'accepted' }],
    });
    createWorkItem({
      title: 'Archived work',
      description: 'Historical work with a missing dependency',
      projectId: project.project_id,
      context,
      status: 'archived',
      dependsOn: [{ predecessor_item_id: 'WI-HISTORICAL', condition: 'accepted' }],
    });
    expect(getProjectManagementView(project.project_id).dependency_waits).toEqual([
      {
        item_id: successor.item_id,
        predecessor_item_id: predecessor.item_id,
        title: 'Deliver',
        predecessor_title: 'Prepare',
        reason: 'acceptance_missing',
      },
    ]);
    const lineageOnly = getProjectManagementView(project.project_id, undefined, {
      includeDependencyWaits: false,
    });
    expect(lineageOnly.dependency_waits).toBeUndefined();
    expect(lineageOnly.work_items.map((item) => item.item_id)).toContain(successor.item_id);
  });

  it('reports an unavailable predecessor by its declared ID without a title', () => {
    const project = lifecycleProject();
    const item = createWorkItem({
      title: 'Deliver',
      description: 'Deliver',
      projectId: project.project_id,
      context: { project_id: project.project_id, tenant_slug: project.tenant_slug },
      dependsOn: [{ predecessor_item_id: 'WI-NOT-REGISTERED', condition: 'accepted' }],
    });
    expect(getProjectManagementView(project.project_id).dependency_waits).toContainEqual({
      item_id: item.item_id,
      title: 'Deliver',
      predecessor_item_id: 'WI-NOT-REGISTERED',
      reason: 'predecessor_unavailable',
    });
  });

  it('uses the runtime-bound member rather than a claim-supplied member ID', () => {
    const project = lifecycleProject();
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
    saveProjectRecord({
      ...project,
      plan: {
        start_date: '2026-11-01',
        end_date: '2026-11-30',
        milestones: [],
        budget: { currency: 'JPY', amount_minor: 100 },
        resources: { member_ids: ['owner'], nhi_ids: [], max_parallel: 1 },
      },
    });
    const item = createWorkItem({
      title: 'Run owned work',
      description: 'Run owned work',
      projectId: project.project_id,
      context: { project_id: project.project_id, tenant_slug: project.tenant_slug },
    });
    const claim = () =>
      claimWorkItem({
        itemId: item.item_id,
        actorPeerId: 'user:owner',
        actorUserId: 'owner',
        purpose: 'execute',
      });
    expect(claim).toThrow(/outside the Project resource plan/);
    const envelope = mintScopeEnvelope({
      identity: {
        tier: 'confidential',
        tenant_slug: project.tenant_slug,
        session_id: 'SESSION-ROSTER',
        viewer_principal: 'user:owner',
      },
      policy: { purpose: 'Project member execution' },
    });
    const wrong = {
      ...envelope,
      identity: { ...envelope.identity, viewer_principal: 'user:other' },
    };
    expect(() => withScopeEnvelope(wrong, claim)).toThrow(/outside the Project resource plan/);
    const held = withScopeEnvelope(envelope, claim);
    expect(held.item.status).toBe('in_progress');
    expect(() =>
      withScopeEnvelope(envelope, () =>
        handoffWorkItem({
          itemId: item.item_id,
          fromLeaseId: held.lease.lease_id,
          fromPeerId: 'user:owner',
          toPeerId: 'user:other',
          purpose: 'execute',
        })
      )
    ).toThrow(/outside the Project resource plan/);
    expect(getWorkItem(item.item_id)?.lease_id).toBe(held.lease.lease_id);
  });

  it('enforces a saved Project capacity before the graph root is reconciled', () => {
    const project = lifecycleProject();
    saveProjectRecord({
      ...project,
      plan: {
        start_date: '2026-11-01',
        end_date: '2026-11-30',
        milestones: [],
        budget: { currency: 'JPY', amount_minor: 100 },
        resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
      },
    });
    const work = (title: string) =>
      createWorkItem({
        title,
        description: title,
        projectId: project.project_id,
        context: { project_id: project.project_id, tenant_slug: project.tenant_slug },
      });
    const claim = (itemId: string) =>
      claimWorkItem({ itemId, actorPeerId: 'agent:test', purpose: 'execute' });
    expect(getWorkItem(`project-root:${project.project_id}`)).toBeNull();
    const first = work('First work');
    vi.setSystemTime(new Date('2026-10-31T23:59:59Z'));
    expect(() => claim(first.item_id)).toThrow(/approved schedule/);
    vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
    const firstLease = claim(first.item_id).lease;
    expect(() => claim(work('Second work').item_id)).toThrow(
      /Project concurrent work limit reached/
    );
    const release = (leaseId: string) =>
      releaseWorkItem({ itemId: first.item_id, leaseId, actorPeerId: 'agent:test' });
    release(firstLease.lease_id);
    vi.setSystemTime(new Date('2026-11-30T23:59:59Z'));
    const lastLease = claim(first.item_id).lease;
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    expect(() => claim(work('Late work').item_id)).toThrow(/approved schedule/);
    expect(() =>
      renewWorkItemLease({ leaseId: lastLease.lease_id, actorPeerId: 'agent:test' })
    ).toThrow(/approved schedule/);
    expect(() =>
      releaseWorkItem({
        itemId: first.item_id,
        leaseId: lastLease.lease_id,
        actorPeerId: 'agent:test',
        nextStatus: 'done',
      })
    ).toThrow(/approved schedule/);
    expect(() => updateWorkItem({ itemId: first.item_id, status: 'done' })).toThrow(
      /approved schedule/
    );
    expect(getWorkItem(first.item_id)?.status).toBe('in_progress');
    expect(release(lastLease.lease_id).lease.status).toBe('released');
  });

  it('keeps a committed Project update when the root WorkItem projection conflicts', () => {
    const project = lifecycleProject();
    saveProjectRecord({
      ...project,
      plan: {
        start_date: '2026-11-01',
        end_date: '2026-11-30',
        milestones: [],
        budget: { currency: 'JPY', amount_minor: 100 },
        resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
      },
    });
    createWorkItem({
      itemId: `project-root:${project.project_id}`,
      title: 'Foreign root',
      description: 'Occupies the root id without the root source binding',
      projectId: project.project_id,
      sourceRef: 'imported:not-a-root',
      context: { project_id: project.project_id, tenant_slug: project.tenant_slug },
    });
    expect(updateManagedProject(project.project_id, { name: 'Renamed' }).name).toBe('Renamed');
    expect(loadProjectRecord(project.project_id)?.name).toBe('Renamed');
  });

  it('persists a bounded plan and rejects dates outside the declared schedule', () => {
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const legacy = lifecycleProject();
    expect(loadProjectRecord(legacy.project_id)?.plan).toBeUndefined();
    const legacyItem = createWorkItem({
      title: 'Existing release work',
      description: 'A legacy item in the same project',
      projectId: legacy.project_id,
      context: { project_id: legacy.project_id, tenant_slug: legacy.tenant_slug },
    });
    const plan = {
      start_date: '2026-12-01',
      end_date: '2026-12-31',
      milestones: [{ milestone_id: 'release', title: 'Release', due_date: '2026-12-20' }],
      budget: { currency: 'JPY', amount_minor: 50000 },
      resources: { member_ids: [], nhi_ids: [], max_parallel: 2 },
    };
    updateManagedProject(legacy.project_id, { plan });
    expect(loadProjectRecord(legacy.project_id)?.plan).toEqual(plan);
    const rootId = `project-root:${legacy.project_id}`;
    const root = getWorkItem(rootId);
    expect(root).toMatchObject({
      project_id: legacy.project_id,
      start_date: plan.start_date,
      due_date: plan.end_date,
      context: { work_shape: 'solution_project', tenant_slug: legacy.tenant_slug },
    });
    expect(getProjectManagementView(legacy.project_id).lineage.tasks).not.toContainEqual(
      expect.objectContaining({ work_id: rootId })
    );
    expect(getWorkItem(legacyItem.item_id)?.parent_item_id).toBeUndefined();
    reconcileProjectOperationalState(legacy.project_id);
    expect(getWorkItem(legacyItem.item_id)?.parent_item_id).toBeUndefined();
    reconcileProjectOperationalState(legacy.project_id, { apply: true });
    expect(getWorkItem(legacyItem.item_id)?.parent_item_id).toBe(rootId);
    const linkedVersion = getWorkItem(legacyItem.item_id)?.version;
    reconcileProjectOperationalState(legacy.project_id, { apply: true });
    expect(getWorkItem(legacyItem.item_id)?.version).toBe(linkedVersion);
    expect(() =>
      claimWorkItem({ itemId: rootId, actorPeerId: 'agent:test', purpose: 'execute' })
    ).toThrow(/Claim a child WorkItem/);
    const child = createWorkItem({
      title: 'Ship the release',
      description: 'Implement the planned release',
      projectId: legacy.project_id,
      context: { project_id: legacy.project_id, tenant_slug: legacy.tenant_slug },
    });
    expect(child.parent_item_id).toBe(rootId);
    const graph = readCanonicalWorkGraph(legacy.project_id, {
      tenantSlug: legacy.tenant_slug,
    }).graph;
    expect(graph.ready_item_ids).toContain(child.item_id);
    expect(graph.ready_item_ids).not.toContain(rootId);
    const claim = (itemId: string) =>
      claimWorkItem({ itemId, actorPeerId: 'agent:test', purpose: 'execute' });
    const firstLease = claim(child.item_id).lease;
    claim(legacyItem.item_id);
    const third = createWorkItem({
      title: 'Check the release',
      description: 'Verify completed release work',
      projectId: legacy.project_id,
      context: { project_id: legacy.project_id, tenant_slug: legacy.tenant_slug },
    });
    expect(() => claim(third.item_id)).toThrow(/Project concurrent work limit reached/);
    releaseWorkItem({
      itemId: child.item_id,
      leaseId: firstLease.lease_id,
      actorPeerId: 'agent:test',
    });
    expect(claim(third.item_id).item.status).toBe('in_progress');
    const phase = createManagedProjectTrack({
      track_id: 'TRK-PMC-PLAN-PHASE',
      project_id: legacy.project_id,
      name: 'Release phase',
      summary: 'Validate the release.',
    });
    expect(() => updateManagedProjectTrack(phase.track_id, { status: 'completed' })).toThrow(
      /Phase gate .* waiting for evidence/
    );
    expect(() =>
      createManagedProjectTrack({
        track_id: 'TRK-PMC-PLAN-PREMATURE',
        project_id: legacy.project_id,
        name: 'Premature phase',
        summary: 'Missing release evidence.',
        status: 'completed',
      })
    ).toThrow(/Phase gate .* waiting for evidence/);
    const phaseId = projectPhaseWorkItemId(legacy.project_id, phase.track_id);
    const phaseItem = getWorkItem(phaseId);
    expect(phaseItem).toMatchObject({ title: phase.name, parent_item_id: rootId });
    expect(phaseItem?.due_date).toBeUndefined();
    const phaseGraph = readCanonicalWorkGraph(legacy.project_id, {
      tenantSlug: legacy.tenant_slug,
    }).graph;
    expect(phaseGraph.nodes).toContainEqual(
      expect.objectContaining({
        item_id: phaseId,
        parent_item_id: rootId,
      })
    );
    expect(phaseGraph.ready_item_ids).not.toContain(phaseId);
    expect(() =>
      claimWorkItem({ itemId: phaseId, actorPeerId: 'agent:test', purpose: 'execute' })
    ).toThrow(/instead of the Phase/);
    reconcileProjectOperationalState(legacy.project_id, { apply: true });
    expect(getWorkItem(phaseId)?.version).toBe(phaseItem?.version);
    updateManagedProjectTrack(phase.track_id, { name: 'Release verification' });
    expect(getWorkItem(phaseId)?.title).toBe('Release verification');
    expect(() =>
      updateManagedProject(legacy.project_id, { plan: { ...plan, end_date: '2026-12-15' } })
    ).toThrow(/must fall within the project schedule/);
    expect(loadProjectRecord(legacy.project_id)?.plan).toEqual(plan);
  });

  it('requires a registered and accepted project deliverable to complete a track', async () => {
    const unbound = lifecycleProject();
    const project = { ...unbound, organization_id: 'ORG-PMC-DELIVERABLE' };
    const deliverables: NonNullable<typeof project.deliverables> = [
      {
        deliverable_id: 'DEL-REPORT',
        accepting_actor_id: 'user:owner',
        outcome: {
          outcome_id: 'OUT-REPORT',
          requested_result: 'Deliver report',
          deliverable_kind: 'report',
          success_criteria: ['Report complete'],
          evidence_required: true,
          expected_artifacts: [],
          verification_method: 'human_acceptance',
        },
      },
    ];
    expect(() => updateManagedProject(PROJECT_ID, { deliverables })).toThrow(
      /project_id requires an organization_id/
    );
    saveProjectRecord(project);
    updateManagedProject(PROJECT_ID, { deliverables });
    const track = {
      project_id: PROJECT_ID,
      track_id: 'TRK-PMC-DELIVERABLE',
      name: 'Report',
      summary: 'Report delivery',
    };
    expect(() =>
      createManagedProjectTrack({
        ...track,
        required_deliverable_ids: ['DEL-OTHER'],
      })
    ).toThrow(/Unknown project deliverables/);
    const phase = createManagedProjectTrack({ ...track, required_deliverable_ids: ['DEL-REPORT'] });
    const { buildTrackGateReadinessSummary, buildTrackGateReadinessSummaries } =
      await import('../mission/sdlc-gate-readiness.js');
    const scopedArtifact = {
      artifact_id: 'ART-GATE-PMC',
      project_id: project.project_id,
      track_id: phase.track_id,
      tenant_slug: project.tenant_slug,
      organization_id: project.organization_id,
      kind: 'requirements-definition' as const,
      storage_class: 'repo' as const,
      metadata: { tier: project.tier },
    };
    const artifactReadiness = buildTrackGateReadinessSummary({
      track: { ...phase, required_deliverable_ids: undefined },
      artifacts: [
        scopedArtifact,
        {
          ...scopedArtifact,
          kind: 'requirements-traceability-matrix',
          tenant_slug: 'other-tenant',
        },
        {
          ...scopedArtifact,
          kind: 'requirements-traceability-matrix',
          organization_id: 'ORG-FOREIGN',
        },
        {
          ...scopedArtifact,
          kind: 'requirements-traceability-matrix',
          metadata: { tier: 'personal' },
        },
        { ...scopedArtifact, kind: 'requirements-traceability-matrix', storage_class: 'tmp' },
      ],
    });
    expect(artifactReadiness.gates[0]?.present_artifacts).toEqual(['requirements-definition']);
    const readiness = () => buildTrackGateReadinessSummary({ track: phase, artifacts: [] });
    expect(readiness().missing_deliverable_ids).toEqual(['DEL-REPORT']);
    expect(readiness().gates.at(-1)?.ready).toBe(false);

    const scope = {
      tier: project.tier,
      tenant_slug: project.tenant_slug,
      organization_id: project.organization_id,
      project_id: project.project_id,
    };
    const inbox = pathResolver.rootResolve(physicalScopedPath('active/shared/inbox', scope));
    const artifactDir = pathResolver.shared('runtime/artifacts');
    const artifactId = 'ART-PMC-DELIVERABLE-REPORT';
    const receiptProofId = 'ART-PMC-DELIVERABLE-PROOF';
    const artifactPaths = [artifactId, receiptProofId].map((id) =>
      path.join(artifactDir, `${id}.json`)
    );
    try {
      safeMkdir(artifactDir, { recursive: true });
      for (const [index, id] of [artifactId, receiptProofId].entries()) {
        safeWriteFile(
          artifactPaths[index],
          JSON.stringify({
            artifact_id: id,
            ...(index === 0 ? { track_id: phase.track_id } : {}),
            tenant_slug: project.tenant_slug,
            organization_id: project.organization_id,
            project_id: project.project_id,
            kind: 'report',
            storage_class: 'repo',
            metadata: { tier: project.tier },
          })
        );
      }
      const submissionInput = {
        projectId: PROJECT_ID,
        deliverableId: 'DEL-REPORT',
        phaseId: phase.track_id,
        artifactIds: [artifactId],
        evidence: { 'Report complete': [receiptProofId] },
      };
      expect(() =>
        submitProjectDeliverable({
          ...submissionInput,
          missionId: 'MSN-PHASE-MISMATCH',
        })
      ).toThrow(/Mission must belong to the selected Phase/);
      expect(() => submitProjectDeliverable(submissionInput)).toThrow(/selected Phase/);
      const proof = JSON.parse(String(safeReadFile(artifactPaths[1]!, { encoding: 'utf8' })));
      safeWriteFile(artifactPaths[1]!, JSON.stringify({ ...proof, track_id: phase.track_id }));
      const submission = submitProjectDeliverable(submissionInput);
      expect(submission.phase_id).toBe(phase.track_id);
      expect(submitProjectDeliverable(submissionInput).entry_id).toBe(submission.entry_id);
      expect(() =>
        updateManagedProjectTrack(track.track_id, {
          status: 'completed',
          required_deliverable_ids: [],
        })
      ).toThrow(/requires accepted deliverables: DEL-REPORT/);
      const accept = () =>
        acceptInboxEntryWithHumanReceipt({
          scope: submission.scope,
          entryId: submission.entry_id,
          actorId: 'user:owner',
          authenticated: true,
          authMethod: 'passkey',
          responsibilityStatement: 'I reviewed the report and evidence.',
        });
      safeWriteFile(artifactPaths[1]!, JSON.stringify(proof));
      expect(accept).toThrow(/selected Phase/);
      safeWriteFile(artifactPaths[1]!, JSON.stringify({ ...proof, track_id: phase.track_id }));
      expect(accept()?.acceptance_receipt).toBeDefined();
      expect(readiness().missing_deliverable_ids).toBeUndefined();
      expect(readiness().gates.at(-1)?.ready).toBe(true);
      expect(readiness().ready).toBe(false);
      expect(() => updateManagedProjectTrack(track.track_id, { status: 'completed' })).toThrow(
        /Phase gate gate-requirements-baseline is waiting for evidence/
      );
      const summary = buildTrackGateReadinessSummaries({
        tracks: [
          phase,
          { ...phase, track_id: 'TRK-SIBLING' },
          { ...phase, track_id: 'TRK-FOREIGN', tenant_slug: 'other-tenant' },
        ],
        artifacts: [],
      });
      expect(summary.map((entry) => entry.missing_deliverable_ids)).toEqual([
        undefined,
        ['DEL-REPORT'],
        ['DEL-REPORT'],
      ]);
      const sibling = createManagedProjectTrack({
        ...track,
        track_id: 'TRK-PMC-DELIVERABLE-SIBLING',
        required_deliverable_ids: ['DEL-REPORT'],
      });
      expect(() => updateManagedProjectTrack(sibling.track_id, { status: 'completed' })).toThrow(
        /requires accepted deliverables: DEL-REPORT/
      );
      expect(() =>
        updateManagedProjectTrack(track.track_id, {
          status: 'completed',
          gate_profile_id: 'unregistered-profile',
        })
      ).toThrow(/gate profile is unavailable/);
      const required = new Set(readiness().gates.flatMap((gate) => gate.required_artifacts));
      const ownershipRows = [];
      for (const evidence of required) {
        const artifact_id = `ART-PMC-PHASE-${evidence}`;
        const file = path.join(artifactDir, `${artifact_id}.json`);
        artifactPaths.push(file);
        ownershipRows.push(
          artifactOwnership.createArtifactOwnershipRecord({
            artifact_id,
            tenant_slug: project.tenant_slug,
            organization_id: project.organization_id,
            project_id: project.project_id,
            kind: 'report',
            storage_class: 'repo',
            path: `active/shared/artifacts/${evidence}.md`,
          })
        );
        safeWriteFile(
          file,
          JSON.stringify({
            ...scopedArtifact,
            artifact_id,
            kind: 'report',
            path: `active/shared/artifacts/${evidence}.md`,
          })
        );
      }
      const unrelated = path.join(artifactDir, 'ART-PMC-PHASE-UNRELATED.json');
      artifactPaths.push(unrelated);
      safeWriteFile(unrelated, '{broken json');
      const owners = vi.spyOn(artifactOwnership, 'listArtifactOwnershipRecordsByQuery');
      owners.mockReturnValue(ownershipRows.slice(1));
      try {
        expect(() => updateManagedProjectTrack(track.track_id, { status: 'completed' })).toThrow(
          /waiting for evidence/
        );
        owners.mockReturnValue(ownershipRows);
        expect(updateManagedProjectTrack(track.track_id, { status: 'completed' }).status).toBe(
          'completed'
        );
        expect(owners).toHaveBeenCalledWith({
          projectId: project.project_id,
          tenantSlug: project.tenant_slug,
          organizationId: project.organization_id,
          includeTmp: false,
        });
      } finally {
        owners.mockRestore();
      }
    } finally {
      for (const artifactPath of artifactPaths) safeRmSync(artifactPath, { force: true });
      safeRmSync(inbox, { recursive: true, force: true });
    }
  });

  it('updates track requirements and reconciles lifecycle and default references', () => {
    lifecycleProject();
    const trackId = 'TRK-PMC-LIFECYCLE';
    createManagedProjectTrack({
      project_id: PROJECT_ID,
      track_id: trackId,
      name: 'Track',
      summary: 'Delivery',
    });
    updateManagedProjectTrack(trackId, { name: 'Revised', required_artifacts: ['report'] });
    expect(getProjectManagementView(PROJECT_ID).tracks[0].required_artifacts).toEqual(['report']);
    updateManagedProjectTrack(trackId, { status: 'paused' });
    expect(loadProjectRecord(PROJECT_ID)?.default_track_id).toBeUndefined();
    expect(loadProjectRecord(PROJECT_ID)?.active_tracks).toEqual([]);
    updateManagedProjectTrack(trackId, { status: 'active' });
    expect(loadProjectRecord(PROJECT_ID)?.default_track_id).toBe(trackId);
    updateManagedProjectTrack(trackId, { status: 'completed' });
    expect(() => updateManagedProjectTrack(trackId, { status: 'active' })).toThrow(
      'Invalid track transition'
    );
    updateManagedProjectTrack(trackId, { status: 'archived' });
    expect(archiveManagedProject(PROJECT_ID).status).toBe('archived');
  });

  it('only reselects the default track when a track changes status', () => {
    lifecycleProject();
    const trackId = 'TRK-PMC-LIFECYCLE';
    createManagedProjectTrack({
      project_id: PROJECT_ID,
      track_id: trackId,
      name: 'Track',
      summary: 'Delivery',
    });
    saveProjectRecord({
      ...loadProjectRecord(PROJECT_ID)!,
      default_track_id: 'TRK-PMC-MISSING',
    });
    updateManagedProjectTrack(trackId, { name: 'Renamed' });
    expect(loadProjectRecord(PROJECT_ID)?.default_track_id).toBe('TRK-PMC-MISSING');
    updateManagedProjectTrack(trackId, { status: 'paused' });
    expect(loadProjectRecord(PROJECT_ID)?.default_track_id).toBeUndefined();
    updateManagedProjectTrack(trackId, { status: 'active' });
    expect(loadProjectRecord(PROJECT_ID)?.default_track_id).toBe(trackId);
  });

  it('restores the status recorded before archiving', () => {
    lifecycleProject();
    updateManagedProject(PROJECT_ID, { status: 'paused' });
    archiveManagedProject(PROJECT_ID, 'Wind down');
    expect(loadProjectRecord(PROJECT_ID)?.metadata?.status_before_archive).toBe('paused');
    expect(restoreManagedProject(PROJECT_ID).status).toBe('paused');
    expect(loadProjectRecord(PROJECT_ID)?.metadata?.lifecycle_reason).toBe('Project restored');
  });

  it('links migrated assets idempotently in the exact project scope', () => {
    const project = lifecycleProject();
    const scope = { organizationId: 'ORG-PMC-TEST', tenantSlug: 'tenant-pmc-test' };
    saveProjectRecord({ ...project, organization_id: scope.organizationId });
    const patch = { asset_ids: ['ASSET-REPOSITORY'] };
    expect(() =>
      updateManagedProject(PROJECT_ID, patch, { ...scope, tenantSlug: 'other' })
    ).toThrow('not found in the organization asset scope');
    expect(loadProjectRecord(PROJECT_ID)?.asset_ids).toBeUndefined();
    const linked = updateManagedProject(PROJECT_ID, patch, scope);
    expect(linked.asset_ids).toEqual(patch.asset_ids);
    expect(updateManagedProject(PROJECT_ID, patch, scope)).toEqual(linked);
    expect(
      updateManagedProject(PROJECT_ID, { asset_ids: ['ASSET-DATASET'] }, scope).asset_ids
    ).toEqual(['ASSET-DATASET', 'ASSET-REPOSITORY']);
  });

  it('creates a managed Project and repairs registry drift', () => {
    createManagedProject({
      project_id: PROJECT_ID,
      name: 'Project Management Test',
      summary: 'Facade reconciliation fixture.',
      tier: 'confidential',
      organization_id: 'ORG-PMC-TEST',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
      pipeline_refs: ['pipelines/project-management-validation.json'],
    });

    const view = getProjectManagementView(PROJECT_ID);
    expect(view.project).toMatchObject({
      organization_id: 'ORG-PMC-TEST',
      tenant_slug: 'tenant-pmc-test',
    });
    expect(view.lineage.pipelines).toEqual([
      {
        pipeline_id: 'pipelines/project-management-validation.json',
        role: 'replayable_execution_procedure',
      },
    ]);
    expect(view.lineage.role_explanations.task_session).toContain('does not own the Task');

    const drifted = {
      ...loadProjectRecord(PROJECT_ID)!,
      active_missions: ['MSN-STALE'],
      active_tracks: ['TRK-STALE'],
      active_task_sessions: ['TSK-STALE'],
    };
    saveProjectRecord(drifted);

    const report = reconcileProjectOperationalState(PROJECT_ID);
    expect(report.status).toBe('drift');
    expect(report.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        'project_active_missions',
        'project_active_tracks',
        'project_active_task_sessions',
      ])
    );

    const repaired = reconcileProjectOperationalState(PROJECT_ID, { apply: true });
    expect(repaired.status).toBe('repaired');
    expect(loadProjectRecord(PROJECT_ID)?.active_missions).toEqual([]);
    expect(loadProjectRecord(PROJECT_ID)?.active_task_sessions).toEqual([]);
  });

  it('repairs a shared-scope public project without serializing tenant_slug "shared"', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-SHARED',
      name: 'Shared Scope Project',
      summary: 'Tenantless public project fixture.',
      tier: 'public',
      status: 'active',
    });
    createManagedProjectTrack({
      track_id: 'TRK-PMC-SHARED',
      project_id: project.project_id,
      name: 'Shared Track',
      summary: 'Active track fixture in the shared scope.',
    });
    saveProjectRecord({
      ...loadProjectRecord(project.project_id)!,
      active_missions: ['MSN-STALE'],
    });

    const repaired = reconcileProjectOperationalState(project.project_id, { apply: true });
    expect(repaired.status).toBe('repaired');
    const view = getProjectManagementView(project.project_id);
    const sharedState = view.operational_states.find(
      (state) => (state.tenant_slug || 'shared') === 'shared'
    );
    expect(sharedState).toBeTruthy();
    expect(sharedState?.tenant_slug).not.toBe('shared');
  });

  it('projects tenant-scoped canonical WorkItems and their live status into the Project view', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-CANONICAL-WORK',
      name: 'Canonical Work Project',
      summary: 'Project view follows canonical WorkItem state.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const workItem = createWorkItem({
      itemId: 'work-pmc-canonical',
      title: 'Canonical task status',
      description: 'The status is maintained by the canonical WorkItem.',
      projectId: project.project_id,
      status: 'in_progress',
      context: {
        tenant_slug: 'tenant-pmc-test',
        project_id: project.project_id,
        task_id: 'TASK-PMC-CANONICAL',
      },
    });
    process.env.KYBERION_TENANT = 'other-tenant';
    try {
      createWorkItem({
        itemId: 'work-pmc-foreign-tenant',
        title: 'Foreign tenant task',
        description: 'Same project id in another tenant must not appear.',
        projectId: project.project_id,
        context: {
          tenant_slug: 'other-tenant',
          project_id: project.project_id,
          task_id: 'TASK-PMC-FOREIGN',
        },
      });
    } finally {
      process.env.KYBERION_TENANT = 'tenant-pmc-test';
    }

    const view = getProjectManagementView(project.project_id);

    expect(view.work_items.map((item) => item.item_id)).toEqual([workItem.item_id]);
    expect(view.lineage.tasks).toEqual([
      expect.objectContaining({
        work_id: 'TASK-PMC-CANONICAL',
        title: 'Canonical task status',
        status: 'in_progress',
        role: 'work_item',
      }),
    ]);
  });

  it('limits worker project and mission views to the bound project, tenant, and mission', async () => {
    const ownProject = createManagedProject({
      project_id: 'PRJ-PMC-WORKER-OWN',
      name: 'Worker Own Project',
      summary: 'Worker has one explicit project scope.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const otherProject = createManagedProject({
      project_id: 'PRJ-PMC-WORKER-OTHER',
      name: 'Other Worker Project',
      summary: 'Another project must remain outside worker scope.',
      tier: 'confidential',
      tenant_slug: 'other-tenant',
      status: 'active',
    });
    const mission: MissionState = {
      mission_id: 'MSN-PMC-WORKER-SCOPE',
      mission_type: 'development',
      tier: 'confidential',
      status: 'active',
      tenant_slug: 'tenant-pmc-test',
      execution_mode: 'local',
      priority: 1,
      org_role: 'worker',
      confidence_score: 1,
      relationships: { project: { project_id: ownProject.project_id } },
      git: {
        branch: 'mission/worker-scope',
        start_commit: 'fixture',
        latest_commit: 'fixture',
        checkpoints: [],
      },
      history: [{ ts: new Date().toISOString(), event: 'CREATE', note: 'fixture' }],
    };
    await saveState(mission.mission_id, mission);
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.MISSION_ROLE = 'worker';
    process.env.KYBERION_TENANT = 'tenant-pmc-test';
    process.env.KYBERION_PROJECT_ID = ownProject.project_id;
    process.env.MISSION_ID = mission.mission_id;

    expect(listManagedProjects().map((view) => view.project.project_id)).toEqual([
      ownProject.project_id,
    ]);
    expect(getProjectManagementView(ownProject.project_id).project.project_id).toBe(
      ownProject.project_id
    );
    expect(getProjectManagementView(ownProject.project_id).missions).toEqual([
      expect.objectContaining({ mission_id: mission.mission_id }),
    ]);
    expect(() => getProjectManagementView(otherProject.project_id)).toThrow(
      '[PROJECT_SCOPE_VIOLATION]'
    );
  });

  it('resolves worker project, tenant, and mission access from the governed persisted scope', async () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-WORKER-PERSISTED',
      name: 'Persisted Scope Project',
      summary: 'Worker scope can be persisted by pnpm scope use.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const mission: MissionState = {
      mission_id: 'MSN-PMC-PERSISTED-WORKER',
      mission_type: 'development',
      tier: 'confidential',
      status: 'active',
      tenant_slug: 'tenant-pmc-test',
      execution_mode: 'local',
      priority: 1,
      org_role: 'worker',
      confidence_score: 1,
      relationships: { project: { project_id: project.project_id } },
      git: {
        branch: 'mission/persisted-worker-scope',
        start_commit: 'fixture',
        latest_commit: 'fixture',
        checkpoints: [],
      },
      history: [{ ts: new Date().toISOString(), event: 'CREATE', note: 'fixture' }],
    };
    await saveState(mission.mission_id, mission);
    process.env.KYBERION_SCOPE_ENV_PATH = PERSISTED_SCOPE_ENV_PATH;
    delete process.env.KYBERION_PROJECT_ID;
    delete process.env.MISSION_ID;
    safeWriteFile(
      PERSISTED_SCOPE_ENV_PATH,
      `KYBERION_PROJECT_ID=${project.project_id}\nKYBERION_TENANT=tenant-pmc-test\nMISSION_ID=${mission.mission_id}\n`
    );
    delete process.env.KYBERION_TENANT;

    await withExecutionContextAsync(
      'mission_controller',
      async () => {
        expect(listManagedProjects().map((view) => view.project.project_id)).toEqual([
          project.project_id,
        ]);
        expect(getProjectManagementView(project.project_id).missions).toEqual([
          expect.objectContaining({ mission_id: mission.mission_id }),
        ]);
        expect(() => getProjectManagementView('PRJ-PMC-WORKER-OTHER')).toThrow(
          '[PROJECT_SCOPE_VIOLATION]'
        );
      },
      'worker'
    );
  });

  it('denies workers access to a matching personal project scope', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-WORKER-PERSONAL',
      name: 'Personal Project Boundary',
      summary: 'Personal projects are outside worker project scope.',
      tier: 'personal',
      status: 'active',
    });
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.MISSION_ROLE = 'worker';
    process.env.KYBERION_PROJECT_ID = project.project_id;

    expect(() => getProjectManagementView(project.project_id)).toThrow('[PROJECT_SCOPE_VIOLATION]');
    expect(() => listManagedProjects()).toThrow('[PROJECT_SCOPE_VIOLATION]');
  });

  it('rejects a directory used as a project OS blueprint', () => {
    const knowledgeRoot = pathResolver.sharedTmp('project-os-blueprint-test');
    const scaffoldRoot = pathResolver.sharedTmp('project-os-scaffold-test');
    const firstArtifact = loadProjectOperatingSystemArtifactMap().lifecycle.find(
      (phase) => phase.required.length > 0
    )?.required[0];
    if (!firstArtifact) throw new Error('expected a project OS blueprint fixture');
    const blueprintPath = path.join(
      knowledgeRoot,
      'public',
      'templates',
      'blueprints',
      firstArtifact + '.md'
    );
    const knowledgeSpy = vi
      .spyOn(pathResolver, 'knowledge')
      .mockImplementation((subPath = '') => path.join(knowledgeRoot, subPath));
    safeMkdir(blueprintPath, { recursive: true });

    try {
      expect(() =>
        ensureProjectOsScaffold(
          'PRJ-PMC-BLUEPRINT',
          'Blueprint Boundary Test',
          'public',
          'shared',
          scaffoldRoot
        )
      ).toThrow('project OS blueprint must be a regular file');
    } finally {
      safeRmSync(knowledgeRoot, { recursive: true, force: true });
      safeRmSync(scaffoldRoot, { recursive: true, force: true });
      knowledgeSpy.mockRestore();
    }
  });

  it('bootstraps a Project with a kickoff Task Session and mission seeds', () => {
    const result = bootstrapManagedProject({
      project_id: BOOTSTRAP_PROJECT_ID,
      name: 'Bootstrap Test Project',
      summary: 'Surface-independent bootstrap fixture.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      utterance: '新しいプロジェクトを始める',
      primary_locale: 'ja-JP',
      service_bindings: ['github'],
    });

    expect(result.project.kickoff_task_session_id).toBe(result.kickoff_task_session.session_id);
    expect(result.project.active_task_sessions).toEqual([result.kickoff_task_session.session_id]);
    expect(result.project.project_os_path).toBeTruthy();
    expect(safeExistsSync(`${result.project.project_os_path}/README.md`)).toBe(true);
    expect(result.mission_seed_ids.length).toBeGreaterThan(0);
    expect(result.kickoff_task_session.project_context?.project_id).toBe(BOOTSTRAP_PROJECT_ID);
    expect(result.kickoff_task_session.project_context?.tenant_slug).toBe('tenant-pmc-test');
    expect(
      getProjectManagementView(BOOTSTRAP_PROJECT_ID).operational_states.map(
        (state) => state.tenant_slug || 'shared'
      )
    ).toEqual(['tenant-pmc-test']);
  });

  it('creates a release track through the project facade and makes it the default track', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-TRACK',
      name: 'Track Test Project',
      summary: 'Project track fixture.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });

    const track = createManagedProjectTrack({
      track_id: 'TRK-PMC-RELEASE',
      project_id: project.project_id,
      name: 'Product Release',
      summary: 'Release delivery slice.',
    });

    expect(track).toMatchObject({
      project_id: project.project_id,
      track_type: 'release',
      lifecycle_model: 'continuous_delivery',
      tier: 'confidential',
      status: 'active',
    });
    expect(loadProjectRecord(project.project_id)).toMatchObject({
      default_track_id: track.track_id,
      active_tracks: [track.track_id],
    });

    saveProjectTrackRecord({ ...track, active_missions: ['MSN-NO-LONGER-ACTIVE'] });
    const dryRun = reconcileProjectOperationalState(project.project_id);
    expect(dryRun.issues).toContainEqual({
      kind: 'track_active_missions',
      scope: track.track_id,
      expected: [],
      actual: ['MSN-NO-LONGER-ACTIVE'],
    });
    expect(loadProjectTrackRecord(track.track_id)?.active_missions).toEqual([
      'MSN-NO-LONGER-ACTIVE',
    ]);
    expect(reconcileProjectOperationalState(project.project_id, { apply: true }).status).toBe(
      'repaired'
    );
    expect(loadProjectTrackRecord(track.track_id)?.active_missions).toEqual([]);
    expect(reconcileProjectOperationalState(project.project_id).status).toBe('clean');
  });

  it('does not expose or reconcile an unscoped confidential project session', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-UNSCOPED',
      name: 'Unscoped Session Project',
      summary: 'Rejects ambiguous confidential session scope.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const session = createTaskSession({
      sessionId: 'TSK-PMC-TEST-UNSCOPED',
      surface: 'project-controller',
      taskType: 'analysis',
      status: 'planning',
      goal: { summary: 'Ambiguous session', success_condition: 'Rejected from tenant scope' },
      projectContext: { project_id: project.project_id, tier: 'confidential' },
    });
    saveTaskSession(session);

    expect(getProjectManagementView(project.project_id).task_sessions).toEqual([]);
    const report = reconcileProjectOperationalState(project.project_id);
    expect(report.expected.active_task_sessions).toEqual([]);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        kind: 'out_of_scope_task_session',
        actual: [session.session_id],
      })
    );
  });

  it('loads project missions from the project tier when mission ids collide across tiers', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-TIER-SCOPE',
      name: 'Tier Scoped Mission Project',
      summary: 'The project view must not fall back to another tier.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    // Bound tenants cannot enumerate the confidential tier root — a flat
    // (untenanted-dir) mission is reachable only via its recorded id.
    saveProjectRecord({ ...project, active_missions: ['MSN-PMC-TIER-COLLISION'] });
    const mission: MissionState = {
      mission_id: 'MSN-PMC-TIER-COLLISION',
      mission_type: 'development',
      tier: 'confidential',
      status: 'active',
      tenant_slug: 'tenant-pmc-test',
      execution_mode: 'local',
      priority: 1,
      org_role: 'worker',
      confidence_score: 1,
      relationships: { project: { project_id: project.project_id } },
      git: {
        branch: 'mission/tier-collision',
        start_commit: 'fixture',
        latest_commit: 'fixture',
        checkpoints: [],
      },
      history: [{ ts: new Date().toISOString(), event: 'CREATE', note: 'fixture' }],
    };
    const personalPath = pathResolver.missionDir(mission.mission_id, 'personal');
    const confidentialPath = pathResolver.missionDir(mission.mission_id, 'confidential');
    safeMkdir(personalPath, { recursive: true });
    safeMkdir(confidentialPath, { recursive: true });
    safeWriteFile(
      `${personalPath}/mission-state.json`,
      JSON.stringify({ ...mission, tier: 'personal', tenant_slug: undefined })
    );
    safeWriteFile(`${confidentialPath}/mission-state.json`, JSON.stringify(mission));

    const view = getProjectManagementView(project.project_id);
    expect(view.lineage.missions).toEqual(
      expect.arrayContaining([expect.objectContaining({ mission_id: mission.mission_id })])
    );
  });

  it('does not assign a paused track as the project default', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-PAUSED-TRACK',
      name: 'Paused Track Project',
      summary: 'Paused track fixture.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });

    createManagedProjectTrack({
      track_id: 'TRK-PMC-PAUSED',
      project_id: project.project_id,
      name: 'Paused Release',
      summary: 'Paused release lane.',
      status: 'paused',
    });

    expect(loadProjectRecord(project.project_id)?.default_track_id).toBeUndefined();
  });

  it('excludes foreign project tracks and missions from view and reconciliation', async () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-FOREIGN',
      name: 'Foreign Scope Project',
      summary: 'Foreign scope fixture.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    saveProjectTrackRecord({
      track_id: 'TRK-PMC-FOREIGN',
      project_id: project.project_id,
      name: 'Foreign Track',
      summary: 'Foreign tenant track.',
      status: 'active',
      track_type: 'release',
      lifecycle_model: 'continuous_delivery',
      tier: 'confidential',
      tenant_slug: 'other-tenant',
    });
    const mission: MissionState = {
      mission_id: 'MSN-PMC-FOREIGN',
      mission_type: 'development',
      tier: 'confidential',
      status: 'paused',
      tenant_slug: 'other-tenant',
      execution_mode: 'local',
      priority: 1,
      org_role: 'worker',
      confidence_score: 1,
      relationships: {
        project: {
          relationship_type: 'belongs_to',
          project_id: project.project_id,
          project_path: `active/projects/confidential/tenant-pmc-test/${project.project_id}`,
          affected_artifacts: [],
          gate_impact: 'informational',
          traceability_refs: [],
        },
      },
      git: {
        branch: 'mission/msn-pmc-foreign',
        start_commit: 'fixture',
        latest_commit: 'fixture',
        checkpoints: [],
      },
      history: [{ ts: new Date().toISOString(), event: 'CREATE', note: 'fixture' }],
    };
    process.env.KYBERION_TENANT = 'other-tenant';
    await saveState(mission.mission_id, mission);

    const view = getProjectManagementView(project.project_id);
    expect(view.tracks).toEqual([]);
    expect(view.missions).toEqual([]);
    const report = reconcileProjectOperationalState(project.project_id);
    expect(report.expected.active_missions).toEqual([]);
    expect(report.expected.active_tracks).toEqual([]);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'out_of_scope_mission', actual: [mission.mission_id] }),
        expect.objectContaining({ kind: 'out_of_scope_track', actual: ['TRK-PMC-FOREIGN'] }),
      ])
    );
  });

  it('denies worker reconciliation outside the bound project and tenant', () => {
    const project = createManagedProject({
      project_id: 'PRJ-PMC-WORKER-RECONCILE',
      name: 'Worker Reconciliation Scope',
      summary: 'Reconciliation respects the worker project and tenant bindings.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    process.env.KYBERION_BASE_ROLE = 'worker';
    process.env.MISSION_ROLE = 'worker';
    process.env.KYBERION_PROJECT_ID = 'PRJ-PMC-OTHER-PROJECT';

    expect(() => reconcileProjectOperationalState(project.project_id, { apply: true })).toThrow(
      /PROJECT_SCOPE_VIOLATION/
    );

    process.env.KYBERION_PROJECT_ID = project.project_id;
    process.env.KYBERION_TENANT = 'other-tenant';
    expect(() => reconcileProjectOperationalState(project.project_id, { apply: true })).toThrow(
      /worker tenant 'other-tenant' cannot access project tenant 'tenant-pmc-test'/
    );
  });

  it('audits sovereign cross-scope diagnostics for mismatched project state records', () => {
    const projectId = 'PRJ-PMC-FOREIGN-STATE';
    const project = createManagedProject({
      project_id: projectId,
      name: 'Foreign State Project',
      summary: 'Cross-scope diagnostics detect mismatched operational state.',
      tier: 'confidential',
      tenant_slug: 'tenant-pmc-test',
      status: 'active',
    });
    const mismatchedWorkspaces = [
      pathResolver.projectWorkspaceDir(projectId, 'public', 'tenant-pmc-test'),
      pathResolver.projectWorkspaceDir(projectId, 'personal', 'tenant-pmc-test'),
    ];

    try {
      saveProjectOperationalState({
        project_id: projectId,
        name: project.name,
        summary: 'Mismatched tier state fixture.',
        status: 'active',
        tier: 'public',
        tenant_slug: 'tenant-pmc-test',
      });
      saveProjectOperationalState({
        project_id: projectId,
        name: project.name,
        summary: 'Personal tenant partition state fixture.',
        status: 'active',
        tier: 'personal',
        tenant_slug: 'tenant-pmc-test',
      });

      const scopedReport = reconcileProjectOperationalState(projectId);
      expect(scopedReport.issues).not.toContainEqual(
        expect.objectContaining({ kind: 'out_of_scope_operational_state' })
      );

      const diagnosticReport = reconcileProjectOperationalState(projectId, {
        includeCrossScopeDiagnostics: true,
      });
      expect(diagnosticReport.issues).toContainEqual(
        expect.objectContaining({
          kind: 'out_of_scope_operational_state',
          actual: ['personal:tenant-pmc-test', 'public:tenant-pmc-test'],
        })
      );

      process.env.KYBERION_BASE_ROLE = 'worker';
      process.env.KYBERION_PROJECT_ID = projectId;
      expect(() =>
        reconcileProjectOperationalState(projectId, { includeCrossScopeDiagnostics: true })
      ).toThrow(/requires the sovereign persona/);
    } finally {
      const previousPersona = process.env.KYBERION_BASE_ROLE;
      const previousRole = process.env.MISSION_ROLE;
      const previousTenant = process.env.KYBERION_TENANT;
      process.env.KYBERION_BASE_ROLE = 'sovereign';
      process.env.MISSION_ROLE = 'sovereign';
      process.env.KYBERION_TENANT = 'tenant-pmc-test';
      try {
        for (const workspace of mismatchedWorkspaces) {
          safeRmSync(workspace, { recursive: true, force: true });
        }
      } finally {
        if (previousPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
        else process.env.KYBERION_BASE_ROLE = previousPersona;
        if (previousRole === undefined) delete process.env.MISSION_ROLE;
        else process.env.MISSION_ROLE = previousRole;
        if (previousTenant === undefined) delete process.env.KYBERION_TENANT;
        else process.env.KYBERION_TENANT = previousTenant;
      }
    }
  });

  it('runs the rollback hook when the commit callback fails after a partial write', () => {
    const marker = `${CALLBACK_ROOT}/partial-callback.txt`;
    let rollbackCalled = false;

    expect(() =>
      bootstrapManagedProject({
        project_id: 'PRJ-PMC-TEST-CALLBACK',
        name: 'Callback Rollback Test',
        summary: 'The callback contract must compensate partial writes.',
        tier: 'confidential',
        tenant_slug: 'tenant-pmc-test',
        rootDir: CALLBACK_ROOT,
        onCommit: () => {
          safeWriteFile(marker, 'partial');
          throw new Error('callback failed');
        },
        onRollback: () => {
          rollbackCalled = true;
          safeUnlinkSync(marker);
        },
      })
    ).toThrow('callback failed');

    expect(rollbackCalled).toBe(true);
    expect(safeExistsSync(marker)).toBe(false);
    expect(loadProjectRecord('PRJ-PMC-TEST-CALLBACK', { rootDir: CALLBACK_ROOT })).toBeNull();
  });
});
