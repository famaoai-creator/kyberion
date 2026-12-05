/**
 * Verify that every mandatory trigger declared by the work-scope policy has
 * a reachable emitter in the decision layer.
 *
 * This is intentionally a small policy/code boundary check: adding a policy
 * trigger without adding an explicit input path must fail before deployment.
 *
 * It also keeps the light lane narrow: a rule conditioned on `light_lane`
 * never promotes, requires that no mandatory trigger is present, names no
 * catalog shape (the floor is never demoted), and sits after
 * mandatory-trigger promotion and before accumulation promotion.
 */
import {
  DERIVABLE_MANDATORY_TRIGGER_IDS,
  loadWorkScopePolicy,
  type WorkScopePolicy,
  type WorkScopeRule,
} from '@agent/core/workforce/work-scope-decision';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

function collectLightLaneViolations(policy: WorkScopePolicy): string[] {
  const violations: string[] = [];
  const indexOf = (predicate: (rule: WorkScopeRule) => boolean) =>
    policy.rules.findIndex(predicate);
  const mandatoryIndex = indexOf((rule) => rule.when?.mandatory_trigger_present === true);
  const accumulationIndex = indexOf(
    (rule) => typeof rule.when?.accumulation_trigger_count_at_least === 'number'
  );
  policy.rules.forEach((rule, index) => {
    if (rule.when?.light_lane === undefined) return;
    const prefix = `work-scope-policy: light-lane rule "${rule.id}"`;
    if (rule.promotion_required) violations.push(`${prefix} must not promote`);
    if (rule.when.mandatory_trigger_present !== false)
      violations.push(`${prefix} must require mandatory_trigger_present: false`);
    if ((rule.when.minimum_catalog_shapes ?? []).length > 0)
      violations.push(`${prefix} must not name catalog shapes (the floor is never demoted)`);
    if (mandatoryIndex >= 0 && index < mandatoryIndex)
      violations.push(`${prefix} must come after mandatory-trigger promotion`);
    if (accumulationIndex >= 0 && index > accumulationIndex)
      violations.push(`${prefix} must come before accumulation promotion`);
  });
  return violations;
}

export function collectWorkScopePolicyViolations(policy: WorkScopePolicy): string[] {
  const derivable = new Set<string>(DERIVABLE_MANDATORY_TRIGGER_IDS);
  return [
    ...policy.mandatory_triggers
      .filter((trigger) => !derivable.has(trigger))
      .map(
        (trigger) =>
          `work-scope-policy: mandatory trigger "${trigger}" has no reachable emitter in work-scope-decision.ts`
      ),
    ...collectLightLaneViolations(policy),
  ];
}

export const runCheckWorkScopePolicy = defineScript({
  name: 'check:work-scope-policy',
  flags: [],
  run(context) {
    const policy = loadWorkScopePolicy();
    const violations = collectWorkScopePolicyViolations(policy);
    if (violations.length > 0) {
      throw new ScriptExitError(
        1,
        ['violations detected:', ...violations.map((violation) => `- ${violation}`)].join('\n')
      );
    }
    context.print(
      `[check:work-scope-policy] OK — ${policy.mandatory_triggers.length} mandatory trigger(s) are reachable`
    );
    return { violations };
  },
});

if (
  isDirectScript(import.meta.url, 'check_work_scope_policy.ts') ||
  isDirectScript(import.meta.url, 'check_work_scope_policy.js')
)
  void runCheckWorkScopePolicy();
