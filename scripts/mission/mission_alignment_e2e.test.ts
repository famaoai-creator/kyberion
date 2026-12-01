/**
 * MO-11 end-to-end: brief -> approval request -> decision on ANY surface -> gate.
 *
 * Everything here is real except the mission directory lookup: the approval
 * store, the payload binding, and the gate assessment all run against the
 * on-disk governed artifacts. That is the point — the value of MO-11 is that
 * these three pieces agree, and only an integrated test can show it.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';

const RUN_ID = `${process.pid}-${Date.now()}`;
const MISSION_ID = `MSN-MO11-E2E-${process.pid}`;

const mocks = vi.hoisted(() => ({
  findMissionPath: vi.fn<(id: string) => string | null>(),
}));

vi.mock('@agent/core', async () => {
  const actual = await vi.importActual<typeof import('@agent/core')>('@agent/core');
  return { ...actual, findMissionPath: mocks.findMissionPath };
});

vi.mock('@agent/core/path-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/path-resolver')>();
  return { ...actual, findMissionPath: mocks.findMissionPath };
});

const {
  approvalRequestLogicalPath,
  decideApprovalRequest,
  listApprovalRequests,
  pathResolver,
  safeMkdir,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
  withExecutionContext,
} = await import('@agent/core');
const { openAlignmentApproval } = await import('./mission_alignment_request.js');
const { assessAlignmentDecision } = await import('./mission_alignment_decision.js');

// active/shared/tmp is the sanctioned scratch location (AGENTS.md invariant).
const MISSION_DIR = pathResolver.shared(`tmp/mo11-e2e-${RUN_ID}/${MISSION_ID}`);
const BRIEF_PATH = path.join(MISSION_DIR, 'evidence', 'mission-brief.json');

const BRIEF = {
  missionId: MISSION_ID,
  title: 'MO-11 E2E ブリーフ',
  intent: 'アラインメント承認がサーフェス横断で一致することを示す',
  victoryConditions: ['承認が payloadHash で brief に束縛される'],
};

function writeBrief(brief: unknown): void {
  safeMkdir(path.dirname(BRIEF_PATH), { recursive: true });
  safeWriteFile(BRIEF_PATH, JSON.stringify(brief, null, 2), { encoding: 'utf8' });
}

beforeAll(() => {
  mocks.findMissionPath.mockImplementation((id) => (id === MISSION_ID ? MISSION_DIR : null));
});

afterEach(() => {
  withExecutionContext('surface_runtime', () => {
    for (const record of listApprovalRequests({ kind: 'mission_gate' })) {
      if (record.correlationId === `mission-alignment-${MISSION_ID}`) {
        safeRmSync(approvalRequestLogicalPath(record.storageChannel, record.id), { force: true });
      }
    }
  });
  safeRmSync(pathResolver.shared(`tmp/mo11-e2e-${RUN_ID}`), { recursive: true, force: true });
});

describe('MO-11 alignment gate end-to-end', () => {
  it('binds a registered Deliverable to the mission project and rechecks the scope at the gate', async () => {
    const { projectRecordPath, saveProjectRecord } =
      await import('@agent/core/project/project-registry');
    const projectId = `PRJ-MO11-E2E-${process.pid}`;
    const missionStatePath = path.join(MISSION_DIR, 'mission-state.json');
    const state = {
      mission_id: MISSION_ID,
      tier: 'public',
      status: 'planned',
      execution_mode: 'local',
      org_role: 'worker',
      priority: 1,
      confidence_score: 1,
      git: { branch: '', start_commit: '', latest_commit: '', checkpoints: [] },
      history: [],
      relationships: { project: { project_id: projectId, relationship_type: 'belongs_to' } },
    };
    try {
      saveProjectRecord({
        project_id: projectId,
        tier: 'public',
        status: 'active',
        name: 'Search',
        summary: 'Improve search',
        deliverables: [
          {
            deliverable_id: 'DEL-SEARCH',
            accepting_actor_id: 'user:owner',
            outcome: {
              outcome_id: 'OUT-SEARCH',
              requested_result: 'Search finds archived records',
              deliverable_kind: 'report',
              success_criteria: ['Find archived records'],
              evidence_required: true,
              expected_artifacts: [],
              verification_method: 'human_acceptance',
            },
          },
        ],
      });
      writeBrief({ ...BRIEF, projectId, deliverableIds: ['DEL-UNKNOWN'] });
      safeWriteFile(missionStatePath, JSON.stringify(state));
      expect(openAlignmentApproval(MISSION_ID)).toMatchObject({
        created: false,
        reason: expect.stringContaining('unregistered'),
      });
      writeBrief({ ...BRIEF, projectId, deliverableIds: ['DEL-SEARCH'] });
      const board = path.join(MISSION_DIR, 'NEXT_TASKS.json');
      safeWriteFile(board, JSON.stringify([{ task_id: 'search', deliverable_id: 'DEL-OTHER' }]));
      expect(openAlignmentApproval(MISSION_ID)).toMatchObject({
        created: false,
        reason: expect.stringContaining('outside the alignment brief'),
      });
      const output = 'evidence/search.md';
      safeWriteFile(path.join(MISSION_DIR, output), '# Search result');
      safeWriteFile(
        board,
        JSON.stringify([
          {
            task_id: 'search',
            deliverable_id: 'DEL-SEARCH',
            deliverable: output,
          },
        ])
      );
      const opened = openAlignmentApproval(MISSION_ID);
      expect(opened).toMatchObject({ created: true });
      decideApprovalRequest('surface_runtime', {
        channel: 'brief',
        storageChannel: 'brief',
        requestId: opened.requestId!,
        decision: 'approved',
        decidedBy: 'concierge',
        decidedByRole: 'sovereign',
        authMethod: 'surface_session',
        decidedByType: 'human',
        authenticated: true,
        payloadHash: opened.payloadHash,
      });
      expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
        satisfied: true,
        deliverableScope: { projectId, deliverableIds: ['DEL-SEARCH'] },
      });
      const { resolveTaskDeliverable } =
        await import('../mission-alignment-gate/task-deliverable.js');
      const alignment = assessAlignmentDecision(MISSION_ID);
      expect(resolveTaskDeliverable(alignment, 'search', 'DEL-SEARCH')).toEqual({
        taskId: 'search',
        artifactPath: pathResolver.toRepoRelative(path.join(MISSION_DIR, output)),
      });
      expect(() => resolveTaskDeliverable(alignment, 'search', 'DEL-OTHER')).toThrow(
        'The selected task must reference this project deliverable.'
      );
      safeWriteFile(board, JSON.stringify([{ task_id: 'search', deliverable_id: 'DEL-OTHER' }]));
      expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
        verdict: 'brief_incomplete',
        satisfied: false,
        reasons: [expect.stringContaining('outside the alignment brief')],
      });
      safeWriteFile(board, JSON.stringify([{ task_id: 'search', deliverable_id: 'DEL-SEARCH' }]));

      safeWriteFile(
        missionStatePath,
        JSON.stringify({
          ...state,
          relationships: { project: { project_id: 'PRJ-OTHER', relationship_type: 'belongs_to' } },
        })
      );
      expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
        verdict: 'brief_incomplete',
        satisfied: false,
      });
    } finally {
      safeRmSync(projectRecordPath(projectId), { force: true });
    }
  });

  it('passes the gate only after a real decision, and only for the approved brief', () => {
    writeBrief(BRIEF);

    // 1. No request yet -> the gate refuses rather than defaulting open.
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'no_request',
      satisfied: false,
    });

    // 2. Opening the approval binds it to this exact brief.
    const opened = openAlignmentApproval(MISSION_ID);
    expect(opened.created).toBe(true);
    expect(opened.requestId).toBeTruthy();
    const openedRecord = withExecutionContext('surface_runtime', () =>
      listApprovalRequests({ storageChannels: ['brief'] }).find((r) => r.id === opened.requestId)
    );
    expect(openedRecord?.decisionCard).toMatchObject({
      riskTier: 'approve',
      evidence: [
        { ref: path.relative(pathResolver.rootDir(), BRIEF_PATH).split(path.sep).join('/') },
      ],
    });

    // 3. Still pending -> still closed.
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'pending',
      satisfied: false,
    });

    // 4. Decide from a NON-brief path: this is what the concierge route does.
    //    The gate must not care which surface settled it.
    decideApprovalRequest('surface_runtime', {
      channel: 'brief',
      storageChannel: 'brief',
      requestId: opened.requestId!,
      decision: 'approved',
      decidedBy: 'concierge',
      decidedByRole: 'sovereign',
      authMethod: 'surface_session',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: opened.payloadHash,
    });

    const approved = assessAlignmentDecision(MISSION_ID);
    expect(approved).toMatchObject({ verdict: 'approved', satisfied: true });
    expect(approved.decidedBy).toBe('concierge');

    // 5. Edit the brief after approval -> the gate closes again.
    writeBrief({ ...BRIEF, victoryConditions: ['承認後にこっそり足した条件'] });
    const drifted = assessAlignmentDecision(MISSION_ID);
    expect(drifted).toMatchObject({ verdict: 'brief_drifted', satisfied: false });
    expect(drifted.reasons[0]).toMatch(/changed after approval/u);
  });

  it('reuses a pending request instead of scattering duplicates across surfaces', () => {
    writeBrief(BRIEF);

    const first = openAlignmentApproval(MISSION_ID);
    const second = openAlignmentApproval(MISSION_ID);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.requestId).toBe(first.requestId);
    expect(second.reason).toBeUndefined();
  });

  it('refuses to reuse a pending request bound to a different brief', () => {
    writeBrief(BRIEF);
    const first = openAlignmentApproval(MISSION_ID);
    expect(first.created).toBe(true);

    writeBrief({ ...BRIEF, intent: '前提が変わった' });
    const second = openAlignmentApproval(MISSION_ID);

    expect(second.created).toBe(false);
    expect(second.reason).toMatch(/different version of the brief/u);
  });

  it('refuses to open an approval without a brief', () => {
    const result = openAlignmentApproval(MISSION_ID);
    expect(result.created).toBe(false);
    expect(result.reason).toMatch(/brief not found/u);
  });

  it('fails closed when the brief path is replaced by a symlink', () => {
    writeBrief(BRIEF);
    const outside = pathResolver.shared(`tmp/mo11-e2e-${RUN_ID}-outside.json`);
    safeWriteFile(outside, JSON.stringify(BRIEF), { encoding: 'utf8' });
    safeRmSync(BRIEF_PATH, { force: true });
    safeSymlinkSync(outside, BRIEF_PATH);

    const opened = openAlignmentApproval(MISSION_ID);
    expect(opened.created).toBe(false);
    expect(opened.reason).toMatch(/unsafe|symbolic link/u);

    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'brief_unsafe',
      satisfied: false,
    });

    safeRmSync(outside, { force: true });
  });

  it('enforces opt-in strict framing before creating a request and passes once framed', () => {
    // Incomplete brief with opt-in strictFraming is blocked before creating a request.
    writeBrief({
      ...BRIEF,
      requirementsGovernance: {
        strictFraming: true,
      },
    });
    const rejectedOpen = openAlignmentApproval(MISSION_ID);
    expect(rejectedOpen.created).toBe(false);
    expect(rejectedOpen.reason).toContain('scope.in');
    expect(rejectedOpen.reason).toContain('scope.out');
    expect(rejectedOpen.reason).toContain('deliverables');
    expect(rejectedOpen.reason).toContain('assumptions_or_risks');
    const createdRequests = listApprovalRequests({
      storageChannels: ['brief'],
      kind: 'mission_gate',
    }).filter((r) => r.source?.missionId === MISSION_ID);
    expect(createdRequests).toHaveLength(0);

    // Complete framed brief opens, approves, and satisfies strict decision check.
    writeBrief({
      ...BRIEF,
      scope: {
        in: ['scripts/mission-alignment-gate'],
        out: ['runtime execution'],
      },
      deliverables: ['evidence/framing-verified.md'],
      requirementsGovernance: {
        strictFraming: true,
        assumptions: ['Human sovereign reviews the framed brief hash'],
        maturityLevel: 3,
      },
    });
    const opened = openAlignmentApproval(MISSION_ID);
    expect(opened.created).toBe(true);
    decideApprovalRequest('surface_runtime', {
      channel: 'brief',
      storageChannel: 'brief',
      requestId: opened.requestId!,
      decision: 'approved',
      decidedBy: 'concierge',
      decidedByRole: 'sovereign',
      authMethod: 'surface_session',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: opened.payloadHash,
    });
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'approved',
      satisfied: true,
    });
  });

  it('rejects a legacy approved brief only when --strict-framing override is active', () => {
    writeBrief(BRIEF);
    const legacyOpened = openAlignmentApproval(MISSION_ID);
    expect(legacyOpened.created).toBe(true);
    decideApprovalRequest('surface_runtime', {
      channel: 'brief',
      storageChannel: 'brief',
      requestId: legacyOpened.requestId!,
      decision: 'approved',
      decidedBy: 'concierge',
      decidedByRole: 'sovereign',
      authMethod: 'surface_session',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: legacyOpened.payloadHash,
    });
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'approved',
      satisfied: true,
    });
    const strictReport = assessAlignmentDecision(MISSION_ID, { strictRequirementsFraming: true });
    expect(strictReport).toMatchObject({
      verdict: 'brief_incomplete',
      satisfied: false,
    });
    expect(strictReport.reasons[0]).toContain('scope.out');
  });

  it('discloses and hash-binds 1-shot factoryDelivery delegation and rejects invalid factoryDelivery config', () => {
    writeBrief({
      ...BRIEF,
      factoryDelivery: {
        enabled: true,
      },
    });
    const invalidOpened = openAlignmentApproval(MISSION_ID);
    expect(invalidOpened.created).toBe(false);
    expect(invalidOpened.reason).toContain('factoryDelivery');

    writeBrief({
      ...BRIEF,
      factoryDelivery: {
        enabled: true,
        branch: 'agent/factory-1shot-demo',
        mergeMode: 'veto_window',
        maxCiRepairAttempts: 2,
        allowedPaths: ['docs/**', 'libs/core/example.ts'],
      },
    });
    const opened = openAlignmentApproval(MISSION_ID);
    expect(opened.created).toBe(true);
    const openedRecord = withExecutionContext('surface_runtime', () =>
      listApprovalRequests({ storageChannels: ['brief'] }).find((r) => r.id === opened.requestId)
    );
    expect(openedRecord?.details).toContain('Factory Delivery Delegation:');
    expect(openedRecord?.details).toContain('agent/factory-1shot-demo');

    decideApprovalRequest('surface_runtime', {
      channel: 'brief',
      storageChannel: 'brief',
      requestId: opened.requestId!,
      decision: 'approved',
      decidedBy: 'concierge',
      decidedByRole: 'sovereign',
      authMethod: 'surface_session',
      decidedByType: 'human',
      authenticated: true,
      payloadHash: opened.payloadHash,
    });
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'approved',
      satisfied: true,
    });

    // Mutating factoryDelivery.mergeMode invalidates the bound approval hash.
    writeBrief({
      ...BRIEF,
      factoryDelivery: {
        enabled: true,
        branch: 'agent/factory-1shot-demo',
        mergeMode: 'auto_low_risk',
        maxCiRepairAttempts: 2,
        allowedPaths: ['docs/**', 'libs/core/example.ts'],
      },
    });
    expect(assessAlignmentDecision(MISSION_ID)).toMatchObject({
      verdict: 'brief_drifted',
      satisfied: false,
    });
  });
});
