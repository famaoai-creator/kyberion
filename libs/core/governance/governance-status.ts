import { loadApprovalPolicy } from './approval-policy.js';
import { listApprovalRequests } from './approval-store-reader.js';
import { loadAllowedEgressDomains, loadEgressPolicy } from './egress-policy.js';
import { killSwitch } from './kill-switch.js';
import { policyEngine } from './policy-engine.js';
import { loadShellCommandPolicy } from '../shell/shell-command-policy.js';

export interface GovernanceControlSummary {
  kill_switch_monitoring: boolean;
  /** SA-05 Task 4: declared vs loaded so a silently shrunk policy file is visible. */
  policy_engine_loaded: number;
  policy_engine_declared: number;
  anomaly_agents: Array<{ agentId: string; anomalies: string[] }>;
  pending_approvals: number;
  /** Days since the oldest still-pending request; 0 when nothing is pending. */
  oldest_pending_approval_days: number;
  approval_rules: number;
  shell_allow_rules: number;
  shell_deny_rules: number;
  egress_mode: string;
  egress_allowlist_domains: number;
}

export function getGovernanceControlSummary(): GovernanceControlSummary {
  const approvalPolicy = loadApprovalPolicy();
  const shellPolicy = loadShellCommandPolicy();
  const egressPolicy = loadEgressPolicy();
  const pendingRequests = listApprovalRequests({ status: 'pending' });
  const pendingApprovals = pendingRequests.length;
  const oldestRequestedAtMs = Math.min(
    ...pendingRequests.map((request) => Date.parse(request.requestedAt ?? '') || Date.now())
  );
  const oldestPendingApprovalDays =
    pendingApprovals > 0 ? Math.max(0, (Date.now() - oldestRequestedAtMs) / 86_400_000) : 0;
  const approvalRules = approvalPolicy.rules?.length ?? 0;
  const shellAllowRules = shellPolicy.allowlist?.length ?? 0;
  const shellDenyRules = shellPolicy.denylist?.length ?? 0;
  const egressDomains = loadAllowedEgressDomains().length;

  const policyCounts = policyEngine.getPolicyCounts();
  return {
    kill_switch_monitoring: killSwitch.isMonitoring(),
    policy_engine_loaded: policyCounts.loaded,
    policy_engine_declared: policyCounts.declared,
    anomaly_agents: killSwitch.detectAnomalies(),
    pending_approvals: pendingApprovals,
    oldest_pending_approval_days: oldestPendingApprovalDays,
    approval_rules: approvalRules,
    shell_allow_rules: shellAllowRules,
    shell_deny_rules: shellDenyRules,
    egress_mode: egressPolicy.mode || 'warn',
    egress_allowlist_domains: egressDomains,
  };
}
