/** Shared types for browser-operator Muse-flow delegation. */
import type {
  HumanActuationKind,
  HumanActuationPause,
} from '@agent/core/contracts/human-actuation';
import { BROWSER_CONTROL_ROOT_PATH } from '@agent/core/foundation/runtime-state-roots';

export const BROWSER_OPERATOR_DELEGATION_ROOT = `${BROWSER_CONTROL_ROOT_PATH}/delegations`;
export const BROWSER_OPERATOR_SPECIALIST_ID = 'browser-operator' as const;
export const BROWSER_OPERATOR_BRIEF_VERSION = 1 as const;

export type { HumanActuationKind };

export type BrowserOperatorJobStatus =
  | 'queued'
  | 'running'
  | 'question'
  | 'awaiting_confirm'
  | 'awaiting_human_actuation'
  | 'blocked'
  | 'done'
  | 'cancelled';

/** Upper bounds a brief may declare for its own budget (BR-P0-04). */
export const BROWSER_OPERATOR_BRIEF_MAX_STEPS_LIMIT = 100;
export const BROWSER_OPERATOR_BRIEF_TIMEOUT_SEC_LIMIT = 3600;

/**
 * Every field a brief may carry. The runtime validator rejects anything else
 * and `browser-operator-brief.schema.json` must list exactly these keys
 * (schema-parity test, BR-P0-02).
 */
export const BROWSER_OPERATOR_BRIEF_FIELDS = [
  'version',
  'goal',
  'constraints',
  'stop_conditions',
  'allowed_origins',
  'risk_ceiling',
  'report_fields',
  'notes',
  'max_steps',
  'timeout_sec',
] as const;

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
  /** Step budget for one drive; `run --max-steps` can only lower it (BR-P0-04). */
  max_steps?: number;
  /** Wall-clock budget (seconds) for one drive; exceeding it blocks the job with `timeout` (BR-P0-04). */
  timeout_sec?: number;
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
  /** The confirm is unusable after this instant, applied or not (BR-P2-04). */
  expires_at?: string;
  /** A gated step consumed this confirm; it authorizes exactly one step (BR-P2-04). */
  consumed_at?: string;
  /** Withdrawn by the operator before it was consumed (BR-P2-05). */
  withdrawn_at?: string;
}

/** Browser specialization of the shared HumanActuationPause contract (XC-01). */
export type BrowserOperatorHumanActuation = HumanActuationPause;

export interface BrowserOperatorCredentialUseEvent {
  handle_id: string;
  origin: string;
  username: string;
  used_at: string;
  role: 'login';
}

/** Recorded on an `automatic` recheck job. */
export interface BrowserOperatorRecheckAuthority {
  source: 'attended_operator' | 'standing_grant';
  /** `GRT-…` of the `browser.control.observe` grant when `source` is `standing_grant`. */
  grant_id?: string;
}

export interface BrowserOperatorHealthEvent {
  origin: string;
  outcome: 'done' | 'blocked' | 'awaiting_human_actuation' | 'awaiting_confirm' | 'cancelled';
  reason?: string;
  at: string;
}

/**
 * Where a drive stopped (BR-P4-08). Persisted on the job so a resumed `run`
 * continues step numbering instead of restarting at 1. No page content.
 */
export interface BrowserOperatorDriveCursor {
  /** Number of `run` invocations that drove this job. */
  runs: number;
  /** Steps completed across every run (the next run's step-id offset). */
  steps_run_total: number;
  last_step_id?: string;
  last_op?: string;
  last_status?: string;
  updated_at: string;
}

/**
 * Recorded on the SOURCE job of a recheck when a recheck of it paused for a
 * human (BR-P5-06). While active, automatic rechecks of that source are
 * skipped; it ends on handoff resume (`resumed_at`) or when the paused recheck
 * job leaves `awaiting_human_actuation` (cancel / report).
 */
export interface BrowserOperatorRecheckSuspension {
  /** The recheck job that opened the human-actuation pause. */
  by_job_id: string;
  /** Pause kind (`captcha`, `mfa`, …). */
  kind: string;
  suspended_at: string;
  resumed_at?: string;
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
  drive_cursor?: BrowserOperatorDriveCursor;
  /** Source job id when this job is an observe-only recheck (BR-P5). */
  recheck_of?: string;
  /** Who authorized an `automatic` recheck (BR-P5-05): an attended operator or a standing grant. No page content. */
  recheck_authority?: BrowserOperatorRecheckAuthority;
  /** Set when a recheck of this job paused for a human; see `BrowserOperatorRecheckSuspension`. */
  recheck_suspension?: BrowserOperatorRecheckSuspension;
}
