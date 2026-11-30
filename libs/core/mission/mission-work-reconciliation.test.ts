import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const ownerMember = vi.hoisted(() => ({ present: null as boolean | null }));
vi.mock('../organization/member-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../organization/member-registry.js')>();
  return {
    ...actual,
    resolveMemberByPrincipal: (...args: Parameters<typeof actual.resolveMemberByPrincipal>) =>
      ownerMember.present === false ? null : actual.resolveMemberByPrincipal(...args),
  };
});
vi.mock('../authn/stance-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../authn/stance-resolver.js')>();
  const { customerRootWithSodOverlay } =
    await import('../governance/__tests__/sod-overlay-state.js');
  return { ...actual, stanceRoot: customerRootWithSodOverlay(actual.stanceRoot) };
});
// A worker's board write landing inside reconcile-work's WorkItem update.
const workItemHook = vi.hoisted(() => ({ afterUpdate: undefined as undefined | (() => void) }));
vi.mock('../workforce/work-coordination.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workforce/work-coordination.js')>();
  return {
    ...actual,
    updateWorkItem: (...args: Parameters<typeof actual.updateWorkItem>) => {
      const result = actual.updateWorkItem(...args);
      workItemHook.afterUpdate?.();
      return result;
    },
  };
});
// reconcile-work's board write failing once (a run stopping after its WorkItem updates).
const boardFault = vi.hoisted(() => ({ failNextReconcileWrite: false }));
vi.mock('./mission-lifecycle-completion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mission-lifecycle-completion.js')>();
  return {
    ...actual,
    writeMissionNextTasks: (...args: Parameters<typeof actual.writeMissionNextTasks>) => {
      if (boardFault.failNextReconcileWrite && args[2]?.acceptProvenSupersede) {
        boardFault.failNextReconcileWrite = false;
        throw new Error('[TEST_FAULT] board write failed');
      }
      return actual.writeMissionNextTasks(...args);
    },
  };
});
import {
  clearSeparationOfDuties,
  setSeparationOfDuties,
  useSeparationOfDutiesOverlay,
} from '../governance/__tests__/sod-overlay.js';

