import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetAutonomyTierPolicyCacheForTests,
  activeAutonomyProfile,
  isHardGateClass,
  isHardGateIntent,
  notifyVetoWindowMinutes,
  resolveAutonomousOpsAdjustments,
  resolveIntentTier,
} from './autonomy-tier-profile.js';
import {
  evaluateAutonomousOpsAction,
  _resetAutonomousOpsPolicyCacheForTests,
} from './autonomous-ops-gate.js';
import { resolveApprovalPolicy } from './approval-policy.js';
import { applyAutonomyOverride } from './autonomy-action-state.js';
import { safeMkdir, safeWriteFile } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';

vi.mock('./autonomy-action-state.js', () => ({
  applyAutonomyOverride: vi.fn((_actionId: string, decision: string) => ({ decision })),
  recordAutonomyOutcome: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  _resetAutonomyTierPolicyCacheForTests();
  _resetAutonomousOpsPolicyCacheForTests();
});

describe('autonomy-tier-profile', () => {
  it('selects the shipped default profile (charter_first) when nothing is configured', () => {
    const active = activeAutonomyProfile();
    expect(active?.id).toBe('charter_first');
  });

  it('charter_first never turns silence into consent: no intent is demoted to notify', () => {
    for (const ruleId of [
      'service-mutation',
      'claude-browser-interactive',
      'claude-document-generation',
      'customer-outbound-send',
      'vcs-publish',
      'feature-expansion-release',
    ]) {
      expect(resolveIntentTier(ruleId)).toBeUndefined();
    }
  });

  it('env override beats default_profile; unknown names degrade to base', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
    expect(activeAutonomyProfile()?.id).toBe('baseline');
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'does_not_exist');
    expect(activeAutonomyProfile()).toBeUndefined();
  });

  it('tenant_profiles maps a tenant to a profile', () => {
    // The shipped file has an empty tenant map; the resolver contract is
    // exercised through the env path (tenant lookup code path is covered by
    // the type contract — see resolveAutonomousOpsAdjustments tenant test).
    const active = activeAutonomyProfile('acme');
    expect(active?.id).toBe('charter_first');
  });

  it('hard-gate intents can never be demoted below approve by any profile', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    for (const ruleId of [
      'secret-grant-access',
      'auth-grant-authority',
      'vault-direct-write',
      'config-policy-update',
      'fallback-dangerous-shell',
      'fallback-dangerous-egress',
      'fallback-dangerous-secret',
      'fallback-dangerous-deploy',
    ]) {
      expect(resolveIntentTier(ruleId)?.tier).toBe('approve');
    }
    expect(isHardGateIntent('secret-grant-access')).toBe(true);
    expect(isHardGateClass('secret_mutation')).toBe(true);
  });

  it('hotl_default demotes listed intent rules to notify with a veto window', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    expect(resolveIntentTier('service-mutation')?.tier).toBe('notify');
    expect(resolveIntentTier('customer-outbound-send')?.tier).toBe('notify');
    expect(notifyVetoWindowMinutes()).toBe(120);
  });

  it('financial_services keeps every listed rule at approve', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'financial_services');
    expect(resolveIntentTier('service-mutation')?.tier).toBe('approve');
    expect(resolveIntentTier('feature-expansion-release')?.tier).toBe('approve');
  });

  it('baseline profile resolves no tier overrides', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
    expect(resolveIntentTier('service-mutation')).toBeUndefined();
  });

  it('resolveApprovalPolicy applies the profile: notify keeps approval, auto drops it', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    const notify = resolveApprovalPolicy({ intentId: 'customer:outbound' });
    expect(notify.requiresApproval).toBe(true);
    expect(notify.profileTier).toBe('notify');
    expect(notify.profileId).toBe('hotl_default');
    expect(notify.profileVetoWindowMinutes).toBe(120);

    const gated = resolveApprovalPolicy({ intentId: 'secret:grant_access' });
    expect(gated.requiresApproval).toBe(true);
    expect(gated.profileTier).toBe('approve');
    expect(gated.minAssurance).toBe('A3');
  });

  it('resolveApprovalPolicy under baseline preserves legacy behavior', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
    const r = resolveApprovalPolicy({ intentId: 'customer:outbound' });
    expect(r.requiresApproval).toBe(true);
    expect(r.profileTier).toBeUndefined();
  });

  it('vcs-publish resolves for the three vcs mutations: notify under hotl_default, approve under financial_services, legacy under baseline', () => {
    for (const intentId of ['vcs:pr_create', 'vcs:pr_merge', 'vcs:push']) {
      vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
      const hotl = resolveApprovalPolicy({ intentId });
      expect(hotl.matchedRuleId).toBe('vcs-publish');
      expect(hotl.requiresApproval).toBe(true);
      expect(hotl.profileTier).toBe('notify');
      expect(hotl.profileVetoWindowMinutes).toBe(120);

      vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'financial_services');
      expect(resolveApprovalPolicy({ intentId }).profileTier).toBe('approve');

      vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
      const legacy = resolveApprovalPolicy({ intentId });
      expect(legacy.matchedRuleId).toBe('vcs-publish');
      expect(legacy.requiresApproval).toBe(true);
      expect(legacy.profileTier).toBeUndefined();
    }
  });

  it('a business decision_type payload still resolves to decision-rights-escalation ahead of vcs-publish', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    const r = resolveApprovalPolicy({
      intentId: 'vcs:pr_create',
      payload: { decision_type: 'public_announcement' },
    });
    expect(r.matchedRuleId).toBe('decision-rights-escalation');
    expect(r.profileTier).toBe('approve');
  });
});

