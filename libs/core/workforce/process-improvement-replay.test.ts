import { describe, expect, it } from 'vitest';
import {
  planMonthlyCloseReview,
  resolveMonthlyCloseReviewDesign,
} from './monthly-close-review-prototype.js';
import {
  compareProcessReviewRevisions,
  replayProcessReview,
  type ProcessReplayCase,
} from './process-improvement-replay.js';

const report = 'evidence/reconciliation-report.md';
const varianceBasis = 'evidence/variance-basis.md';
const runId = 'monthly-close-replay';

function candidatePlan(requiredEvidence: string[]) {
  const design = structuredClone(resolveMonthlyCloseReviewDesign());
  const execution = design.phase_specs!.find(({ id }) => id === 'execution')!;
  execution.exit_gate!.checks[0]!.params = { paths: requiredEvidence };
  return planMonthlyCloseReview(runId, design);
}

const cases: ProcessReplayCase[] = [
  {
    caseId: 'returned-for-missing-support',
    predecessorDone: true,
    evidence: new Set([report]),
    expectedReady: false,
    outcomeReason: 'Reviewer returned the report because variance support was absent',
  },
  {
    caseId: 'review-accepted',
    predecessorDone: true,
    evidence: new Set([report, varianceBasis]),
    expectedReady: true,
    outcomeReason: 'Reviewer confirmed the supporting variance analysis',
  },
  {
    caseId: 'reconciliation-open',
    predecessorDone: false,
    evidence: new Set([report, varianceBasis]),
    expectedReady: false,
    outcomeReason: 'Reconciliation was still in progress',
  },
];

describe('process improvement replay', () => {
  it('compares a candidate gate with the current gate and remeasures the selected revision', async () => {
    const candidate = candidatePlan([report, varianceBasis]);
    const comparison = await compareProcessReviewRevisions(
      planMonthlyCloseReview(runId),
      candidate,
      cases
    );
    expect(comparison.baseline.prematureStarts).toBe(1);
    expect(comparison.proposed.prematureStarts).toBe(0);
    expect(comparison.improvedCases).toEqual(['returned-for-missing-support']);
    expect(comparison.regressedCases).toEqual([]);
    expect(comparison.recommendAdoption).toBe(true);

    const remeasurement = await replayProcessReview(candidate, [
      { ...cases[1]!, caseId: 'next-close', evidence: new Set([report]) },
    ]);
    expect(remeasurement.revision).toBe(comparison.proposed.revision);
    expect(remeasurement.unnecessaryHolds).toBe(1);
  });

  it('detects a revision that prevents returns by holding valid reviews too', async () => {
    const comparison = await compareProcessReviewRevisions(
      planMonthlyCloseReview(runId),
      candidatePlan([report, varianceBasis, 'evidence/unnecessary-form.md']),
      cases
    );
    expect(comparison.improvedCases).toEqual(['returned-for-missing-support']);
    expect(comparison.regressedCases).toEqual(['review-accepted']);
    expect(comparison.recommendAdoption).toBe(false);
  });
});
