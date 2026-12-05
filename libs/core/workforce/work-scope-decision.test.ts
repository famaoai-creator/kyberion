import AjvModule from 'ajv';
import * as addFormatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { compileSchemaFromPath } from '../schema-loader.js';
import { pathResolver } from '../path-resolver.js';
import { safeReadFile, safeRmSync, safeWriteFile } from '../secure-io.js';
import { withoutSchemaMetadata } from '../testing/test-governance-payload.js';
import {
  loadWorkScopePolicy,
  resolveWorkScopeDecision,
  resolveWorkScopeSignalOptions,
} from './work-scope-decision.js';

const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

describe('work-scope-decision', () => {
  it('keeps read-only agenda requests at direct reply scope', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'direct_reply',
    });

    expect(decision.execution_shape).toBe('direct_reply');
    expect(decision.promotion_required).toBe(false);
    expect(decision.matched_rule_ids).toContain('catalog-floor-pass-through');
  });

  it('keeps schedule preparation as task session scope', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      stakeholderCount: 2,
    });

    expect(decision.execution_shape).toBe('task_session');
    expect(decision.promotion_required).toBe(false);
  });

  it('promotes multi-stakeholder approval work to mission scope', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      stakeholderCount: 4,
      approvalRequired: true,
    });

    expect(decision.execution_shape).toBe('mission');
    expect(decision.promotion_required).toBe(true);
    expect(decision.accumulation_triggers).toEqual(
      expect.arrayContaining(['stakeholder_count_3plus', 'approval_required'])
    );
  });

  it('keeps replayable PPTX theme import at pipeline scope until mission triggers appear', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'pipeline',
      replayOrVariantLikelihood: true,
    });

    expect(decision.execution_shape).toBe('pipeline');
    expect(decision.promotion_required).toBe(false);
    expect(decision.accumulation_triggers).toContain('replay_or_variant_likelihood');
  });

  it('promotes customer signoff to mission scope as a mandatory trigger', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      customerSignoff: true,
    });

    expect(decision.execution_shape).toBe('mission');
    expect(decision.promotion_required).toBe(true);
    expect(decision.mandatory_triggers).toContain('customer_signoff');
  });

  it('promotes a high-stakes action to mission scope as a mandatory trigger', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'direct_reply',
      highStakesAction: true,
    });

    expect(decision.execution_shape).toBe('mission');
    expect(decision.promotion_required).toBe(true);
    expect(decision.mandatory_triggers).toContain('high_stakes_action');
  });

  it('promotes two accumulation triggers to mission scope', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      artifactEstimate: 5,
      stakeholderCount: 3,
    });

    expect(decision.execution_shape).toBe('mission');
    expect(decision.promotion_required).toBe(true);
    expect(decision.accumulation_triggers).toEqual(
      expect.arrayContaining(['artifact_estimate_5plus', 'stakeholder_count_3plus'])
    );
  });

  it('does not promote on one accumulation trigger alone', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      artifactEstimate: 5,
    });

    expect(decision.execution_shape).toBe('task_session');
    expect(decision.promotion_required).toBe(false);
    expect(decision.accumulation_triggers).toEqual(['artifact_estimate_5plus']);
  });

  it('does not promote on accumulation triggers alone in the light lane', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      artifactEstimate: 5,
      stakeholderCount: 3,
      lightLane: true,
    });

    expect(decision.execution_shape).toBe('task_session');
    expect(decision.promotion_required).toBe(false);
    expect(decision.accumulation_triggers).toEqual(
      expect.arrayContaining(['artifact_estimate_5plus', 'stakeholder_count_3plus'])
    );
    expect(decision.matched_rule_ids).toContain('light-lane-accumulation-pass-through');
    expect(decision.matched_rule_ids).not.toContain('accumulation-trigger-promotion');
  });

  it('still promotes a mandatory trigger and keeps the mission floor in the light lane', () => {
    const mandatory = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      artifactEstimate: 5,
      stakeholderCount: 3,
      customerSignoff: true,
      lightLane: true,
    });
    expect(mandatory.execution_shape).toBe('mission');
    expect(mandatory.matched_rule_ids).toContain('mandatory-trigger-promotion');
    expect(mandatory.matched_rule_ids).not.toContain('light-lane-accumulation-pass-through');

    const floor = resolveWorkScopeDecision({ catalogMinimumShape: 'mission', lightLane: true });
    expect(floor.execution_shape).toBe('mission');
    expect(floor.matched_rule_ids).toContain('catalog-floor');
    expect(floor.matched_rule_ids).not.toContain('light-lane-accumulation-pass-through');
  });

  it('promotes on two accumulation triggers when the light lane is off or the policy has no light-lane rule', () => {
    const input = {
      catalogMinimumShape: 'task_session' as const,
      artifactEstimate: 5,
      stakeholderCount: 3,
    };
    expect(resolveWorkScopeDecision({ ...input, lightLane: false }).promotion_required).toBe(true);
    const policy = loadWorkScopePolicy();
    const withoutLightLane = {
      ...policy,
      rules: policy.rules.filter((rule) => rule.when?.light_lane === undefined),
    };
    expect(
      resolveWorkScopeDecision({ ...input, lightLane: true }, withoutLightLane).promotion_required
    ).toBe(true);
  });

  it('never takes the light lane from runtime context: a client value cannot demote', () => {
    const fromClient = resolveWorkScopeSignalOptions({
      light_lane: true,
      lightLane: true,
      work_scope_signals: { light_lane: true, lightLane: true },
    });
    expect(fromClient).not.toHaveProperty('lightLane');
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      artifactEstimate: 5,
      stakeholderCount: 3,
      ...fromClient,
    });
    expect(decision.promotion_required).toBe(true);
    expect(decision.matched_rule_ids).not.toContain('light-lane-accumulation-pass-through');
  });

  it('keeps normal promotion for approval-required work in the light lane', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'task_session',
      approvalRequired: true,
      stakeholderCount: 3,
      lightLane: true,
    });
    expect(decision.execution_shape).toBe('mission');
    expect(decision.matched_rule_ids).toContain('accumulation-trigger-promotion');
    expect(decision.matched_rule_ids).not.toContain('light-lane-accumulation-pass-through');
  });

  it('reads only explicit work-scope signals from runtime context', () => {
    expect(
      resolveWorkScopeSignalOptions({
        work_scope_signals: {
          external_audience: true,
          expected_continuation_beyond_session: true,
          cross_system_mutation: false,
          replay_or_variant_likelihood: true,
          high_stakes_action: true,
        },
        inferred_from_text: true,
      })
    ).toEqual({
      externalAudience: true,
      expectedContinuationBeyondSession: true,
      crossSystemMutation: false,
      replayOrVariantLikelihood: true,
      highStakesAction: true,
    });
  });

  it('never demotes a mission-level catalog minimum', () => {
    const decision = resolveWorkScopeDecision({
      catalogMinimumShape: 'mission',
    });

    expect(decision.execution_shape).toBe('mission');
    expect(decision.promotion_required).toBe(true);
    expect(decision.matched_rule_ids).toContain('catalog-floor');
  });

  it('loads the bundled policy and rejects invalid policy payloads', async () => {
    const root = process.cwd();
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(
      ajv,
      path.resolve(root, 'knowledge/product/schemas/work-scope-policy.schema.json')
    );
    const policy = withoutSchemaMetadata(
      JSON.parse(
        safeReadFile(path.resolve(root, 'knowledge/product/governance/work-scope-policy.json'), {
          encoding: 'utf8',
        }) as string
      )
    );

    expect(validate(policy)).toBe(true);
    expect(loadWorkScopePolicy().version).toBe('1.1.0');

    const invalidCatalogPath = pathResolver.sharedTmp('work-scope-policy-invalid.json');
    safeWriteFile(invalidCatalogPath, JSON.stringify({ version: 1 }));
    const invalidCatalog = defineCatalog<unknown>({
      id: 'work-scope-policy-test',
      path: invalidCatalogPath,
      schema: path.resolve(root, 'knowledge/product/schemas/work-scope-policy.schema.json'),
    });
    expect(() => invalidCatalog.load()).toThrow('Invalid catalog work-scope-policy-test');
    safeRmSync(invalidCatalogPath, { force: true });
  });
});
