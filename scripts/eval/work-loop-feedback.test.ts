import { describe, expect, it } from 'vitest';
import { planMonthlyCloseReplay, remeasureWorkLoopFeedback } from '@agent/core/workforce';
import {
  explainWorkLoopFeedback,
  renderWorkLoopFeedback,
  simulateWorkLoopFeedback,
} from './work-loop-feedback.js';

describe('organization work loop feedback rehearsal', () => {
  it('branches from one observation, measures the Dot effect, then measures the applied rule', async () => {
    const report = await simulateWorkLoopFeedback();
    const [followUp] = report.evaluation.currentResponses;
    expect(followUp?.observation).toEqual(report.evaluation.ruleChange.observation);
    expect(followUp?.candidate.proposal.requested_decision).toBe('approve');
    expect(report.repeated.currentResponses[0]?.id).toBe(followUp?.id);
    expect(report.repeated.ruleChange.id).toBe(report.evaluation.ruleChange.id);
    expect(report.outcome).toMatchObject({
      scheduled: 1,
      duplicate: 0,
      early: 0,
      settled: [{ action_ref: followUp?.id, verdict: 'improved' }],
    });
    expect(report.evaluation.ruleChange.status).toBe('ready_for_review');
    expect(report.evaluation.ruleChange.comparison.baseline.prematureStarts).toBe(1);
    expect(report.evaluation.ruleChange.comparison.proposed.prematureStarts).toBe(0);
    expect(report.after.measurement).toMatchObject({ prematureStarts: 0, unnecessaryHolds: 0 });
    expect(report.nextResponses).toEqual([]);
    const answers = explainWorkLoopFeedback(report);
    expect(answers.currentResponse).toHaveLength(1);
    expect(answers.approval).toHaveLength(1);
    expect(answers.application).toHaveLength(1);
    expect(answers.approval[0]?.revision).toBe(report.after.application.approvalEvidenceRevision);
    expect(answers.application[0]?.revision).toBe(
      report.after.application.applicationEvidenceRevision
    );
    expect(answers.approval[0]?.object).not.toEqual(answers.application[0]?.object);
    expect(answers.ruleRevision).toHaveLength(1);
    expect(answers.ruleRevision[0]?.revision).toBe(report.after.observation.evidenceRevision);
    expect(answers.knowledgeUsage).toEqual([]);
    const text = renderWorkLoopFeedback(report, answers);
    expect(text).toContain('approval required');
    expect(text).toContain('separate application');
    expect(text).toContain('across 2 cases');
    expect(text).toContain('across 3 new cases');
    expect(text).toContain('Next decision');
  });

  it('rejects replaying a valid application against a different, same-scope source observation', async () => {
    const report = await simulateWorkLoopFeedback();
    await expect(
      remeasureWorkLoopFeedback({
        previous: { ...report.evaluation.observation, runId: 'different-run' },
        observation: report.after.observation,
        proposed: report.evaluation.ruleChange,
        application: report.after.application,
        applied: planMonthlyCloseReplay(),
        cases: [],
      })
    ).rejects.toThrow(/separate approval and application records/);
  });

  it('rejects an oversized cohort and a knowledge receipt from a different task', async () => {
    const report = await simulateWorkLoopFeedback();
    const input = {
      previous: report.evaluation.observation,
      observation: report.after.observation,
      proposed: report.evaluation.ruleChange,
      application: report.after.application,
      applied: planMonthlyCloseReplay(),
      cases: Array.from({ length: 1001 }, (_, index) => ({
        caseId: String(index),
        predecessorDone: false,
        evidence: new Set<string>(),
        expectedReady: false,
        outcomeReason: 'Still open',
      })),
    };
    await expect(remeasureWorkLoopFeedback(input)).rejects.toThrow(/1–1000 labeled cases/);
    expect(
      explainWorkLoopFeedback(report, {
        usageReceiptId: 'receipt-from-another-task',
        documentRevision: 'fixture-revision',
        documentRef: 'fixture-document',
        evidenceRef: input.previous.evidenceRef,
        evidenceRevision: input.previous.evidenceRevision,
        resultId: input.observation.runId,
        scope: {
          tenant_slug: input.previous.scope.tenant_slug,
          organization_id: input.previous.scope.organization_id,
          mission_id: 'monthly-close-feedback',
          task_id: 'other-task',
        },
      }).knowledgeUsage
    ).toEqual([]);
  });
});
