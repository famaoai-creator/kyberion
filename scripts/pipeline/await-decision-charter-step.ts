/**
 * `core:await_decision` under an accountability charter — the pipeline side.
 * Only an author-marked step (`charter_delegable: { decision_type }`) that does
 * not authorize another step's execution is offered to the scope's charter;
 * everything else returns null and the step asks a human as before.
 */
export async function decideAwaitDecisionStepUnderCharter(input: {
  params: Record<string, unknown>;
  targetStepId: string | undefined;
  runId: string | undefined;
  stepId: string;
}): Promise<Record<string, unknown> | null> {
  if (input.params.charter_delegable === undefined || input.targetStepId) return null;
  const { decideAwaitDecisionUnderCharter } =
    await import('@agent/core/pipeline/await-decision-charter');
  const { currentScope } = await import('@agent/core/scope-context');
  const scope = currentScope();
  const delegated = decideAwaitDecisionUnderCharter({
    params: input.params,
    authorizesExecution: false,
    scope: scope.tenant_slug
      ? { kind: 'organization', tenant_slug: scope.tenant_slug }
      : { kind: 'person' },
    runId: input.runId || 'pending',
    stepId: input.stepId,
  });
  if (!delegated) return null;
  return {
    status: 'approved',
    step_id: input.stepId,
    decided_by: delegated.responsible,
    charter_id: delegated.charterId,
    decision_type: delegated.decisionType,
  };
}
