import {
  type ReasoningPayloadScope,
  type ReasoningTrainingUse,
} from '@agent/core/reasoning/reasoning-egress-scope';

/**
 * Training-use posture a pipeline run declares at the mission boundary.
 *
 * Everything a confidential mission's pipeline hands a model is that tenant's
 * working material: like peer auto-reply drafting it may reach a provider the
 * tenant attested as no-training (the gate still requires that attestation).
 * Personal material stays on this host. Public runs are not scoped at all.
 */
export function pipelinePayloadTrainingUse(
  tier: ReasoningPayloadScope['tier']
): ReasoningTrainingUse {
  return tier === 'public'
    ? 'training_eligible'
    : tier === 'personal'
      ? 'local_only'
      : 'no_training';
}

/** A trusted payload scope as supplied or replayed from a run journal (training_use may predate the field). */
export type PipelinePayloadScopeInput = Omit<ReasoningPayloadScope, 'training_use' | 'tier'> & {
  tier: ReasoningPayloadScope['tier'];
  training_use?: ReasoningTrainingUse;
};

export function withPipelineTrainingUse(scope: PipelinePayloadScopeInput): ReasoningPayloadScope {
  return {
    ...scope,
    training_use: scope.training_use ?? pipelinePayloadTrainingUse(scope.tier),
  };
}
