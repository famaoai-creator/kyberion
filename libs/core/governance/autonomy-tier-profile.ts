import { pathResolver } from '../path-resolver.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { assertSafeRepositoryPath, safeExistsSync } from '../secure-io.js';
import { createLogger } from '../logger.js';

const logger = createLogger('autonomy-tier-profile');

/**
 * HOTL autonomy tier profiles.
 *
 * A profile is governed data that adjusts the EFFECTIVE policy input of the
 * two approval gates — it never post-processes verdicts and can never beat
 * the file-level `hard_gate` set or the runtime floors (injection suspicion,
 * strict posture, mandatoryApproval, separation of duties, payloadHash).
 *
 * Tier vocabulary (shared with autonomous-ops): 'auto' = agent-closed with
 * audit only; 'notify' = bounded veto window (delivery-confirmed,
 * active-hours, silence=consent); 'approve' = the configured human gate.
 */
export type AutonomyTier = 'auto' | 'notify' | 'approve';

// 'irreversible' is intentionally absent: it only escalates to 'notify' and a
// notify floor can never be relaxed by a profile — listing it would promise a
// relaxation that cannot happen.
export type RelaxedEscalation =
  'score' | 'axis_max' | 'never_auto' | 'high_risk_path' | 'requested' | 'budget';

export interface AutonomyTierProfile {
  description?: string;
  /** Default veto-window minutes for notify-tier intent requests. */
  notify_veto_window_minutes?: number;
  approval_policy?: {
    /** rule id -> tier. 'approve' raises; 'notify'/'auto' demote (hard_gate wins). */
    rule_tiers?: Record<string, AutonomyTier>;
  };
  autonomous_ops?: {
    removed_never_auto?: string[];
    added_never_auto?: string[];
    relaxed_escalations?: RelaxedEscalation[];
    /** action id -> forced tier, applied after all rules (hard-class floor holds). */
    action_tiers?: Record<string, AutonomyTier>;
  };
}

export interface AutonomyTierPolicyFile {
  version: string;
  description?: string;
  default_profile: string;
  tenant_profiles?: Record<string, string>;
  /** Declared non-relaxable floor — required by schema so an overlay can never omit it. */
  hard_gate: {
    description?: string;
    intent_rules?: string[];
    fallback_rules?: string[];
    action_classes?: string[];
  };
  profiles: Record<string, AutonomyTierProfile>;
}

const DEFAULT_POLICY_PATH = pathResolver.knowledge('product/governance/autonomy-tier-policy.json');

function getPolicyPath(): string {
  return assertSafeRepositoryPath(
    getRegisteredEnvText('KYBERION_AUTONOMY_TIER_POLICY_PATH')?.trim() || DEFAULT_POLICY_PATH,
    { allowMissingLeaf: true }
  );
}

const autonomyTierPolicyCatalog = defineCatalog<AutonomyTierPolicyFile>({
  id: 'autonomy-tier-policy',
  path: getPolicyPath,
  schema: pathResolver.knowledge('product/schemas/autonomy-tier-policy.schema.json'),
});

export function _resetAutonomyTierPolicyCacheForTests(): void {
  autonomyTierPolicyCatalog.reset();
  warnedUnknownProfiles.clear();
  invalidPolicyWarned = false;
}

function tierPolicyFilePresent(): boolean {
  return safeExistsSync(getPolicyPath());
}

let invalidPolicyWarned = false;

/**
 * The raw policy file, or undefined when absent or unreadable. A missing or
 * invalid file resolves to "no profile" — the base policy, i.e. the strictest
 * behavior either gate knows. The overlay can only ever loosen a gate, so
 * treating an unreadable overlay as absent is the fail-closed direction; the
 * alternative (propagating the throw) would crash callers whose contract is a
 * verdict, not an exception.
 */
