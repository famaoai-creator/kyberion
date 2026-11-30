import { describe, expect, it } from 'vitest';
import { validateProjectDeliverableAcceptance } from './project-deliverable.js';

const submission: Parameters<typeof validateProjectDeliverableAcceptance>[0] = {
  deliverable: {
    deliverable_id: 'DEL-SEARCH',
    accepting_actor_id: 'human:product-owner',
    outcome: {
      outcome_id: 'OUT-SEARCH',
      requested_result: 'Search works for archived records',
      deliverable_kind: 'report',
      success_criteria: ['Find an archived record', 'Keep its scope private'],
      evidence_required: true,
      expected_artifacts: [],
      verification_method: 'human_acceptance',
    },
  },
  actorId: 'human:product-owner',
  artifactRefs: ['artifact:implementation', 'artifact:verification'],
  criterionEvidence: [
    { criterion: 'Find an archived record', evidence_refs: ['evidence:search'] },
    { criterion: 'Keep its scope private', evidence_refs: ['evidence:scope'] },
  ],
};

describe('project deliverable acceptance', () => {
  it('checks a submission with multiple artifacts and evidence for each criterion', () => {
    expect(() => validateProjectDeliverableAcceptance(submission)).not.toThrow();
  });

  it('requires the designated accepting party', () => {
    expect(() =>
      validateProjectDeliverableAcceptance({ ...submission, actorId: 'human:other' })
    ).toThrow(/designated accepting party/);
  });

  it('requires an artifact and evidence for each distinct criterion', () => {
    expect(() => validateProjectDeliverableAcceptance({ ...submission, artifactRefs: [] })).toThrow(
      /submitted artifact/
    );
    expect(() =>
      validateProjectDeliverableAcceptance({
        ...submission,
        criterionEvidence: [submission.criterionEvidence[0]!],
      })
    ).toThrow(/Every criterion needs evidence/);
    expect(() =>
      validateProjectDeliverableAcceptance({
        ...submission,
        criterionEvidence: [submission.criterionEvidence[0]!, submission.criterionEvidence[0]!],
      })
    ).toThrow(/duplicate criterion/);
  });
});