import { Ajv } from 'ajv';
import {
  clearWorkCoordinationNamespace,
  createWorkItem,
  getWorkItem,
  importExternalWorkItem,
  listWorkItems,
  updateWorkItem,
  setWorkCoordinationNamespace,
} from '../workforce/work-coordination.js';
import { compileSchemaFromPath } from '../schema-loader.js';
import * as pathResolver from '../path-resolver.js';
import {
  cliAgentSessionEnv,
  resolveCliApprovalRequester,
} from '../governance/cli-operator-principal.js';
import {
  safeExec,
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';
import { sha256 } from '../organization/marketing-workload.js';
import {
  approvalEventLogicalPath,
  approvalRequestLogicalPath,
  decideApprovalRequest,
} from '../governance/approval-store.js';
import {
  createMissionWorkReconciliationApprovalRequest,
  generateMissionWorkReconciliationScaffold,
  MISSION_RECONCILIATION_APPROVAL_CHANNEL,
  reconcileMissionExistingWork,
  type MissionWorkReconciliationManifest,
} from './mission-work-reconciliation.js';
import { readMissionNextTasks, writeMissionNextTasks } from './mission-lifecycle-completion.js';

const missionId = 'MSN-WORK-RECONCILIATION-TEST';
const missionPath = pathResolver.missionDir(missionId, 'public');
const fixtureRoot = pathResolver.sharedTmp('mission-work-reconciliation-test');
const manifestPath = nodePath.join(fixtureRoot, 'manifest.json');
const namespace = 'mission-work-reconciliation-test';
const actorId = 'reconciliation-test-actor';
const artifactPath = 'libs/core/entity-scope.ts';
// Arbitrary small git-tracked file used as evidence-hash fixture material —
// not a reference to its actual content. Must be a file with no uncommitted
// changes in the working tree (the commit-binding check below runs `git
// cat-file`/`git diff --quiet` against HEAD), so this deliberately avoids
// anything touched by the in-flight implementation.
const verificationPath = 'libs/core/index.ts';
let previousMissionRole: string | undefined;
let previousPersona: string | undefined;
let previousUser: string | undefined;
const reconciliationApprovalIds: string[] = [];

function fileHash(repoRelativePath: string): string {
  return sha256(safeReadFile(pathResolver.rootResolve(repoRelativePath)) as Buffer);
}

function currentCommit(): string {
  return safeExec('git', ['rev-parse', 'HEAD'], { cwd: pathResolver.rootDir() }).trim();
}

function prepareMission(tasks?: Array<Record<string, unknown>>): void {
  safeMkdir(missionPath, { recursive: true });
  safeWriteFile(
    nodePath.join(missionPath, 'mission-state.json'),
    JSON.stringify(
      {
        mission_id: missionId,
        tier: 'public',
        status: 'validating',
        execution_mode: 'local',
        priority: 1,
        org_role: actorId,
        confidence_score: 1,
        git: {
          branch: 'test',
          start_commit: currentCommit(),
          latest_commit: currentCommit(),
          checkpoints: [],
        },
        history: [],
        context: {},
      },
      null,
      2
    )
  );
  const plannedTasks = tasks || [
    {
      task_id: 'implementation',
      status: 'planned',
      description: 'Implement the reconciliation command.',
      acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
      dependencies: [],
    },
    {
      task_id: 'repair-finish-exit',
      status: 'planned',
      description: 'Repair the finish exit gate.',
      acceptance_criteria: ['All pending tasks are resolved.'],
      dependencies: ['implementation'],
    },
  ];
  safeWriteFile(
    nodePath.join(missionPath, 'NEXT_TASKS.json'),
    JSON.stringify(plannedTasks, null, 2)
  );
  const existing = listWorkItems({ projectId: missionId });
  for (const task of plannedTasks) {
    const taskId = String(task.task_id || '').trim();
    if (!taskId || existing.some((item) => String(item.metadata?.task_id || '') === taskId))
      continue;
    const rawStatus = String(task.status || 'planned').toLowerCase();
    createWorkItem({
      itemId: `witem-reconciliation-${taskId}`,
      title: String(task.description || taskId),
      description: String(task.description || taskId),
      status: ['completed', 'done', 'accepted', 'reviewed'].includes(rawStatus) ? 'done' : 'ready',
      projectId: missionId,
      assigneePeerId:
        task.assigned_to && typeof task.assigned_to === 'object'
          ? String((task.assigned_to as Record<string, unknown>).agent_id || '') || undefined
          : undefined,
      dependencies: Array.isArray(task.dependencies) ? task.dependencies.map(String) : [],
      context: {
        mission_id: missionId,
        project_id: missionId,
        task_id: taskId,
      },
      metadata: {
        task_id: taskId,
        ...(task.assigned_to && typeof task.assigned_to === 'object'
          ? { team_role: String((task.assigned_to as Record<string, unknown>).role || '') }
          : {}),
        acceptance_criteria: Array.isArray(task.acceptance_criteria)
          ? task.acceptance_criteria.map(String)
          : [],
        ...(task.review_target ? { review_target: String(task.review_target) } : {}),
        ...(task.artifact_review_profile
          ? { artifact_review_profile: task.artifact_review_profile }
          : {}),
      },
    });
  }
  for (const task of plannedTasks) {
    const taskId = String(task.task_id || '').trim();
    const existingItem = listWorkItems({ projectId: missionId }).find(
      (item) => String(item.metadata?.task_id || '') === taskId
    );
    if (!existingItem) continue;
    updateWorkItem({
      itemId: existingItem.item_id,
      expectedVersion: existingItem.version,
      context: existingItem.context || {
        mission_id: missionId,
        project_id: missionId,
        task_id: taskId,
      },
      assigneePeerId:
        task.assigned_to && typeof task.assigned_to === 'object'
          ? String((task.assigned_to as Record<string, unknown>).agent_id || '') || undefined
          : undefined,
      metadata: {
        ...(existingItem.metadata || {}),
        acceptance_criteria: Array.isArray(task.acceptance_criteria)
          ? task.acceptance_criteria.map(String)
          : [],
        ...(task.review_target ? { review_target: String(task.review_target) } : {}),
        ...(task.artifact_review_profile
          ? { artifact_review_profile: task.artifact_review_profile }
          : {}),
      },
    });
  }
}

function buildManifest(
  overrides: Partial<MissionWorkReconciliationManifest> = {}
): MissionWorkReconciliationManifest {
  const commit = currentCommit();
  return {
    kind: 'mission-work-reconciliation',
    version: '1.0.0',
    mission_id: missionId,
    source: { repository: '.', branch: commit, commit },
    adopted_by: actorId,
    reason: 'Adopt implementation completed before work-item dispatch.',
    tasks: [
      {
        task_id: 'implementation',
        evidence: [
          { path: artifactPath, sha256: fileHash(artifactPath), kind: 'artifact' },
          {
            path: verificationPath,
            sha256: fileHash(verificationPath),
            kind: 'test_report',
          },
        ],
        criteria: [
          {
            criterion: 'The reconciliation command updates only verified tasks.',
            evidence_refs: [artifactPath],
          },
        ],
        verification: {
          command: 'pnpm vitest run scripts/refactor/mission-work-reconciliation.test.ts',
          status: 'passed',
          exit_code: 0,
          evidence_refs: [verificationPath],
        },
      },
    ],
    ...overrides,
  };
}

function writeManifest(manifest: MissionWorkReconciliationManifest): void {
  safeMkdir(fixtureRoot, { recursive: true });
  safeWriteFile(manifestPath, JSON.stringify(manifest, null, 2));
}

function approveCurrentManifest(): string {
  const request = createMissionWorkReconciliationApprovalRequest({
    missionId,
    manifestPath,
    requestedBy: actorId,
  });
  reconciliationApprovalIds.push(request.id);
  const decided = decideApprovalRequest('mission_controller', {
    channel: request.channel,
    storageChannel: request.storageChannel,
    requestId: request.id,
    decision: 'approved',
    decidedBy: 'human-reconciliation-operator',
    decidedByRole: 'sovereign',
    authMethod: 'manual',
    decidedByType: 'human',
    authenticated: true,
    payloadHash: request.accountability?.payloadHash,
    effectBinding: request.accountability?.effectBinding,
  });
  return decided.id;
}

function prepareReviewReconciliationFixture(input?: {
  receiptHash?: string;
  reviewerAgentId?: string;
  artifactKind?: 'doc' | 'code';
  receiptArtifactPath?: 'source-relative' | 'repo-relative';
}): MissionWorkReconciliationManifest {
  const sourceRepository = nodePath.join(fixtureRoot, 'review-source');
  safeMkdir(sourceRepository, { recursive: true });
  safeExec('git', ['init'], { cwd: sourceRepository });
  safeExec('git', ['config', 'user.email', 'review-test@example.invalid'], {
    cwd: sourceRepository,
  });
  safeExec('git', ['config', 'user.name', 'Review Test'], { cwd: sourceRepository });
  const reviewedArtifactPath = nodePath.join(sourceRepository, 'artifact.md');
  safeWriteFile(reviewedArtifactPath, '# Commit-bound reviewed artifact');
  const reviewedArtifactHash = sha256(safeReadFile(reviewedArtifactPath) as Buffer);
  const reviewerAgentId = input?.reviewerAgentId || 'independent-reviewer';
  safeWriteFile(
    nodePath.join(sourceRepository, 'review.json'),
    JSON.stringify(
      {
        kind: 'artifact-review-receipt',
        version: '1.0.0',
        review_id: 'review-content-r1',
        mission_id: missionId,
        review_task_id: 'review-content',
        review_target_task_id: 'implementation',
        artifact: {
          path:
            input?.receiptArtifactPath === 'repo-relative'
              ? pathResolver.toRepoRelative(reviewedArtifactPath)
              : 'artifact.md',
          sha256: input?.receiptHash || reviewedArtifactHash,
          kind: input?.artifactKind || 'doc',
        },
        reviewer: {
          agent_id: reviewerAgentId,
          team_role: 'reviewer',
          specialist_roles: ['content-reviewer'],
          independent_from: ['implementation-agent'],
          independence_verified: true,
        },
        verdict: 'approved',
        findings: [],
        acceptance_criteria: ['The artifact has an independent content review.'],
        reviewed_at: '2026-07-13T00:00:00.000Z',
      },
      null,
      2
    )
  );
  safeExec('git', ['add', 'artifact.md', 'review.json'], { cwd: sourceRepository });
  safeExec('git', ['commit', '-m', 'add review fixture'], { cwd: sourceRepository });
  const commit = safeExec('git', ['rev-parse', 'HEAD'], { cwd: sourceRepository }).trim();
  prepareMission([
    {
      task_id: 'implementation',
      status: 'completed',
      description: 'Create the artifact.',
      acceptance_criteria: ['The artifact exists.'],
      assigned_to: { role: 'implementer', agent_id: 'implementation-agent' },
      dependencies: [],
    },
    {
      task_id: 'review-content',
      status: 'planned',
      description: 'Review the artifact content.',
      acceptance_criteria: ['The artifact has an independent content review.'],
      assigned_to: { role: 'reviewer', agent_id: reviewerAgentId },
      review_target: 'implementation',
      dependencies: ['implementation'],
    },
  ]);
  return {
    kind: 'mission-work-reconciliation',
    version: '1.0.0',
    mission_id: missionId,
    source: {
      repository: pathResolver.toRepoRelative(sourceRepository),
      branch: commit,
      commit,
    },
    adopted_by: actorId,
    reason: 'Adopt a commit-bound independent artifact review.',
    tasks: [
      {
        task_id: 'review-content',
        evidence: [
          {
            path: 'review.json',
            sha256: fileHash(
              pathResolver.toRepoRelative(nodePath.join(sourceRepository, 'review.json'))
            ),
            kind: 'review',
          },
        ],
        criteria: [
          {
            criterion: 'The artifact has an independent content review.',
            evidence_refs: ['review.json'],
          },
        ],
        verification: {
          command: 'review receipt validation',
          status: 'passed',
          exit_code: 0,
          evidence_refs: ['review.json'],
        },
      },
    ],
  };
}

beforeEach(() => {
  previousMissionRole = process.env.MISSION_ROLE;
  previousPersona = process.env.KYBERION_BASE_ROLE;
  previousUser = process.env.USER;
  process.env.MISSION_ROLE = 'mission_controller';
  process.env.KYBERION_BASE_ROLE = actorId;
  setWorkCoordinationNamespace(namespace);
  safeRmSync(missionPath, { recursive: true, force: true });
  safeRmSync(fixtureRoot, { recursive: true, force: true });
});

afterEach(() => {
  process.env.MISSION_ROLE = 'mission_controller';
  for (const approvalId of reconciliationApprovalIds.splice(0)) {
    safeRmSync(approvalRequestLogicalPath(MISSION_RECONCILIATION_APPROVAL_CHANNEL, approvalId), {
      force: true,
    });
  }
  safeRmSync(approvalEventLogicalPath(MISSION_RECONCILIATION_APPROVAL_CHANNEL), { force: true });
  safeRmSync(missionPath, { recursive: true, force: true });
  safeRmSync(fixtureRoot, { recursive: true, force: true });
  safeRmSync(pathResolver.shared(`runtime/work-coordination/${namespace}`), {
    recursive: true,
    force: true,
  });
  safeRmSync(pathResolver.shared(`observability/work-coordination/${namespace}`), {
    recursive: true,
    force: true,
  });
  clearWorkCoordinationNamespace();
  if (previousMissionRole === undefined) delete process.env.MISSION_ROLE;
  else process.env.MISSION_ROLE = previousMissionRole;
  if (previousPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
  else process.env.KYBERION_BASE_ROLE = previousPersona;
  if (previousUser === undefined) delete process.env.USER;
  else process.env.USER = previousUser;
});

// Per-test overlay file for switching separation of duties on/off.
useSeparationOfDutiesOverlay(
  pathResolver.sharedTmp(`sod-overlay-mission-work-reconciliation-${process.pid}.json`)
);

describe('mission existing work reconciliation', () => {
  it('re-request opens a new request instead of reusing a self-approval that separation of duties makes unusable', () => {
    prepareMission();
    writeManifest(buildManifest());
    const input = { missionId, manifestPath, requestedBy: 'human-reconciliation-operator' };
    try {
      setSeparationOfDuties(false);
      const first = createMissionWorkReconciliationApprovalRequest(input);
      reconciliationApprovalIds.push(first.id);
      decideApprovalRequest('mission_controller', {
        channel: first.channel,
        storageChannel: first.storageChannel,
        requestId: first.id,
        decision: 'approved',
        decidedBy: 'human-reconciliation-operator',
        decidedByRole: 'sovereign',
        authMethod: 'manual',
        decidedByType: 'human',
        authenticated: true,
        payloadHash: first.accountability?.payloadHash,
        effectBinding: first.accountability?.effectBinding,
      });
      expect(createMissionWorkReconciliationApprovalRequest(input).id).toBe(first.id);
      setSeparationOfDuties(true);
      const second = createMissionWorkReconciliationApprovalRequest(input);
      reconciliationApprovalIds.push(second.id);
      expect(second.id).not.toBe(first.id);
      expect(second.status).toBe('pending');
    } finally {
      clearSeparationOfDuties();
    }
  });

  it('uses the governed USER accessor when no persona, agent session or owner member is present', () => {
    prepareMission();
    writeManifest(buildManifest());
    delete process.env.KYBERION_BASE_ROLE;
    process.env.USER = actorId;
    for (const name of cliAgentSessionEnv()) vi.stubEnv(name, '');
    ownerMember.present = false;
    try {
      const request = createMissionWorkReconciliationApprovalRequest({ missionId, manifestPath });
      reconciliationApprovalIds.push(request.id);
      expect(request.requestedBy).toBe(actorId);
    } finally {
      vi.unstubAllEnvs();
      ownerMember.present = null;
    }
  });

  it('records the requester the entry point resolved, keeping the detected principal as actorId', () => {
    prepareMission();
    writeManifest(buildManifest());
    for (const name of cliAgentSessionEnv()) vi.stubEnv(name, '');
    try {
      vi.stubEnv('CLAUDECODE', '1');
      const byAgent = createMissionWorkReconciliationApprovalRequest({
        missionId,
        manifestPath,
        requester: () => resolveCliApprovalRequester({ explicit: 'planner-bot', legacy: 'x' }),
      });
      reconciliationApprovalIds.push(byAgent.id);
      expect(byAgent.requestedBy).toBe('planner-bot');
      expect(byAgent.requestedByContext?.actorId).toBe('agent:claude-code');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('requires mission-controller authority and a governed output location', () => {
    prepareMission();
    const previousRole = process.env.MISSION_ROLE;
    const previousPersona = process.env.KYBERION_BASE_ROLE;
    process.env.MISSION_ROLE = 'software_developer';
    process.env.KYBERION_BASE_ROLE = 'worker';
    expect(() =>
      generateMissionWorkReconciliationScaffold({
        missionId,
        outputPath: manifestPath,
      })
    ).toThrow(/Mission controller authority/);
    process.env.MISSION_ROLE = previousRole;
    process.env.KYBERION_BASE_ROLE = previousPersona;

    expect(() =>
      generateMissionWorkReconciliationScaffold({
        missionId,
        outputPath: 'active/shared/runtime/unsafe-scaffold.json',
      })
    ).toThrow(/active\/shared\/tmp or the mission-local/);
  });

  it('generates a git-bound editable scaffold from planned tasks', () => {
    prepareMission();
    const scaffold = generateMissionWorkReconciliationScaffold({
      missionId,
      outputPath: manifestPath,
      reason: 'Prepare the operator reconciliation packet.',
    });

    expect(scaffold.kind).toBe('mission-work-reconciliation-scaffold');
    expect(scaffold.source.commit).toBe(currentCommit());
    expect(scaffold.tasks.map((task) => task.task_id)).toContain('implementation');
    expect(scaffold.next_steps.join(' ')).toContain('SHA-256');
    expect(safeExistsSync(manifestPath)).toBe(true);
    safeRmSync(manifestPath);
  });

  it('falls back to a mission task board when direct model work has no WorkItems yet', () => {
    prepareMission([]);
    safeWriteFile(
      nodePath.join(missionPath, 'NEXT_TASKS.json'),
      JSON.stringify(
        [
          {
            task_id: 'model-authored-task',
            status: 'planned',
            description: 'Adopt the completed model-authored work.',
            acceptance_criteria: ['The completed work is reconciled with evidence.'],
            dependencies: [],
          },
        ],
        null,
        2
      )
    );

    const scaffold = generateMissionWorkReconciliationScaffold({
      missionId,
      outputPath: manifestPath,
      reason: 'Recover the direct model task from the compatibility task board.',
    });

    expect(scaffold.tasks.map((task) => task.task_id)).toEqual(['model-authored-task']);
    safeRmSync(manifestPath);
  });

  it('scaffolds only the selected Mission from a shared Project work graph', () => {
    prepareMission();
    const statePath = nodePath.join(missionPath, 'mission-state.json');
    const state = JSON.parse(String(safeReadFile(statePath, { encoding: 'utf8' })));
    const projectId = 'PRJ-WORK-RECONCILIATION';
    state.relationships = { project: { project_id: projectId } };
    safeWriteFile(statePath, JSON.stringify(state));
    for (const owner of [missionId, 'MSN-OTHER-RECONCILIATION']) {
      createWorkItem({
        title: owner,
        description: owner,
        projectId,
        context: { mission_id: owner, project_id: projectId, task_id: 'shared-task' },
      });
    }
    const scaffold = generateMissionWorkReconciliationScaffold({
      missionId,
      outputPath: manifestPath,
      reason: 'Adopt verified tasks from the Mission project graph.',
    });
    expect(scaffold.tasks.map((task) => task.task_id)).toEqual(['shared-task']);
  });

  it('rejects a projection-only task when no canonical WorkItem exists', async () => {
    prepareMission();
    const manifest = buildManifest({
      tasks: [
        {
          task_id: 'projection-only-task',
          evidence: [
            { path: artifactPath, sha256: fileHash(artifactPath), kind: 'artifact' },
            { path: verificationPath, sha256: fileHash(verificationPath), kind: 'test_report' },
          ],
          criteria: [
            {
              criterion: 'The reconciliation command updates only verified tasks.',
              evidence_refs: [artifactPath],
            },
          ],
          verification: {
            command: 'pnpm vitest run scripts/refactor/mission-work-reconciliation.test.ts',
            status: 'passed',
            exit_code: 0,
            evidence_refs: [verificationPath],
          },
        },
      ],
    });
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('not found in canonical WorkItems');
  });

  it('validates the canonical manifest example against the schema', () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = compileSchemaFromPath(
      ajv,
      pathResolver.knowledge('product/schemas/mission-work-reconciliation.schema.json')
    );
    const example = JSON.parse(
      String(
        safeReadFile(
          pathResolver.knowledge('product/schemas/mission-work-reconciliation.example.json'),
          { encoding: 'utf8' }
        )
      )
    );

    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  it('loads manifests through the governed catalog boundary', async () => {
    prepareMission();
    safeWriteFile(
      manifestPath,
      JSON.stringify({
        ...buildManifest(),
        $schema: 'https://kyberion.local/schemas/mission-work-reconciliation.schema.json',
      })
    );

    const result = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      dryRun: true,
    });

    expect(result.status).toBe('dry_run_ready');
  });

  it('preflights without mutating mission tasks', async () => {
    prepareMission();
    writeManifest(buildManifest());

    const result = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      dryRun: true,
    });

    expect(result.status).toBe('dry_run_ready');
    const tasks = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    expect(tasks[0].status).toBe('planned');
    expect(safeExistsSync(nodePath.join(missionPath, 'evidence', 'work-reconciliation'))).toBe(
      false
    );
  });

  it('requires an approved human reconciliation request before applying', async () => {
    prepareMission();
    writeManifest(buildManifest());

    await expect(reconcileMissionExistingWork({ missionId, manifestPath })).rejects.toThrow(
      '[POLICY_VIOLATION] reconcile-work apply requires --approval-request-id'
    );
    const tasks = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    expect(tasks[0].status).toBe('planned');
  });

  it('completes verified tasks, resolves the finish repair task, and updates a linked work item', async () => {
    const workItem = importExternalWorkItem({
      source: 'local',
      sourceRef: `mission:${missionId}:implementation`,
      title: 'Existing implementation',
      description: 'Implementation completed outside dispatch.',
      status: 'ready',
      projectId: missionId,
      metadata: { mission_id: missionId, task_id: 'implementation' },
    });
    prepareMission([
      {
        task_id: 'implementation',
        status: 'planned',
        description: 'Implement the reconciliation command.',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
        dependencies: [],
        ticket_dispatch: { work_item_id: workItem.item_id },
      },
      {
        task_id: 'repair-finish-exit',
        status: 'planned',
        description: 'Repair the finish exit gate.',
        acceptance_criteria: ['All pending tasks are resolved.'],
        dependencies: ['implementation'],
      },
    ]);
    const statePath = nodePath.join(missionPath, 'mission-state.json');
    const state = JSON.parse(String(safeReadFile(statePath, { encoding: 'utf8' })));
    state.git.latest_commit = 'stale-before-reconciliation';
    safeWriteFile(statePath, JSON.stringify(state, null, 2));
    writeManifest(buildManifest());

    const approvalRequestId = approveCurrentManifest();
    const first = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      approvalRequestId,
    });
    const receiptPath = pathResolver.rootResolve(first.receipt_path!);
    const ledgerPath = nodePath.join(missionPath, 'execution-ledger.jsonl');
    const receiptBeforeRepeat = String(safeReadFile(receiptPath, { encoding: 'utf8' }));
    const ledgerBeforeRepeat = String(safeReadFile(ledgerPath, { encoding: 'utf8' }));
    const second = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      approvalRequestId,
    });

    expect(first.status).toBe('applied');
    expect(first.reconciled_task_ids).toEqual(['implementation']);
    expect(first.auto_completed_repair_task_ids).toEqual(['repair-finish-exit']);
    expect(first.work_item_ids_updated).toEqual([workItem.item_id]);
    expect(second.already_reconciled_task_ids).toEqual(['implementation']);
    expect(second.auto_completed_repair_task_ids).toEqual([]);
    expect(String(safeReadFile(receiptPath, { encoding: 'utf8' }))).toBe(receiptBeforeRepeat);
    expect(String(safeReadFile(ledgerPath, { encoding: 'utf8' }))).toBe(ledgerBeforeRepeat);
    const tasks = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    expect(tasks.map((task: { status: string }) => task.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(tasks[0].reconciliation.manifest_sha256).toBe(first.manifest_sha256);
    const reconciledState = JSON.parse(String(safeReadFile(statePath, { encoding: 'utf8' })));
    expect(reconciledState.git.latest_commit).toBe(currentCommit());
    expect(getWorkItem(workItem.item_id)?.status).toBe('done');
    expect(first.receipt_path && safeExistsSync(pathResolver.rootResolve(first.receipt_path))).toBe(
      true
    );
    const provisionedEntries = String(
      safeReadFile(nodePath.join(missionPath, 'coordination', 'provisioned-entries.jsonl'), {
        encoding: 'utf8',
      })
    )
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { target_path: string; phase: string });
    const receiptTargetPath = nodePath
      .relative(missionPath, receiptPath)
      .split(nodePath.sep)
      .join('/');
    expect(
      provisionedEntries.filter(
        (entry) => entry.target_path === receiptTargetPath && entry.phase === 'provisioned'
      )
    ).toHaveLength(1);
    expect(
      provisionedEntries.filter(
        (entry) => entry.target_path === receiptTargetPath && entry.phase === 'verified'
      )
    ).toHaveLength(1);
  });

  it('a re-run repairs the board of a run that stopped after its WorkItem updates', async () => {
    const workItem = importExternalWorkItem({
      source: 'local',
      sourceRef: `mission:${missionId}:implementation`,
      title: 'Existing implementation',
      description: 'Implementation completed outside dispatch.',
      status: 'ready',
      projectId: missionId,
      metadata: { mission_id: missionId, task_id: 'implementation' },
    });
    prepareMission([
      {
        task_id: 'implementation',
        status: 'planned',
        description: 'Implement the reconciliation command.',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
        dependencies: [],
        ticket_dispatch: { work_item_id: workItem.item_id },
      },
      {
        task_id: 'repair-finish-exit',
        status: 'planned',
        description: 'Repair the finish exit gate.',
        acceptance_criteria: ['All pending tasks are resolved.'],
        dependencies: ['implementation'],
      },
    ]);
    writeManifest(buildManifest());
    const approvalRequestId = approveCurrentManifest();
    boardFault.failNextReconcileWrite = true;
    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, approvalRequestId })
    ).rejects.toThrow('[TEST_FAULT] board write failed');
    expect(getWorkItem(workItem.item_id)?.status).toBe('done');
    expect(readMissionNextTasks(missionPath).map((task) => task.status)).toEqual([
      'planned',
      'planned',
    ]);
    const ledgerPath = nodePath.join(missionPath, 'execution-ledger.jsonl');
    const ledgerAfterFailure = String(safeReadFile(ledgerPath, { encoding: 'utf8' }));

    // A dry run reports the repair (the finish repair task included) and writes nothing.
    const preflight = await reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true });
    expect(preflight.status).toBe('dry_run_ready');
    expect(preflight.board_repaired_task_ids).toEqual(['implementation', 'repair-finish-exit']);
    expect(readMissionNextTasks(missionPath).map((task) => task.status)).toEqual([
      'planned',
      'planned',
    ]);

    const rerun = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      approvalRequestId,
    });

    expect(rerun.status).toBe('applied');
    expect(rerun.reconciled_task_ids).toEqual([]);
    expect(rerun.board_repaired_task_ids).toEqual(['implementation', 'repair-finish-exit']);
    const board = readMissionNextTasks(missionPath);
    expect(board.map((task) => task.status)).toEqual(['completed', 'completed']);
    expect(board[0].reconciliation).toMatchObject({
      manifest_sha256: rerun.manifest_sha256,
      adopted_by: buildManifest().adopted_by,
    });
    expect(rerun.receipt_path && safeExistsSync(pathResolver.rootResolve(rerun.receipt_path))).toBe(
      true
    );
    // The failed run's ledger entries are not recorded twice.
    expect(String(safeReadFile(ledgerPath, { encoding: 'utf8' }))).toBe(ledgerAfterFailure);
    const history = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'mission-state.json'), { encoding: 'utf8' }))
    ).history as Array<{ event: string; note: string }>;
    expect(history.at(-1)).toMatchObject({
      event: 'RECONCILE_EXISTING_WORK',
      note: expect.stringContaining('board repaired for implementation, repair-finish-exit'),
    });

    // A third run finds nothing left to repair.
    const third = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      approvalRequestId,
    });
    expect(third.board_repaired_task_ids).toEqual([]);
    expect(third.already_reconciled_task_ids).toEqual(['implementation']);
  });

  it('a re-run re-validates the board repair against the task contract', async () => {
    const workItem = importExternalWorkItem({
      source: 'local',
      sourceRef: `mission:${missionId}:implementation`,
      title: 'Existing implementation',
      description: 'Implementation completed outside dispatch.',
      status: 'ready',
      projectId: missionId,
      metadata: {
        mission_id: missionId,
        task_id: 'implementation',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
      },
    });
    prepareMission([
      {
        task_id: 'implementation',
        status: 'planned',
        description: 'Implement the reconciliation command.',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
        dependencies: [],
        ticket_dispatch: { work_item_id: workItem.item_id },
      },
    ]);
    writeManifest(buildManifest());
    const approvalRequestId = approveCurrentManifest();
    boardFault.failNextReconcileWrite = true;
    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, approvalRequestId })
    ).rejects.toThrow('[TEST_FAULT] board write failed');

    // The task's contract changes after the WorkItem was closed: the approved
    // manifest no longer proves it, so the board is not repaired from it.
    const closed = getWorkItem(workItem.item_id)!;
    updateWorkItem({
      itemId: closed.item_id,
      expectedVersion: closed.version,
      metadata: {
        ...(closed.metadata || {}),
        acceptance_criteria: ['A criterion the manifest never mapped.'],
      },
    });
    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, approvalRequestId })
    ).rejects.toThrow('does not map acceptance criterion');
    expect(readMissionNextTasks(missionPath)[0].status).toBe('planned');
  });

  it('keeps a worker status write made while the work is reconciled', async () => {
    const workItem = importExternalWorkItem({
      source: 'local',
      sourceRef: `mission:${missionId}:implementation`,
      title: 'Existing implementation',
      description: 'Implementation completed outside dispatch.',
      status: 'ready',
      projectId: missionId,
      metadata: { mission_id: missionId, task_id: 'implementation' },
    });
    prepareMission([
      {
        task_id: 'implementation',
        status: 'planned',
        description: 'Implement the reconciliation command.',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
        dependencies: [],
        ticket_dispatch: { work_item_id: workItem.item_id },
      },
      {
        task_id: 'worker-task',
        status: 'in_progress',
        description: 'Work a worker is finishing.',
        acceptance_criteria: ['Done.'],
        dependencies: [],
      },
    ]);
    writeManifest(buildManifest());
    const approvalRequestId = approveCurrentManifest();
    workItemHook.afterUpdate = () =>
      writeMissionNextTasks(missionPath, (onDisk) =>
        onDisk.map((task) =>
          task.task_id === 'worker-task' ? { ...task, status: 'completed' } : task
        )
      );
    try {
      await reconcileMissionExistingWork({ missionId, manifestPath, approvalRequestId });
    } finally {
      workItemHook.afterUpdate = undefined;
    }
    const statusById = Object.fromEntries(
      readMissionNextTasks(missionPath).map((task) => [task.task_id, task.status])
    );
    expect(statusById).toEqual({ implementation: 'completed', 'worker-task': 'completed' });
  });

  it('rejects an artifact hash mismatch', async () => {
    prepareMission();
    const manifest = buildManifest();
    manifest.tasks[0].evidence[0].sha256 = '0'.repeat(64);
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('evidence hash mismatch');
  });

  it('rejects evidence that is not tracked by the source commit', async () => {
    prepareMission();
    const untrackedEvidencePath = nodePath.join(fixtureRoot, 'untracked-test-report.json');
    safeMkdir(fixtureRoot, { recursive: true });
    safeWriteFile(untrackedEvidencePath, JSON.stringify({ status: 'passed' }));
    const untrackedRepoPath = pathResolver.toRepoRelative(untrackedEvidencePath);
    const manifest = buildManifest();
    manifest.tasks[0].evidence[1] = {
      path: untrackedRepoPath,
      sha256: sha256(safeReadFile(untrackedEvidencePath) as Buffer),
      kind: 'test_report',
    };
    manifest.tasks[0].verification.evidence_refs = [untrackedRepoPath];
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('evidence is not commit-bound');
  });

  it('rejects missing acceptance-criterion mappings', async () => {
    prepareMission();
    const manifest = buildManifest();
    manifest.tasks[0].criteria[0].criterion = 'Different criterion';
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('does not map acceptance criterion');
  });

  it('rejects a task whose dependency is neither terminal nor included', async () => {
    prepareMission([
      {
        task_id: 'requirements',
        status: 'planned',
        description: 'Define requirements.',
        acceptance_criteria: ['Requirements are defined.'],
        dependencies: [],
      },
      {
        task_id: 'implementation',
        status: 'planned',
        description: 'Implement the reconciliation command.',
        acceptance_criteria: ['The reconciliation command updates only verified tasks.'],
        dependencies: ['requirements'],
      },
    ]);
    writeManifest(buildManifest());

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('unresolved dependency requirements');
  });

  it('rejects an adopted_by identity that differs from the execution actor', async () => {
    prepareMission();
    writeManifest(buildManifest({ adopted_by: 'different-actor' }));

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('does not match execution actor');
  });

  it('rejects execution outside the mission-controller role', async () => {
    prepareMission();
    writeManifest(buildManifest());
    process.env.MISSION_ROLE = 'software_developer';

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('Mission controller authority is required');
  });

  it('adopts a commit-bound independent artifact review and persists its receipt in the mission', async () => {
    const manifest = prepareReviewReconciliationFixture();
    writeManifest(manifest);

    const approvalRequestId = approveCurrentManifest();
    const result = await reconcileMissionExistingWork({
      missionId,
      manifestPath,
      approvalRequestId,
    });

    expect(result.reconciled_task_ids).toEqual(['review-content']);
    const tasks = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    expect(tasks[1].status).toBe('completed');
    expect(tasks[1].artifact_review_profile.required_reviewer_roles).toContain('content-reviewer');
    expect(tasks[1].artifact_review_receipt).toMatch(/^evidence\/reviews\/reconciled-/u);
    expect(safeExistsSync(nodePath.join(missionPath, tasks[1].artifact_review_receipt))).toBe(true);
  });

  it('binds the approval to the exact manifest content and source commit', async () => {
    prepareMission();
    writeManifest(buildManifest());
    const request = createMissionWorkReconciliationApprovalRequest({
      missionId,
      manifestPath,
      requestedBy: actorId,
    });
    reconciliationApprovalIds.push(request.id);
    decideApprovalRequest('mission_controller', {
      channel: request.channel,
      storageChannel: request.storageChannel,
      requestId: request.id,
      decision: 'approved',
      decidedBy: 'human-reconciliation-operator',
      decidedByRole: 'sovereign',
      authMethod: 'manual',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: request.accountability?.payloadHash,
      effectBinding: request.accountability?.effectBinding,
    });
    writeManifest(buildManifest({ reason: 'Changed after human approval.' }));

    await expect(
      reconcileMissionExistingWork({
        missionId,
        manifestPath,
        approvalRequestId: request.id,
      })
    ).rejects.toThrow('bound to a different manifest or source commit');
  });

  it('uses the manifest receipt when an existing mission-local review profile is stale', async () => {
    const manifest = prepareReviewReconciliationFixture();
    const tasks = JSON.parse(
      String(safeReadFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), { encoding: 'utf8' }))
    );
    tasks[1].artifact_review_profile = {
      artifact_kind: 'doc',
      artifact_path: pathResolver.toRepoRelative(
        nodePath.join(missionPath, 'evidence', 'implementation-report.md')
      ),
      artifact_sha256: '0'.repeat(64),
      required_reviewer_roles: [],
      independence_required: true,
      implementer_agent_ids: ['implementation-agent'],
    };
    safeWriteFile(nodePath.join(missionPath, 'NEXT_TASKS.json'), JSON.stringify(tasks, null, 2));
    writeManifest(manifest);

    const result = await reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true });

    expect(result.reconciled_task_ids).toEqual(['review-content']);
  });

  it('accepts a repo-root-relative receipt artifact path inside the source repository', async () => {
    // Governed review-task receipts always store repo-root-relative paths, while
    // independent mission repositories reconcile with source.repository set to the
    // mission directory. The validator must bridge both conventions.
    const manifest = prepareReviewReconciliationFixture({ receiptArtifactPath: 'repo-relative' });
    writeManifest(manifest);

    const result = await reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true });

    expect(result.reconciled_task_ids).toEqual(['review-content']);
  });

  it('rejects a reconciled review whose receipt hash does not match the committed artifact', async () => {
    const manifest = prepareReviewReconciliationFixture({ receiptHash: '0'.repeat(64) });
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('invalidated by artifact change');
  });

  it('rejects a reconciled review performed by the implementation agent', async () => {
    const manifest = prepareReviewReconciliationFixture({
      reviewerAgentId: 'implementation-agent',
    });
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('performed by an implementation agent');
  });

  it('rejects a receipt whose declared artifact kind does not match the reviewed path', async () => {
    const manifest = prepareReviewReconciliationFixture({ artifactKind: 'code' });
    writeManifest(manifest);

    await expect(
      reconcileMissionExistingWork({ missionId, manifestPath, dryRun: true })
    ).rejects.toThrow('does not match inferred kind doc');
  });
});
