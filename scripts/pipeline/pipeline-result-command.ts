export async function runPipelineResultCommand(
  runId: string,
  outcome: 'helpful' | 'missed' | undefined,
  check: boolean,
  print: (value: unknown) => void
): Promise<void> {
  const { loadScopedPipelineResult } = await import('../lib/scoped-pipeline-result.js');
  const { journal, scope: stored, feedbackScope } = loadScopedPipelineResult(runId);
  const status = journal.finished?.status ?? (journal.suspended ? 'suspended' : 'running');
  const { detectCliAgentPrincipal, resolveCliOperatorIdentity } =
    await import('@agent/core/governance/cli-operator-principal');
  const operator = resolveCliOperatorIdentity({ tenantSlug: stored.tenant_slug });
  const eligibility = !journal.finished
    ? 'run_pending'
    : detectCliAgentPrincipal()
      ? 'human_operator_required'
      : !operator.principalId
        ? 'operator_identity_required'
        : stored.tenant_slug && !operator.tenantRole
          ? 'tenant_membership_required'
          : 'available';
  if (outcome && eligibility !== 'available')
    throw new Error(`[PIPELINE_RESULT] Evaluation unavailable: ${eligibility}`);
  const resultArgv = ['pnpm', 'pipeline', '--result', journal.run_id, '--json'];
  const feedbackActions =
    eligibility === 'available'
      ? Object.fromEntries(
          ['helpful', 'missed'].map((outcome) => [
            outcome,
            ['pnpm', 'pipeline', '--result', journal.run_id, '--outcome', outcome],
          ])
        )
      : undefined;
  const feedback =
    outcome && !check
      ? (await import('@agent/core/execution-feedback')).submitExecutionFeedback(
          {
            scenario_id: `pipeline:${journal.started?.pipeline_id}`,
            intent_id: 'pipeline-result',
            correlation_id: journal.run_id,
            surface: 'pipeline',
            outcome: outcome === 'helpful' ? 'satisfied' : 'dissatisfied',
            source: 'operator',
            scope: feedbackScope,
          },
          { procedureId: journal.started?.pipeline_id, replaceCorrelated: true }
        )
      : undefined;
  print({
    run_id: journal.run_id,
    status,
    pipeline_id: journal.started?.pipeline_id,
    ...(status === 'suspended'
      ? journal.suspended?.await_kind === 'state'
        ? { waiting_for: 'state_change' }
        : {
            waiting_for: 'approval',
            resume_argv: ['pnpm', 'pipeline', '--resume', journal.run_id],
          }
      : {}),
    evaluation_eligibility: eligibility,
    ...(eligibility === 'run_pending' ? { refresh_argv: resultArgv } : {}),
    feedback_actions: feedbackActions,
    ...(outcome && check ? { evaluation_status: 'dry_run' } : {}),
    feedback:
      stored.tier === 'personal' && feedback?.review_argv
        ? { ...feedback, review_argv: [...feedback.review_argv, '--personal'] }
        : feedback,
  });
}
