/** Shared types for browser-operator Muse-flow delegation. */
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';

export const BROWSER_OPERATOR_DELEGATION_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/delegations`;
export const BROWSER_OPERATOR_SPECIALIST_ID = 'browser-operator' as const;
export const BROWSER_OPERATOR_BRIEF_VERSION = 1 as const;

export type BrowserOperatorJobStatus =
  | 'queued'
  | 'running'
  | 'question'
  | 'awaiting_confirm'
  | 'awaiting_human_actuation'
  | 'blocked'
  | 'done'
  | 'cancelled';

export type BrowserOperatorRoleId = 'browser' | 'login' | 'checkout';

export interface BrowserOperatorBrief {
  version: typeof BROWSER_OPERATOR_BRIEF_VERSION;
  goal: string;
  constraints: string[];
  stop_conditions: string[];
  allowed_origins: string[];
  risk_ceiling?: 'observe' | 'low';
  report_fields: string[];
  notes?: string;
}

export interface BrowserOperatorQuestion {
  question_id: string;
  text: string;
  asked_at: string;
  answer?: string;
  answered_at?: string;
}

export interface BrowserOperatorReport {
  status: 'done' | 'blocked' | 'question' | 'awaiting_confirm' | 'awaiting_human_actuation';
  summary: string;
  reported_at: string;
  fields?: Record<string, unknown>;
  question_id?: string;
  blocked_reason?: string;
  evidence_refs?: string[];
}

export interface BrowserOperatorRoleLease {
  role: BrowserOperatorRoleId;
  spawned_at: string;
  can_use_credentials: boolean;
  can_propose_confirm: boolean;
}

export interface BrowserOperatorPendingConfirm {
  content_hash: string;
  content: Record<string, unknown>;
  approval_request_id: string;
  proposed_at: string;
  applied_at?: string;
}

export interface BrowserOperatorHumanActuation {
  reason: string;
  resume_check: string;
  requested_at: string;
  resumed_at?: string;
  observation?: string;
}

export interface BrowserOperatorCredentialUseEvent {
  handle_id: string;
  origin: string;
  username: string;
  used_at: string;
  role: 'login';
}

export interface BrowserOperatorHealthEvent {
  origin: string;
  outcome: 'done' | 'blocked' | 'awaiting_human_actuation' | 'awaiting_confirm' | 'cancelled';
  reason?: string;
  at: string;
}

export interface BrowserOperatorJob {
  job_id: string;
  specialist_id: typeof BROWSER_OPERATOR_SPECIALIST_ID;
  status: BrowserOperatorJobStatus;
  brief: BrowserOperatorBrief;
  created_at: string;
  updated_at: string;
  requested_by: { actor_id: string; mission_id?: string };
  session_id?: string;
  active_role: BrowserOperatorRoleId;
  role_history: BrowserOperatorRoleLease[];
  questions: BrowserOperatorQuestion[];
  reports: BrowserOperatorReport[];
  final_report?: BrowserOperatorReport;
  pending_confirm?: BrowserOperatorPendingConfirm;
  human_actuation?: BrowserOperatorHumanActuation;
  credential_uses: BrowserOperatorCredentialUseEvent[];
  health: BrowserOperatorHealthEvent[];
}
