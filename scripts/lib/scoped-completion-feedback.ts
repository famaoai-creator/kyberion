import { currentScope } from '@agent/core/scope-context';
import {
  detectCliAgentPrincipal,
  resolveCliOperatorIdentity,
} from '@agent/core/governance/cli-operator-principal';
import type { MemoryScopeEnvelope } from '@agent/core/knowledge/memory-scope';
import { submitExecutionFeedback } from '@agent/core/execution-feedback';

export function scopedCompletionFeedback(input: {
  terminal: boolean;
  scope: MemoryScopeEnvelope;
  kind: 'mission' | 'track' | 'work_item' | 'artifact' | 'generation';
  id: string;
  revision?: string;
  argv: string[];
  outcome?: string;
}) {
  const selected = currentScope();
  const { scope, outcome } = input;
  const sameScope =
    selected.tier === scope.tier &&
    selected.tenant_slug === scope.tenant_slug &&
    selected.organization_id === scope.organization_id &&
    selected.project_id === scope.project_id &&
    (!selected.mission_id || selected.mission_id === scope.mission_id) &&
    (!selected.task_id || selected.task_id === scope.task_id) &&
    (!selected.session_id || selected.session_id === scope.session_id);
  const operator =
    input.terminal &&
    sameScope &&
    scope.tier !== 'personal' &&
    !detectCliAgentPrincipal() &&
    resolveCliOperatorIdentity({ tenantSlug: scope.tenant_slug });
  const available = operator && operator.principalId && (!scope.tenant_slug || operator.tenantRole);
  if (outcome && (!available || (outcome !== 'helpful' && outcome !== 'missed')))
    throw new Error(
      '[COMPLETION_FEEDBACK_UNAVAILABLE] Select the matching scope and a completed result'
    );
  if (!available) return {};
  if (outcome)
    return {
      feedback: submitExecutionFeedback(
        {
          scenario_id: input.kind + ':' + input.id,
          intent_id: input.kind + '-completion',
          correlation_id: input.revision ? input.id + '@' + input.revision : input.id,
          surface: 'cli',
          outcome: outcome === 'helpful' ? 'satisfied' : 'dissatisfied',
          source: 'operator',
          scope,
        },
        { replaceCorrelated: true }
      ),
    };
  return {
    feedback_actions: Object.fromEntries(
      ['helpful', 'missed'].map((value) => [value, [...input.argv, '--outcome', value]])
    ),
  };
}
