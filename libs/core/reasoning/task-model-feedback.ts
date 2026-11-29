import { createHash } from 'node:crypto';
import { createLogger } from '../logger.js';
import {
  loadScopedModelPerformanceIndex,
  MODEL_PERFORMANCE_MIN_SAMPLES,
  modelRoleQualityScore,
  type ModelPerformanceScope,
  type ModelRolePerformance,
} from './model-performance-index.js';
import { loadReasoningLevelPolicy, type TaskModelPhaseKind } from './reasoning-level-policy.js';
import {
  loadModelRegistry,
  type ModelRegistryEntry,
  type TaskModelHint,
} from './reasoning-model-routing.js';

const logger = createLogger('task-model-feedback');
const COST = { low: 0, medium: 1, high: 2, very_high: 3 };
const LATENCY = { low: 0, medium: 1, high: 2 };

function eligiblePeer(
  base: ModelRegistryEntry,
  model: ModelRegistryEntry,
  phase: TaskModelPhaseKind
) {
  const fit = phase === 'implement' || phase === 'mechanical' ? 'coding' : 'analysis';
  return (
    model.status === 'approved' &&
    model.provider === base.provider &&
    model.tier === base.tier &&
    model.role_fit[fit] !== 'not_recommended' &&
    (base.role_fit[fit] !== 'primary' || model.role_fit[fit] === 'primary') &&
    base.cost_band &&
    model.cost_band &&
    COST[model.cost_band] <= COST[base.cost_band] &&
    base.latency_band &&
    model.latency_band &&
    LATENCY[model.latency_band] <= LATENCY[base.latency_band] &&
    (base.capability_tags || []).every((tag) => model.capability_tags?.includes(tag))
  );
}

function samples(performance?: ModelRolePerformance) {
  return performance ? performance.samples + performance.feedback_samples : 0;
}

export interface TaskModelFeedbackContext {
  scope: ModelPerformanceScope;
  teamRole: string;
  phase: TaskModelPhaseKind;
  /** Optional intersection with models advertised for this actor and its required capabilities. */
  availableModels?: ReadonlySet<string>;
  /** Stable per WorkItem, and supplied only on explicitly low-risk first attempts. */
  trialKey?: string;
}

export function readTaskModelFeedback(
  scope: ModelPerformanceScope
): Record<string, ModelRolePerformance> {
  try {
    return loadScopedModelPerformanceIndex(scope);
  } catch {
    logger.debug('Scoped model feedback unavailable; using the policy model.');
    return {};
  }
}

/** Resolve only the model dimension of an automatic task hint after policy and retry floors. */
export function applyTaskModelFeedback(
  hint: TaskModelHint,
  context: TaskModelFeedbackContext,
  snapshot?: Record<string, ModelRolePerformance>
): TaskModelHint {
  const policy = loadReasoningLevelPolicy().task_model_routing?.feedback;
  if (!policy || !context.teamRole) return hint;
  const models = loadModelRegistry().models;
  const base = models.find((m) => m.model_id === hint.model_id);
  if (!base || base.status !== 'approved' || base.tier !== hint.tier) return hint;
  const evidence = snapshot ?? readTaskModelFeedback(context.scope);
  const role = context.teamRole.trim().toLowerCase();
  const history = (id: string) => evidence[`${id.toLowerCase()}|${role}`];
  const observed = history(base.model_id);
  // The unmeasured incumbent keeps a neutral prior. Equal scores always keep policy order.
  const baseQuality =
    samples(observed) >= MODEL_PERFORMANCE_MIN_SAMPLES ? modelRoleQualityScore(observed) : 0.5;
  const peers = models.filter(
    (m) =>
      m !== base &&
      (!context.availableModels || context.availableModels.has(m.model_id)) &&
      eligiblePeer(base, m, context.phase)
  );
  let best = base;
  let quality = baseQuality;
  for (const peer of peers) {
    const record = history(peer.model_id);
    if (samples(record) < MODEL_PERFORMANCE_MIN_SAMPLES) continue;
    const score = modelRoleQualityScore(record);
    if (score > quality && score - baseQuality + Number.EPSILON >= policy.minimum_gain) {
      best = peer;
      quality = score;
    }
  }
  // Bounded trials let newly approved models earn real evidence. Hash the work id so
  // replays never spend extra comparison calls and retries keep their own floor.
  if (
    context.trialKey &&
    policy.low_risk_trial_interval &&
    history(best.model_id)?.samples >= MODEL_PERFORMANCE_MIN_SAMPLES
  ) {
    const seed = createHash('sha256').update(context.trialKey).digest();
    if (seed.readUInt32BE(0) % policy.low_risk_trial_interval === 0) {
      const trialCandidates =
        !context.availableModels || context.availableModels.has(base.model_id)
          ? [base, ...peers]
          : peers;
      const unproven = trialCandidates.filter(
        (m) => samples(history(m.model_id)) < MODEL_PERFORMANCE_MIN_SAMPLES
      );
      if (unproven.length) {
        const trial = unproven[seed.readUInt32BE(4) % unproven.length]!;
        return {
          ...hint,
          model_id: trial.model_id,
          route_reason: `${hint.route_reason}; ${role}: bounded low-risk trial, ${best.model_id} -> ${trial.model_id}`,
        };
      }
    }
  }
  if (best === base) return hint;
  const reason = `observed role quality ${quality.toFixed(2)} over ${samples(history(best.model_id))} observations`;
  return {
    ...hint,
    model_id: best.model_id,
    route_reason: `${hint.route_reason}; ${role}: ${reason}, ${base.model_id} -> ${best.model_id}`,
  };
}
