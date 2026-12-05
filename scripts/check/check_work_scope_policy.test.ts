import { describe, expect, it } from 'vitest';
import { collectWorkScopePolicyViolations } from './check_work_scope_policy.js';
import { loadWorkScopePolicy } from '@agent/core/workforce/work-scope-decision';

describe('check_work_scope_policy', () => {
  it('accepts the bundled policy when every mandatory trigger is reachable', () => {
    expect(collectWorkScopePolicyViolations(loadWorkScopePolicy())).toEqual([]);
  });

  it('reports a declared mandatory trigger without an emitter', () => {
    const policy = loadWorkScopePolicy();
    expect(
      collectWorkScopePolicyViolations({
        ...policy,
        mandatory_triggers: [...policy.mandatory_triggers, 'unwired_trigger'],
      })
    ).toEqual([
      'work-scope-policy: mandatory trigger "unwired_trigger" has no reachable emitter in work-scope-decision.ts',
    ]);
  });

  it('keeps the light-lane rule non-promoting, behind mandatory triggers and the floor', () => {
    const policy = loadWorkScopePolicy();
    const lightLane = policy.rules.find((rule) => rule.when?.light_lane === true);
    expect(lightLane?.id).toBe('light-lane-accumulation-pass-through');
    const others = policy.rules.filter((rule) => rule !== lightLane);
    const accumulationAt = others.findIndex((rule) => rule.id === 'accumulation-trigger-promotion');
    const misplaced = [
      ...others.slice(0, accumulationAt + 1),
      {
        ...lightLane!,
        promotion_required: true,
        when: { light_lane: true, minimum_catalog_shapes: ['mission' as const] },
      },
      ...others.slice(accumulationAt + 1),
    ];
    expect(collectWorkScopePolicyViolations({ ...policy, rules: misplaced })).toEqual([
      'work-scope-policy: light-lane rule "light-lane-accumulation-pass-through" must not promote',
      'work-scope-policy: light-lane rule "light-lane-accumulation-pass-through" must require mandatory_trigger_present: false',
      'work-scope-policy: light-lane rule "light-lane-accumulation-pass-through" must not name catalog shapes (the floor is never demoted)',
      'work-scope-policy: light-lane rule "light-lane-accumulation-pass-through" must come before accumulation promotion',
    ]);
  });
});
