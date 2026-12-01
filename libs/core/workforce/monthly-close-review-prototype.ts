import {
  expandProcessTemplateTasks,
  processTemplateGateDefinitions,
} from '../mission/mission-process-task-expansion.js';
import {
  resolveMissionWorkflowDesign,
  type MissionWorkflowDesign,
} from '../mission/mission-workflow-catalog.js';

export async function canStartEvidenceBackedReview(
  requiredEvidence: readonly string[],
  predecessorDone: boolean,
  hasEvidence: (path: string) => Promise<boolean>
): Promise<boolean> {
  if (!predecessorDone) return false;
  for (const path of requiredEvidence) {
    if (!(await hasEvidence(path))) return false;
  }
  return true;
}

export function resolveMonthlyCloseReviewDesign(): MissionWorkflowDesign {
  return resolveMissionWorkflowDesign({
    missionClass: 'finance_and_accounting',
    deliveryShape: 'multi_artifact_pipeline',
    riskProfile: 'approval_required',
    stage: 'planning',
    executionShape: 'mission',
    intentId: 'financial-close-monthly',
  });
}

/** Read-only prototype for a Work intake adapter. The evidence reader is scoped by its caller. */
export function planMonthlyCloseReview(runId: string, design = resolveMonthlyCloseReviewDesign()) {
  if (design.workflow_id !== 'financial-close-monthly') {
    throw new Error('Expected the monthly close workflow');
  }
  return planEvidenceBackedReview(runId, design, 'verification-variance-review');
}

export function planEvidenceBackedReview(
  runId: string,
  design: MissionWorkflowDesign,
  reviewTaskId: string
) {
  const tasks = expandProcessTemplateTasks({ missionId: runId, design });
  const review = tasks.find((task) => task.task_id === reviewTaskId);
  const predecessor = tasks.find((task) => task.task_id === review?.review_target);
  const executionIndex = design.phases.indexOf('execution');
  const reviewPhase = design.phase_specs?.find(({ id }) => id === review?.phase);
  const executionPhase = design.phase_specs?.find(({ id }) => id === 'execution');
  const reviewSpec = reviewPhase?.default_tasks?.find(
    ({ task_id_suffix }) => `${reviewPhase.id}-${task_id_suffix}` === reviewTaskId
  );
  const predecessorSpec = executionPhase?.default_tasks?.find(
    ({ task_id_suffix }) => `execution-${task_id_suffix}` === predecessor?.task_id
  );
  const gate = processTemplateGateDefinitions(runId, design).find(
    ({ phase, position }) => phase === 'execution' && position === 'exit'
  )?.gate;
  const check = gate?.checks[0];
  const paths = check?.params?.paths ?? [check?.params?.path];
  const evidencePath = predecessor?.deliverable;
  if (
    !review ||
    !predecessor ||
    predecessor.phase !== 'execution' ||
    executionIndex < 0 ||
    design.phases[executionIndex + 1] !== review.phase ||
    reviewPhase?.entry_gate !== undefined ||
    !reviewSpec ||
    reviewSpec.when !== undefined ||
    !predecessorSpec ||
    predecessorSpec.when !== undefined ||
    review.dependencies.length !== 1 ||
    review.dependencies[0] !== predecessor.task_id ||
    gate?.checks.length !== 1 ||
    check?.kind !== 'evidence_exists' ||
    typeof evidencePath !== 'string' ||
    !Array.isArray(paths) ||
    !paths.includes(evidencePath) ||
    !paths.every(
      (path): path is string =>
        typeof path === 'string' &&
        path.startsWith('evidence/') &&
        path
          .split('/')
          .every((segment) => /^[\w.-]+$/.test(segment) && segment !== '.' && segment !== '..')
    )
  ) {
    throw new Error('Review requires a matching predecessor deliverable and evidence gate');
  }

  const requiredEvidence = Object.freeze([...new Set<string>(paths)]);
  return {
    workflowId: design.workflow_id,
    stepId: review.task_id,
    predecessorStepId: predecessor.task_id,
    requiredEvidence,
    review,
    predecessor,
    evidencePath,
    canStart: (predecessorDone: boolean, hasEvidence: (path: string) => Promise<boolean>) =>
      canStartEvidenceBackedReview(requiredEvidence, predecessorDone, hasEvidence),
  };
}
