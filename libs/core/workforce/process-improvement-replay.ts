import { createHash } from 'node:crypto';
import {
  canStartEvidenceBackedReview,
  planMonthlyCloseReview,
  resolveMonthlyCloseReviewDesign,
} from './monthly-close-review-prototype.js';

export interface ProcessReplayCase {
  caseId: string;
  predecessorDone: boolean;
  evidence: ReadonlySet<string>;
  /** Recorded independently of the candidate, for example during outcome review. */
  expectedReady: boolean;
  outcomeReason: string;
}

export interface ReviewReadinessPlan {
  workflowId: string;
  stepId: string;
  predecessorStepId: string;
  requiredEvidence: readonly string[];
}

export function planMonthlyCloseReplay(requiredEvidence?: readonly string[]): ReviewReadinessPlan {
  const design = resolveMonthlyCloseReviewDesign();
  if (requiredEvidence === undefined) return planMonthlyCloseReview('monthly-close-replay', design);

  const candidate = structuredClone(design);
  const checks = candidate.phase_specs?.find(({ id }) => id === 'execution')?.exit_gate?.checks;
  if (checks?.length !== 1 || checks[0]?.kind !== 'evidence_exists') {
    throw new Error('Monthly close execution must have one evidence check to edit');
  }
  checks[0].params = { paths: [...requiredEvidence] };
  return planMonthlyCloseReview('monthly-close-replay', candidate);
}

export async function replayProcessReview(
  plan: ReviewReadinessPlan,
  cases: readonly ProcessReplayCase[]
) {
  const caseIds = new Set(cases.map(({ caseId }) => caseId));
  if (cases.length === 0 || caseIds.size !== cases.length) {
    throw new Error('Replay requires a nonempty set of uniquely identified cases');
  }
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        'evidence-backed-review:v1',
        plan.workflowId,
        plan.stepId,
        plan.predecessorStepId,
        [...plan.requiredEvidence].sort(),
      ])
    )
    .digest('hex');
  const results = [];
  for (const sample of cases) {
    const ready = await canStartEvidenceBackedReview(
      plan.requiredEvidence,
      sample.predecessorDone,
      async (path) => sample.evidence.has(path)
    );
    results.push({
      caseId: sample.caseId,
      ready,
      expectedReady: sample.expectedReady,
      outcomeReason: sample.outcomeReason,
    });
  }
  return {
    workflowId: plan.workflowId,
    stepId: plan.stepId,
    predecessorStepId: plan.predecessorStepId,
    requiredEvidence: plan.requiredEvidence,
    revision,
    results,
    prematureStarts: results.filter(({ ready, expectedReady }) => ready && !expectedReady).length,
    unnecessaryHolds: results.filter(({ ready, expectedReady }) => !ready && expectedReady).length,
  };
}

/** A positive recommendation is evidence for review. Adoption uses the catalog's PR workflow. */
export async function compareProcessReviewRevisions(
  current: ReviewReadinessPlan,
  candidate: ReviewReadinessPlan,
  cases: readonly ProcessReplayCase[]
) {
  if (
    current.workflowId !== candidate.workflowId ||
    current.stepId !== candidate.stepId ||
    current.predecessorStepId !== candidate.predecessorStepId
  ) {
    throw new Error('Replay comparison requires the same workflow, predecessor and review step');
  }
  const [baseline, proposed] = await Promise.all([
    replayProcessReview(current, cases),
    replayProcessReview(candidate, cases),
  ]);
  const improvedCases: string[] = [];
  const regressedCases: string[] = [];
  for (const [index, before] of baseline.results.entries()) {
    const after = proposed.results[index]!;
    if (before.ready === after.ready) continue;
    (after.ready === after.expectedReady ? improvedCases : regressedCases).push(after.caseId);
  }
  return {
    baseline,
    proposed,
    proposedGate: {
      kind: 'evidence_exists' as const,
      params: { paths: proposed.requiredEvidence },
    },
    improvedCases,
    regressedCases,
    recommendAdoption:
      baseline.revision !== proposed.revision &&
      improvedCases.length > 0 &&
      regressedCases.length === 0 &&
      cases.some(({ expectedReady }) => expectedReady) &&
      cases.some(({ expectedReady }) => !expectedReady),
  };
}