export function getAutonomyTierPolicy(): AutonomyTierPolicyFile | undefined {
  if (!tierPolicyFilePresent()) return undefined;
  try {
    return autonomyTierPolicyCatalog.load();
  } catch (error) {
    if (!invalidPolicyWarned) {
      invalidPolicyWarned = true;
      logger.warn(
        `autonomy-tier-policy.json unreadable — using base policy | next: fix the file (schema: knowledge/product/schemas/autonomy-tier-policy.schema.json) | evidence: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return undefined;
  }
}

const warnedUnknownProfiles = new Set<string>();

/**
 * Active profile selection: KYBERION_AUTONOMY_PROFILE env > tenant_profiles
 * > default_profile. An unknown name degrades to "no profile" (base
 * behavior) — a typo must never accidentally loosen a gate, and equally
 * must not corrupt the file-level defaults the deployment actually runs.
 */
export function activeAutonomyProfile(
  tenantSlug?: string
): { id: string; profile: AutonomyTierProfile } | undefined {
  const policy = getAutonomyTierPolicy();
  if (!policy) return undefined;
  const name =
    getRegisteredEnvText('KYBERION_AUTONOMY_PROFILE')?.trim() ||
    (tenantSlug ? policy.tenant_profiles?.[tenantSlug] : undefined) ||
    policy.default_profile;
  if (!name) return undefined;
  const profile = policy.profiles[name];
  if (!profile) {
    if (!warnedUnknownProfiles.has(name)) {
      warnedUnknownProfiles.add(name);
      logger.warn(
        `autonomy-tier profile '${name}' not declared in autonomy-tier-policy.json — using base policy | next: declare the profile or fix KYBERION_AUTONOMY_PROFILE | evidence: ${getPolicyPath()}`
      );
    }
    return undefined;
  }
  return { id: name, profile };
}

export function isHardGateIntent(ruleId: string | undefined): boolean {
  if (!ruleId) return false;
  const hard = getAutonomyTierPolicy()?.hard_gate;
  return (
    hard?.intent_rules?.includes(ruleId) === true || hard?.fallback_rules?.includes(ruleId) === true
  );
}

export function isHardGateClass(actionClass: string): boolean {
  return getAutonomyTierPolicy()?.hard_gate?.action_classes?.includes(actionClass) === true;
}

/**
 * The tier a profile assigns to an approval-policy rule, or undefined when
 * the profile does not name it. Hard-gate rule ids can only ever resolve to
 * 'approve' — the floor is applied here so every caller shares it.
 */
export function resolveIntentTier(
  ruleId: string | undefined,
  tenantSlug?: string
): { tier: AutonomyTier; profileId: string } | undefined {
  if (!ruleId) return undefined;
  const active = activeAutonomyProfile(tenantSlug);
  if (!active) return undefined;
  if (isHardGateIntent(ruleId)) {
    return { tier: 'approve', profileId: active.id };
  }
  const tier = active.profile.approval_policy?.rule_tiers?.[ruleId];
  return tier ? { tier, profileId: active.id } : undefined;
}

export interface AutonomousOpsProfileAdjustments {
  profileId: string;
  neverAuto: Set<string> | undefined;
  relaxedEscalations: Set<RelaxedEscalation>;
  actionTiers: Record<string, AutonomyTier>;
}

/**
 * The adjustments the active profile applies to the autonomous-ops gate's
 * effective policy: a never_auto set (base minus removed plus added, then
 * re-unioned with hard_gate classes so removal can never defeat the floor),
 * the escalation rules capped at 'notify', and per-action forced tiers.
 * Undefined when no profile is active or the profile touches nothing.
 */
export function resolveAutonomousOpsAdjustments(
  baseNeverAuto: readonly string[] | undefined,
  tenantSlug?: string
): AutonomousOpsProfileAdjustments | undefined {
  const active = activeAutonomyProfile(tenantSlug);
  const ops = active?.profile.autonomous_ops;
  if (!active || !ops) return undefined;
  const removed = new Set(ops.removed_never_auto ?? []);
  const added = new Set(ops.added_never_auto ?? []);
  const hard = new Set(getAutonomyTierPolicy()?.hard_gate?.action_classes ?? []);
  const neverAuto = new Set<string>();
  for (const cls of baseNeverAuto ?? []) {
    if (!removed.has(cls) || hard.has(cls)) neverAuto.add(cls);
  }
  for (const cls of added) neverAuto.add(cls);
  for (const cls of hard) neverAuto.add(cls);
  return {
    profileId: active.id,
    neverAuto,
    relaxedEscalations: new Set(ops.relaxed_escalations ?? []),
    actionTiers: ops.action_tiers ?? {},
  };
}

export const DEFAULT_NOTIFY_VETO_WINDOW_MINUTES = 60;
/** Silence=consent must last long enough to be a real objection window. */
export const MIN_NOTIFY_VETO_WINDOW_MINUTES = 5;

export function notifyVetoWindowMinutes(tenantSlug?: string): number {
  const minutes = activeAutonomyProfile(tenantSlug)?.profile.notify_veto_window_minutes;
  return typeof minutes === 'number' && Number.isFinite(minutes)
    ? Math.max(MIN_NOTIFY_VETO_WINDOW_MINUTES, minutes)
    : DEFAULT_NOTIFY_VETO_WINDOW_MINUTES;
}
