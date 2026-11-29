import type { WorkItem } from '../workforce/work-coordination.js';
import type { TierLevel } from '../types.js';
import type { TaskModelTier } from '../reasoning/reasoning-level-policy.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { readMissionTeamSelectionDispatch } from './mission-team-selection.js';
import {
  normalizeTaskModelRisk,
  raiseTaskModelHintToTier,
  resolveTaskModelHint,
  type TaskModelHint,
} from '../reasoning/reasoning-model-routing.js';
import { routeTaskWithJudgment } from '../task/task-routing-judgment.js';
import { applyTaskModelFeedback } from '../reasoning/task-model-feedback.js';
import {
  resolveObservedModelId,
  type ModelPerformanceScope,
} from '../reasoning/model-performance-index.js';
import { ensureJudgmentBackendsRegistered } from '../reasoning/judgment-provider-bootstrap.js';

export function getTeamRole(item: WorkItem): string | undefined {
  const metadata = item.metadata as Record<string, unknown> | undefined;
  const teamRole = metadata?.team_role;
  if (typeof teamRole === 'string' && teamRole.trim()) return teamRole.trim();
  return undefined;
}

export function getTaskModelHint(
  item: WorkItem,
  phaseKind: 'implement' | 'review' = 'implement',
  options: { minimumTier?: TaskModelTier } = {}
): TaskModelHint {
  const metadata = (item.metadata || {}) as Record<string, unknown>;
  const risk = typeof metadata.risk === 'string' ? metadata.risk : undefined;
  const estimatedScope =
    typeof metadata.estimated_scope === 'string' ? metadata.estimated_scope : undefined;
  const modelId =
    phaseKind === 'implement' && typeof metadata.model_id === 'string'
      ? resolveObservedModelId(metadata.model_id)
      : undefined;
  const hint = resolveTaskModelHint({
    phase_kind: phaseKind,
    ...(risk ? { risk } : {}),
    ...(estimatedScope ? { estimated_scope: estimatedScope } : {}),
    ...(modelId ? { model_id: modelId } : {}),
  });
  return options.minimumTier ? raiseTaskModelHintToTier(hint, options.minimumTier) : hint;
}

/**
 * `getTaskModelHint()` plus a judgment that may narrow the tier.
 *
 * The deterministic hint is the baseline and is never exceeded. A judgment
 * can only move it down, and dispatch's own escalation covers the case where
 * that was wrong — which is why this is the one judgment call site allowed to
 * act without a calibration fit. See `task-routing-judgment.ts`.
 *
 * Registers the judgment providers on first use
 * (`ensureJudgmentBackendsRegistered`): the built-in floor always, and the
 * opt-in providers listed in `KYBERION_JUDGMENT_PROVIDERS`. The floor cannot
 * answer the tier question, so this stays inert until an operator opts a
 * provider in; `KYBERION_TASK_ROUTING_JUDGMENT=off` turns it off even then.
 */
export async function getTaskModelHintAssisted(
  item: WorkItem,
  phaseKind: 'implement' | 'review' = 'implement',
  scope: { tier?: TierLevel; tenantSlug?: string; missionId?: string } = {}
): Promise<{ hint: TaskModelHint; baseline: TaskModelHint; downgraded: boolean }> {
  const metadata = (item.metadata || {}) as Record<string, unknown>;
  const minimumTier =
    metadata.routing_minimum_tier === 'small' ||
    metadata.routing_minimum_tier === 'standard' ||
    metadata.routing_minimum_tier === 'large'
      ? metadata.routing_minimum_tier
      : undefined;
  const teamRole = phaseKind === 'review' ? 'reviewer' : getTeamRole(item);
  const assignment =
    scope.missionId && teamRole
      ? readMissionTeamSelectionDispatch({ missionId: scope.missionId, teamRole })
      : undefined;
  const policyHint = getTaskModelHint(item, phaseKind);
  const pin =
    phaseKind === 'implement' && typeof metadata.model_id === 'string'
      ? metadata.model_id.trim()
      : undefined;
  if (pin && policyHint.model_id === resolveObservedModelId(pin)) {
    const hint = { ...policyHint, model_id: pin };
    return { hint, baseline: hint, downgraded: false };
  }
  const baseline = minimumTier ? raiseTaskModelHintToTier(policyHint, minimumTier) : policyHint;
  if (assignment?.requested_selection && assignment.requested_selection.mode !== 'auto') {
    if (assignment.modelId) {
      const model = resolveObservedModelId(assignment.modelId);
      const assigned = model
        ? resolveTaskModelHint({ phase_kind: phaseKind, model_id: model })
        : baseline;
      // The assignment has already passed role selection. Keep its native spelling
      // so the lifecycle can enforce the operator's exact configured model.
      const hint = {
        ...assigned,
        model_id: assignment.modelId,
        route_reason: `Mission role selection: ${assignment.modelId}`,
      };
      return { hint, baseline: hint, downgraded: false };
    }
    return { hint: baseline, baseline, downgraded: false };
  }
  let hint = baseline;
  const risk = normalizeTaskModelRisk(
    typeof metadata.risk === 'string' ? metadata.risk : undefined
  );
  const sensitive =
    phaseKind === 'review' ||
    risk === 'high' ||
    risk === 'approval_required' ||
    risk === 'high_stakes';
  if (!sensitive && getRegisteredEnvText('KYBERION_TASK_ROUTING_JUDGMENT') !== 'off') {
    ensureJudgmentBackendsRegistered();
    const result = await routeTaskWithJudgment({
      task: [item.title, item.description].filter(Boolean).join('\n'),
      baseline,
      phaseKind,
      ...(scope.tier ? { tier: scope.tier } : {}),
      ...(scope.tenantSlug ? { tenantSlug: scope.tenantSlug } : {}),
      ...(minimumTier ? { floorTier: minimumTier, requireCalibrated: true } : {}),
    });
    hint = result.hint;
  }
  if (scope.tier && scope.missionId && teamRole) {
    const evidenceScope: ModelPerformanceScope = {
      tier: scope.tier,
      mission_id: scope.missionId,
      tenant_slug: scope.tenantSlug,
    };
    hint = applyTaskModelFeedback(hint, {
      scope: evidenceScope,
      teamRole,
      phase: phaseKind,
      ...(phaseKind === 'implement' &&
      risk === 'low' &&
      !item.attempts?.length &&
      !minimumTier &&
      !metadata.last_dispatch_at &&
      !metadata.last_dispatch_attempt_id
        ? { trialKey: JSON.stringify([scope.missionId, item.item_id, teamRole]) }
        : {}),
    });
  }
  return {
    hint,
    baseline,
    downgraded: hint.tier !== baseline.tier,
  };
}
