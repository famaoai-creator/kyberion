import { createHash } from 'node:crypto';
import {
  evaluateContinuousOperations,
  type ContinuousOperationsConfig,
  type ContinuousOperationsScope,
  type ContinuousSourceSnapshot,
} from '../organization/continuous-operations-policy.js';
import {
  compareProcessReviewRevisions,
  replayProcessReview,
  type ProcessReplayCase,
  type ReviewReadinessPlan,
} from './process-improvement-replay.js';

/** Produced by the scoped observation owner. This reference carries no execution grant. */
export interface WorkLoopObservationReference {
  scope: ContinuousOperationsScope;
  runId: string;
  ruleRevision: string;
  evidenceRef: string;
  evidenceRevision: string;
}

/** Readback of the permission decision and a separate application record from their owners. */
export interface WorkLoopRuleApplication {
  scope: ContinuousOperationsScope;
  proposalId: string;
  ruleRevision: string;
  approvalRef: string;
  approvalEvidenceRevision: string;
  approvedBy: string;
  applicationRef: string;
  applicationEvidenceRevision: string;
}

function scopeKey(scope: ContinuousOperationsScope): string {
  return JSON.stringify([scope.tier, scope.tenant_slug, scope.organization_id, scope.project_id]);
}

function digest(fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

const MAX_REPLAY_CASES = 1_000;

function assertReplayCohort(cases: readonly ProcessReplayCase[]): void {
  if (cases.length === 0 || cases.length > MAX_REPLAY_CASES) {
    throw new Error(`Work loop feedback requires 1–${MAX_REPLAY_CASES} labeled cases`);
  }
}

function observationKey(observation: WorkLoopObservationReference): string {
  if (
    !observation.runId.trim() ||
    !observation.ruleRevision.trim() ||
    !observation.evidenceRef.trim() ||
    !/^[a-f0-9]{64}$/.test(observation.evidenceRevision)
  ) {
    throw new Error('A run and a SHA-256 evidence revision are required');
  }
  return digest([
    scopeKey(observation.scope),
    observation.runId,
    observation.ruleRevision,
    observation.evidenceRef,
    observation.evidenceRevision,
  ]);
}

/** Evaluate owner-supplied snapshots and a bounded replay cohort. No dispatch takes place here. */
export async function evaluateWorkLoopFeedback(input: {
  observation: WorkLoopObservationReference;
  operations: ContinuousOperationsConfig;
  snapshots: ContinuousSourceSnapshot[];
  now: Date;
  current: ReviewReadinessPlan;
  candidate: ReviewReadinessPlan;
  cases: readonly ProcessReplayCase[];
}) {
  const { observation, operations } = input;
  if (scopeKey(observation.scope) !== scopeKey(operations.scope)) {
    throw new Error('Observation and continuous operations belong to different scopes');
  }
  const key = observationKey(observation);
  assertReplayCohort(input.cases);
  const comparison = await compareProcessReviewRevisions(
    input.current,
    input.candidate,
    input.cases
  );
  if (comparison.baseline.revision !== observation.ruleRevision) {
    throw new Error('Observation revision does not match the baseline rule');
  }
  const currentResponses = evaluateContinuousOperations(operations, input.snapshots, input.now)
    .filter((candidate) =>
      candidate.evidence_refs.includes(`${observation.evidenceRef}@${observation.evidenceRevision}`)
    )
    .map((candidate) => ({
      id: digest([key, operations.loop_id, candidate.rule_id, JSON.stringify(candidate.proposal)]),
      observation,
      candidate,
    }));
  const comparisonRevision = digest(
    input.cases
      .map((sample) =>
        JSON.stringify([
          sample.caseId,
          sample.predecessorDone,
          [...sample.evidence].sort(),
          sample.expectedReady,
          sample.outcomeReason,
        ])
      )
      .sort()
  );
  return {
    observation,
    currentResponses,
    ruleChange: {
      id: digest([key, comparison.proposed.revision, comparisonRevision]),
      observation,
      proposedRevision: comparison.proposed.revision,
      comparisonRevision,
      status: comparison.recommendAdoption ? 'ready_for_review' : 'insufficient_evidence',
      comparison,
    },
  };
}

/** Check which rule actually ran before evaluating a later cohort. */
export async function remeasureWorkLoopFeedback(input: {
  observation: WorkLoopObservationReference;
  previous: WorkLoopObservationReference;
  proposed: Pick<
    Awaited<ReturnType<typeof evaluateWorkLoopFeedback>>['ruleChange'],
    'id' | 'status' | 'proposedRevision' | 'comparisonRevision'
  >;
  application: WorkLoopRuleApplication;
  applied: ReviewReadinessPlan;
  cases: readonly ProcessReplayCase[];
}) {
  const { observation, previous, proposed, application } = input;
  observationKey(observation);
  if (
    scopeKey(observation.scope) !== scopeKey(previous.scope) ||
    scopeKey(observation.scope) !== scopeKey(application.scope) ||
    observation.runId === previous.runId ||
    observation.evidenceRef === previous.evidenceRef ||
    proposed.status !== 'ready_for_review' ||
    proposed.id !==
      digest([observationKey(previous), proposed.proposedRevision, proposed.comparisonRevision]) ||
    application.proposalId !== proposed.id ||
    application.ruleRevision !== proposed.proposedRevision ||
    !application.approvalRef.trim() ||
    !application.approvalEvidenceRevision.trim() ||
    !application.approvedBy.trim() ||
    !application.applicationRef.trim() ||
    !application.applicationEvidenceRevision.trim() ||
    application.approvalRef === application.applicationRef
  ) {
    throw new Error(
      'Follow-up requires a new in-scope run and separate approval and application records'
    );
  }
  assertReplayCohort(input.cases);
  const measurement = await replayProcessReview(input.applied, input.cases);
  if (
    measurement.revision !== observation.ruleRevision ||
    measurement.revision !== application.ruleRevision
  ) {
    throw new Error('Follow-up observation does not identify the applied rule');
  }
  return { observation, application, measurement };
}
