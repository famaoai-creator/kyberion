import { currentScopeEnvelope, runtimeScopeIdentity } from '@agent/core/scope-envelope';
import { loadPipelineRunJournal } from '@agent/core/pipeline/pipeline-run-journal';
import { missionPathOrNull } from '@agent/core/mission-lookup';
import { findMissionPath } from '@agent/core/path-resolver';
import { verifiedPersonalFeedbackScope } from './personal-feedback-scope.js';

export function loadScopedPipelineResult(runId: string) {
  const scope = currentScopeEnvelope()?.identity ?? runtimeScopeIdentity();
  const personalFeedbackScope =
    scope.tier === 'personal' ? verifiedPersonalFeedbackScope() : undefined;
  const notFound = () => new Error('[PIPELINE_RESULT] Run not found in the selected scope');
  if (scope.tier === 'personal' && !personalFeedbackScope) throw notFound();
  let journal: ReturnType<typeof loadPipelineRunJournal>;
  try {
    if (scope.mission_id && !missionPathOrNull(findMissionPath, scope.mission_id)) throw notFound();
    // CLI runs inside a mission are journaled under that mission's evidence.
    const partition = scope.mission_id
      ? undefined
      : { tier: scope.tier, tenantSlug: scope.tenant_slug };
    journal = loadPipelineRunJournal(runId, scope.mission_id, partition);
  } catch {
    throw notFound();
  }
  const authority = journal.started?.execution_authority;
  const stored = authority?.scope;
  if (personalFeedbackScope && authority?.nhi_id !== personalFeedbackScope.owner_nhi) {
    throw notFound();
  }
  const scopeKeys = [
    'tier',
    'tenant_slug',
    'organization_id',
    'project_id',
    'mission_id',
    'task_id',
    'session_id',
    'viewer_principal',
    'customer_stance',
    'work_shape',
  ] as const;
  if (!stored || scopeKeys.some((key) => stored[key] !== scope[key])) throw notFound();
  return { journal, scope: stored, feedbackScope: personalFeedbackScope ?? stored };
}
