import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { processTemplateGateDefinitions } from '../mission/mission-process-task-expansion.js';
import { resolveMissionWorkflowDesign } from '../mission/mission-workflow-catalog.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeMkdir, safeRmSync, safeStat, safeWriteFile } from '../secure-io.js';
import {
  planEvidenceBackedReview,
  planMonthlyCloseReview,
  resolveMonthlyCloseReviewDesign,
} from './monthly-close-review-prototype.js';
import {
  clearWorkCoordinationNamespace,
  clearWorkCoordinationStore,
  createWorkItemIfAbsent,
  getWorkItem,
  listCoordinationEvents,
  setWorkCoordinationNamespace,
  updateWorkItem,
} from './work-coordination.js';

const runId = 'MSN-MONTHLY-CLOSE-PROTOTYPE';

describe('monthly close review prototype', () => {
  it.each([
    ['financial-close-monthly', 'finance_and_accounting', 'verification-variance-review'],
    ['procurement-vendor', 'procurement_and_supply', 'verification-selection-review'],
  ] as const)(
    'uses real scoped evidence and creates one review WorkItem for %s',
    async (intentId, missionClass, reviewTaskId) => {
      const design = resolveMissionWorkflowDesign({
        missionClass,
        deliveryShape: 'multi_artifact_pipeline',
        riskProfile: 'approval_required',
        stage: 'planning',
        executionShape: 'mission',
        intentId,
      });
      expect(design.workflow_id).toBe(intentId);
      const id = randomUUID();
      const root = pathResolver.sharedTmp('process-review-' + id);
      const plan = planEvidenceBackedReview(id, design, reviewTaskId);
      const readEvidence = async (relative: string) => {
        const path = `${root}/current/${relative}`;
        return safeExistsSync(path) && safeStat(path).isFile();
      };
      const predecessorId = `predecessor-${id}`;
      const intake = async () =>
        (await plan.canStart(getWorkItem(predecessorId)?.status === 'done', readEvidence))
          ? createWorkItemIfAbsent({
              itemId: `review-${id}`,
              title: plan.review.task_id,
              description: plan.review.description,
              status: 'ready',
            })
          : undefined;

      setWorkCoordinationNamespace('process-review-' + id);
      try {
        createWorkItemIfAbsent({
          itemId: predecessorId,
          title: plan.predecessor.task_id,
          description: plan.predecessor.description,
          status: 'ready',
        });
        safeMkdir(`${root}/current/evidence`, { recursive: true });
        safeWriteFile(`${root}/current/${plan.evidencePath}`, '# Current run');
        expect(await intake()).toBeUndefined();
        safeRmSync(`${root}/current/${plan.evidencePath}`);
        updateWorkItem({ itemId: predecessorId, status: 'done' });
        safeMkdir(`${root}/other/evidence`, { recursive: true });
        safeWriteFile(`${root}/other/${plan.evidencePath}`, '# Other run');
        expect(await intake()).toBeUndefined();
        safeMkdir(`${root}/current/${plan.evidencePath}`, { recursive: true });
        expect(await intake()).toBeUndefined();
        safeRmSync(`${root}/current/${plan.evidencePath}`, { recursive: true });
        expect(listCoordinationEvents({ event_type: 'item_created' })).toHaveLength(1);
        safeWriteFile(`${root}/current/${plan.evidencePath}`, '# Current run');
        const first = await intake();
        expect(first?.status).toBe('ready');
        expect(await intake()).toEqual(first);
        expect(listCoordinationEvents({ event_type: 'item_created' })).toHaveLength(2);
      } finally {
        clearWorkCoordinationStore();
        clearWorkCoordinationNamespace();
        safeRmSync(root, { recursive: true, force: true });
      }
    }
  );
  it('uses the Mission review dependency and exit-gate evidence in the Work plan', () => {
    const design = resolveMonthlyCloseReviewDesign();
    const plan = planMonthlyCloseReview(runId, design);
    const gate = processTemplateGateDefinitions(runId, design).find(
      ({ phase, position }) => phase === 'execution' && position === 'exit'
    )?.gate;
    expect(plan.review.review_target).toBe('execution-reconciliation-report');
    expect(plan.evidencePath).toBe(gate?.checks[0]?.params?.path);
  });

  it.each([
    [false, false, false],
    [false, true, false],
    [true, false, false],
    [true, true, true],
  ])(
    'with predecessor done=%s and evidence present=%s, readiness is %s',
    async (done, present, expected) => {
      const plan = planMonthlyCloseReview(runId);
      const readEvidence = vi.fn(async () => present);
      await expect(plan.canStart(done, readEvidence)).resolves.toBe(expected);
      expect(readEvidence.mock.calls).toEqual(done ? [[plan.evidencePath]] : []);
    }
  );

  it('follows a catalog revision and rejects a partial update', async () => {
    const design = structuredClone(resolveMonthlyCloseReviewDesign());
    const execution = design.phase_specs!.find(({ id }) => id === 'execution')!;
    const check = execution.exit_gate!.checks[0]!;
    const revisedPath = 'evidence/reconciliation-v2.md';
    check.params = { ...check.params, path: revisedPath };
    expect(() => planMonthlyCloseReview(runId, design)).toThrow(/matching predecessor/);

    execution.default_tasks![0]!.deliverable = revisedPath;
    const plan = planMonthlyCloseReview(runId, design);
    await expect(plan.canStart(true, async (path) => path === revisedPath)).resolves.toBe(true);
    await expect(
      plan.canStart(true, async (path) => path === 'evidence/reconciliation-report.md')
    ).resolves.toBe(false);
  });

  it('refuses a review with another prerequisite that this adapter cannot verify', () => {
    const design = structuredClone(resolveMonthlyCloseReviewDesign());
    const execution = design.phase_specs!.find(({ id }) => id === 'execution')!;
    const tasks = execution.default_tasks!;
    tasks.push({
      ...tasks[0]!,
      task_id_suffix: 'separate-adjustment',
      deliverable: 'evidence/adjustment.md',
    });
    expect(() => planMonthlyCloseReview(runId, design)).toThrow(/matching predecessor/);
  });

  it('refuses an entry gate on the review phase', () => {
    const design = structuredClone(resolveMonthlyCloseReviewDesign());
    const review = design.phase_specs!.find(({ id }) => id === 'verification')!;
    review.entry_gate = {
      id: 'REVIEW_RELEASED',
      checks: [{ kind: 'evidence_exists', params: { path: 'evidence/release.md' } }],
    };
    expect(() => planMonthlyCloseReview(runId, design)).toThrow(/matching predecessor/);
  });

  it('refuses a review with a conditional predecessor', () => {
    const design = structuredClone(resolveMonthlyCloseReviewDesign());
    const execution = design.phase_specs!.find(({ id }) => id === 'execution')!;
    execution.default_tasks![0]!.when = { risk_profiles_any: ['review_required'] };
    expect(() => planMonthlyCloseReview(runId, design)).toThrow(/matching predecessor/);
  });
});
