import { pathResolver } from '../path-resolver.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { assertSafeRepositoryPath } from '../secure-io.js';

export type AutonomousOpsDecision = 'auto' | 'notify' | 'approve';
export type AutonomousOpsMode = 'apply' | 'dry_run';
export type AutonomousOpsAxisId = 'scope' | 'reversibility' | 'sensitivity' | 'confidence';

export type AutonomousOpsRequiredEvidence = 'ci_green' | 'tests_green' | 'cross_provider_review';

export interface AutonomousOpsActionPolicy {
  title: string;
  description: string;
  axis_scores: Record<AutonomousOpsAxisId, number>;
  budget_cap_tokens?: number;
  action_class?: string;
  veto_window_minutes?: number;
  max_attempts?: number;
  required_evidence?: AutonomousOpsRequiredEvidence[];
  shadow?: boolean;
}

export interface AutonomousOpsPolicy {
  version: string;
  decision_thresholds: {
    auto_max_score: number;
    notify_max_score: number;
  };
  axis_weights: Record<AutonomousOpsAxisId, number>;
  high_risk_paths?: string[];
  never_auto?: string[];
  active_hours?: { start: string; end: string; timezone: string };
  actions: Record<string, AutonomousOpsActionPolicy>;
  tenant_overrides?: Record<
    string,
    {
      actions?: Record<string, Partial<AutonomousOpsActionPolicy>>;
    }
  >;
}

const DEFAULT_POLICY_PATH = pathResolver.knowledge('product/governance/autonomous-ops-policy.json');

function getPolicyPath(): string {
  return assertSafeRepositoryPath(
    getRegisteredEnvText('KYBERION_AUTONOMOUS_OPS_POLICY_PATH')?.trim() || DEFAULT_POLICY_PATH,
    { allowMissingLeaf: true }
  );
}

const autonomousOpsPolicyCatalog = defineCatalog<AutonomousOpsPolicy>({
  id: 'autonomous-ops-policy',
  path: getPolicyPath,
  schema: pathResolver.knowledge('product/schemas/autonomous-ops-policy.schema.json'),
});

export function _resetAutonomousOpsPolicyCacheForTests(): void {
  autonomousOpsPolicyCatalog.reset();
}

export function getAutonomousOpsPolicy(): AutonomousOpsPolicy {
  return autonomousOpsPolicyCatalog.load();
}