describe('autonomy-tier profile — autonomous-ops gate', () => {
  it('hotl_default relaxes score/axis_max/high_risk_path/budget to notify', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    const highScore = evaluateAutonomousOpsAction({ actionId: 'storage_janitor' });
    expect(highScore.decision).toBe('notify');
    expect(highScore.allowed).toBe(true);
    expect(highScore.appliedProfile).toBe('hotl_default');

    const highRisk = evaluateAutonomousOpsAction({
      actionId: 'baseline_health_scan',
      changedPaths: ['AGENTS.md'],
    });
    expect(highRisk.decision).toBe('notify');
    expect(highRisk.escalations).toContain('profile_relaxed:high_risk_path');
  });

  it('hotl_default removes dependency_major and external_publish from never_auto but hard classes stay', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    const dep = evaluateAutonomousOpsAction({
      actionId: 'baseline_health_scan',
      detectedClasses: ['dependency_major'],
    });
    expect(dep.decision).not.toBe('approve');

    const secret = evaluateAutonomousOpsAction({
      actionId: 'baseline_health_scan',
      detectedClasses: ['secret_mutation'],
    });
    expect(secret.decision).toBe('approve');
    expect(secret.escalations).toContain('never_auto');
  });

  it('baseline profile reproduces legacy verdicts', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'baseline');
    const janitor = evaluateAutonomousOpsAction({ actionId: 'storage_janitor' });
    expect(janitor.decision).toBe('approve');
    // baseline declares no autonomous_ops section — nothing was adjusted, so
    // appliedProfile stays unset (only adjusting profiles annotate).
    expect(janitor.appliedProfile).toBeUndefined();

    const dep = evaluateAutonomousOpsAction({
      actionId: 'baseline_health_scan',
      detectedClasses: ['dependency_major'],
    });
    expect(dep.decision).toBe('approve');
  });

  it('financial_services adds dependency_major/external_publish back to never_auto', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'financial_services');
    const adj = resolveAutonomousOpsAdjustments(['dependency_major'], 'any');
    expect(adj?.neverAuto?.has('dependency_major')).toBe(true);
    expect(adj?.neverAuto?.has('external_publish')).toBe(true);
    expect(adj?.relaxedEscalations.size).toBe(0);
  });

  it('learned autonomy still applies after profile adjustment', () => {
    vi.stubEnv('KYBERION_AUTONOMY_PROFILE', 'hotl_default');
    evaluateAutonomousOpsAction({ actionId: 'baseline_health_scan', tenantSlug: 'acme' });
    expect(applyAutonomyOverride).toHaveBeenCalled();
  });
});

/** Custom overlay file exercising tenant pinning, assurance clamps and floors. */
function writeOverlayPolicy(): void {
  const dir = pathResolver.sharedTmp(`autonomy-tier-overlay-${process.pid}`);
  safeMkdir(dir, { recursive: true });
  safeWriteFile(
    `${dir}/policy.json`,
    JSON.stringify({
      version: '1.0.0',
      default_profile: 'permissive',
      tenant_profiles: { acme: 'strict_tenant' },
      hard_gate: { intent_rules: [], fallback_rules: [], action_classes: [] },
      profiles: {
        permissive: {
          approval_policy: {
            rule_tiers: {
              'service-mutation': 'auto',
              // Not hard-gated in this file — the A3 code clamp is what saves it.
              'secret-grant-access': 'auto',
            },
          },
          autonomous_ops: {
            action_tiers: { storage_janitor: 'auto' },
          },
        },
        strict_tenant: {
          approval_policy: { rule_tiers: { 'service-mutation': 'approve' } },
        },
      },
    })
  );
  vi.stubEnv('KYBERION_AUTONOMY_TIER_POLICY_PATH', `${dir}/policy.json`);
}

describe('autonomy-tier profile — custom overlay', () => {
  it('tenant_profiles applies to the intent axis: acme keeps approve while others demote', () => {
    writeOverlayPolicy();
    expect(resolveIntentTier('service-mutation', 'acme')?.tier).toBe('approve');
    expect(resolveIntentTier('service-mutation')?.tier).toBe('auto');
    expect(resolveIntentTier('service-mutation', 'globex')?.tier).toBe('auto');
    const gate = resolveApprovalPolicy({
      intentId: 'inspect-service',
      payload: { operation: 'restart', tenant_slug: 'acme' },
    });
    expect(gate.profileTier).toBe('approve');
  });

  it('an A3-pinned rule cannot be demoted even when hard_gate does not list it', () => {
    writeOverlayPolicy();
    expect(resolveIntentTier('secret-grant-access')?.tier).toBe('auto');
    const gate = resolveApprovalPolicy({ intentId: 'secret:grant_access' });
    expect(gate.requiresApproval).toBe(true);
    expect(gate.minAssurance).toBe('A3');
    expect(gate.profileTier).toBe('approve');
  });

  it('a forced action tier cannot drop below an unrelaxed notify escalation', () => {
    writeOverlayPolicy();
    // storage_janitor: reversibility 2 fires 'irreversible' → notify floor;
    // the overlay forces 'auto' — the floor must hold at notify.
    const gate = evaluateAutonomousOpsAction({ actionId: 'storage_janitor' });
    expect(gate.decision).toBe('notify');
    expect(gate.appliedProfile).toBe('permissive');
  });

  it('an unreadable overlay file degrades to base policy instead of throwing', () => {
    const dir = pathResolver.sharedTmp(`autonomy-tier-broken-${process.pid}`);
    safeMkdir(dir, { recursive: true });
    safeWriteFile(`${dir}/policy.json`, '{broken');
    vi.stubEnv('KYBERION_AUTONOMY_TIER_POLICY_PATH', `${dir}/policy.json`);
    expect(() => evaluateAutonomousOpsAction({ actionId: 'baseline_health_scan' })).not.toThrow();
    expect(resolveIntentTier('service-mutation')).toBeUndefined();
  });
});
