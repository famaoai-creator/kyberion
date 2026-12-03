/**
 * libs/core/mission/mission-types.ts
 * Core type definitions for the Mission Controller.
 */

import type { MemberRole } from '../organization/member-registry.js';
import { STORAGE_DATA_TIERS, type StorageDataTier } from '../storage-layout.js';
import type { HandoffPacket } from '../mesh/handoff-packet.js';
import type { ArtifactKind } from '../workforce/artifact-registry.js';
import type { MissionClassification } from './mission-classification.js';
import type { WorkflowPhaseSpec } from './mission-workflow-catalog.js';

/**
 * FD-10 wave 1b (front-desk redesign plan §2.5 principle 4): the human
 * member who made a mission or memory decision (start/pause/cancel,
 * memory-approve/memory-reject). Minimal local shape — `libs/core/contracts/actor.ts`
 * (FD-10a, a concurrently developed sibling module) will eventually supply a
 * shared actor type; this interface is additive and does not depend on it.
 */
export type HumanDecidedByRole = Extract<MemberRole, 'owner' | 'approver' | 'viewer'>;

export interface MissionAcceptanceVerdictRecord {
  verdict: 'accepted' | 'accepted_with_edits' | 'reworked' | 'rejected';
  at: string;
  recorded_by: string;
  source: 'human' | 'relayed';
  decided_by?: HumanDecidedBy;
  note?: string;
}

export interface HumanDecidedBy {
  kind: 'human';
  /** `user:<member-id>` — never a bare id (plan §2.5 principle 1). */
  id: string;
  display_name?: string;
  role?: HumanDecidedByRole;
}

export interface MissionState {
  mission_id: string;
  requires_factory_project_delivery?: true;
  correlation_id?: string;
  origin_intent_id?: string;
  origin_utterance_ref?: string;
  /**
   * Free-string mission type. Kept for backward compatibility as a
   * classification hint and team-template key; `classification` below is the
   * authoritative record (MO-01).
   */
  mission_type?: string;
  /** Persisted policy-driven classification, resolved at creation (MO-01). */
  classification?: MissionClassification;
  /** Workflow/process template selected from the classification (MO-01). */
  process_template?: {
    workflow_id: string;
    pattern: string;
    phases: string[];
    /** Rich per-phase specs (gates, default tasks) when the catalog template declares them. */
    phase_specs?: WorkflowPhaseSpec[];
    /** Phase id the mission is currently executing (advanced by gate-pass). */
    current_phase?: string;
  };
  /**
   * IL-01: the original utterance and agreed goal from the surface intent,
   * threaded through mission promotion so verification/completion can be
   * reconciled against the real request (IL-04).
   */
  intent?: {
    source_text?: string;
    goal_summary?: string;
    success_condition?: string;
    outcome_ids?: string[];
  };
  /**
   * Harness accountability kernel P3: the requester's verdicts on what was
   * delivered, oldest first (`mission-acceptance.ts`). `silent` is derived,
   * never recorded; `source: relayed` means no human member was named.
   */
  acceptance_verdicts?: MissionAcceptanceVerdictRecord[];
  tenant_id?: string;
  /** Organization scope associated with the mission (legacy top-level field). */
  organization_id?: string;
  /**
   * Tenant slug for multi-tenant isolation (lowercase, ^[a-z][a-z0-9-]{1,30}$).
   * When set, tier-guard rejects writes/reads under another tenant's
   * confidential prefix; audit-chain entries inherit this slug.
   * `tenant_id` (legacy) and `tenant_slug` may both be set during migration;
   * `tenant_slug` is authoritative for runtime isolation checks.
   */
  tenant_slug?: string;
  /**
   * Cross-tenant brokering declaration. When present, tier-guard allows
   * the active persona to read/write across the listed tenants — but
   * only those — and every access emits a `tenant.broker_access`
   * audit event. The mission must live in the public tier.
   * See knowledge/product/orchestration/cross-tenant-brokering-protocol.md.
   */
  cross_tenant_brokerage?: {
    source_tenants: string[];
    purpose: string;
    approved_by?: string;
    approved_at?: string;
    expires_at?: string;
  };
  vision_ref?: string;
  tier: StorageDataTier;
  status:
    | 'planned'
    | 'active'
    | 'validating'
    | 'distilling'
    | 'completed'
    | 'paused'
    | 'failed'
    | 'archived';
  /** Canonical lifecycle evidence for the verification transition. */
  verification?: {
    status: 'verified' | 'rejected';
    verified_at: string;
    note: string;
  };
  /** Canonical lifecycle evidence for the distillation transition. */
  distillation?: {
    status: 'completed';
    completed_at: string;
    mode?: 'llm' | 'structural';
    llm_used?: boolean;
    /** Safe categorical reason; provider errors and credentials are never persisted here. */
    structural_reason?: 'stub_requested' | 'llm_unavailable';
    output_path: string;
  };
  /** Set when governed distillation closes the mission lifecycle. */
  completed_at?: string;
  execution_mode: 'local' | 'delegated';
  relationships?: {
    organization?: {
      organization_id?: string;
    };
    prerequisites?: string[];
    successors?: string[];
    blockers?: string[];
    project?: {
      project_id?: string;
      project_path?: string;
      relationship_type: 'belongs_to' | 'supports' | 'governs' | 'independent';
      affected_artifacts?: string[];
      gate_impact?: 'none' | 'informational' | 'review_required' | 'blocking';
      traceability_refs?: string[];
      note?: string;
    };
    track?: {
      track_id?: string;
      track_name?: string;
      track_type?:
        | 'delivery'
        | 'release'
        | 'change'
        | 'incident'
        | 'operations'
        | 'governance'
        | 'compliance'
        | 'research';
      lifecycle_model?: string;
      relationship_type: 'belongs_to' | 'supports' | 'governs' | 'independent';
      traceability_refs?: string[];
      note?: string;
    };
  };
  delegation?: {
    agent_id: string;
    a2a_message_id: string;
    remote_repo_url?: string;
    last_sync_ts: string;
    verification_status: 'pending' | 'verified' | 'rejected';
    evidence_hashes?: Record<string, string>;
  };
  priority: number;
  /**
   * Org Role the mission is assigned (knowledge/product/roles/). Descriptive
   * metadata and prompt context only — never an authority source (concept
   * model v2 D5). Renamed from `assigned_persona`; legacy states are
   * normalised at the load boundary (mission-state-reader.ts).
   */
  org_role: string;
  confidence_score: number;
  git: {
    branch: string;
    start_commit: string;
    latest_commit: string;
    checkpoints: Array<{ task_id: string; commit_hash: string; ts: string }>;
  };
  outcome_contract?: {
    outcome_id: string;
    requested_result: string;
    deliverable_kind: ArtifactKind;
    success_criteria: string[];
    evidence_required: boolean;
    expected_artifacts: Array<{ kind: ArtifactKind; storage_class: string }>;
    verification_method: 'self_check' | 'review_gate' | 'human_acceptance' | 'test';
  };
  context?: {
    last_action?: string;
    next_step?: string;
    blockers?: string[];
    associated_projects?: string[];
    routing_decision_summary?: string;
    context_pack_id?: string;
    context_pack_path?: string;
    context_pack_summary?: string;
    context_pack_pruning_summary?: {
      budget_chars: number;
      estimated_chars: number;
      kept_sections: string[];
      pruned_sections: string[];
      rollup_path?: string;
      rollup_summary: string;
    };
    work_item_dispatch_summary?: {
      item_id?: string;
      team_role?: string;
      assignee_peer_id?: string;
      execution_mode?: string;
      cognitive_route_summary?: string;
      drift_watchdog_summary?: string;
      ticket_state_after?: string;
      response_path?: string;
    };
    ticket_dispatch_summary?: {
      task_id?: string;
      team_role?: string;
      work_item_id?: string;
      targets?: string[];
      live_targets?: string[];
      status?: string;
      ticket_files?: string[];
      live_results?: Record<string, unknown>;
    };
    mission_finish_trace_summary?: {
      traceId: string;
      spans: number;
      events: number;
      artifacts: number;
      errors: number;
    };
    mission_finish_trace_persisted_path?: string;
    mission_finish_unshipped_commits?: {
      branch: string;
      ahead_of_origin_main: number;
      checked_at: string;
    };
    mission_completion_next_action?: {
      title: string;
      request: string;
      delivered: string[];
      gaps: string[];
      next_step: string;
      satisfied: boolean;
      confidence: number;
      evidence_refs: string[];
    };
    mission_completion_summary?: {
      requested_result: string;
      satisfied: boolean;
      delivered: string[];
      gaps: string[];
      next_step: string;
      confidence: number;
    };
    mission_completion_reconciliation?: {
      satisfied: boolean;
      delivered: string[];
      gaps: string[];
      confidence: number;
      evidence_refs?: string[];
    };
    existing_work_reconciliation_summary?: {
      manifest_sha256: string;
      source_commit: string;
      task_ids: string[];
      receipt_path: string;
    };
    intent_delta_summary?: {
      checked_at: string;
      passed: boolean;
      verdict: string;
      drift_score: number;
      message: string;
    };
    approved_scope_change?: {
      approved_by: string;
      approved_at: string;
      reason: string;
      previous_origin_snapshot_id?: string | null;
      new_origin_snapshot_id: string;
      goal_summary: string;
      success_condition: string;
    };
    cancelled?: boolean;
    cancel_reason?: string;
    /** Goal Satisfaction Loop: how many gap-closing rounds have run. */
    goal_reconciliation_round?: number;
    goal_reconciliation_last_gaps?: string[];
    /** LC-11: last human-review re-entry gaps dispatched as rework tasks. */
    review_reentry_last_gaps?: string[];
    mission_finish_gate_requires_operator?: boolean;
    /** Fresh reason/checked-at of the last finish-gate outcome (fail or gap-dispatch). */
    mission_finish_gate_last_reason?: string;
    mission_finish_gate_last_checked_at?: string;
    mission_finish_gate_failure_count?: number;
    mission_finish_recovered_commit?: string;
    /** AL-03: outcome of the finish-time retention closure. */
    mission_artifact_closure?: {
      status: 'closed' | 'already_closed' | 'mission_not_found' | 'error';
      deleted_directories?: string[];
      deleted_index_entry_count?: number;
      bundle_status?: 'bundled' | 'already_bundled' | 'no_git' | 'failed';
    };
    /** Deliverables handed to the linked project at finish (mission-artifact-promotion). */
    mission_artifact_promotion?: {
      status: 'promoted' | 'nothing_to_promote' | 'skipped' | 'partial';
      reason?: string;
      project_id?: string;
      promoted: Array<{ artifact_id: string; from: string; to: string }>;
      failed?: Array<{ path: string; error: string }>;
    };
  };
  history: Array<{
    ts: string;
    event: string;
    from?: string;
    to?: string;
    note: string;
    handoff_packet?: HandoffPacket;
    /** FD-10 wave 1b: set on human decision events (START/PAUSE/CANCEL). */
    decided_by?: HumanDecidedBy;
  }>;
}

export type MissionRelationships = NonNullable<MissionState['relationships']>;

/** Shared gate-outcome shape — artifact stores used to redeclare it locally. */
export interface GateResult {
  passed: boolean;
  reasons: string[];
}

export const BOOLEAN_FLAGS = new Set([
  '--discover',
  '--generate',
  '--ephemeral',
  '--factory-project-delivery',
  '--refresh',
  '--seal',
  '--force',
  '--execute',
  '--dry-run',
  '--help',
  '-h',
  '--json',
  '--summary',
  '--compact',
  '--active-only',
  '--ready-only',
  '--missing-only',
  '--selected-only',
  '--request-approval',
  // Presence-only flags consumed by mission commands — kept in sync by the
  // drift-guard test in tests/mission-controller-cli-args.test.ts.
  '--ack',
  '--all-duplicates',
  '--follow',
  '--include-blocking',
  '--machine-only',
  '--migrate',
  '--notify',
  '--refresh-catalog',
  '--refresh-providers',
  '--verbose',
  '--write',
]);
export const VALUE_FLAGS = new Set([
  '--allow-open-tasks',
  '--baseline-commit',
  '--dispatch-item-ids',
  '--expected-snapshot',
  '--task-binding',
  '--knowledge-used',
  '--persona',
  '--org-role',
  '--tenant',
  '--tenant-id',
  '--tenant-slug',
  '--organization-id',
  '--org',
  '--source',
  '--mission-type',
  '--vision',
  '--vision-ref',
  '--tier',
  '--relationships',
  '--relationships-json',
  '--relationships-file',
  '--prerequisites',
  '--mission',
  '--mission-id',
  '--project-id',
  '--project-path',
  '--project-relationship',
  '--affected-artifacts',
  '--gate-impact',
  '--traceability-refs',
  '--project-note',
  '--track-id',
  '--track-name',
  '--track-type',
  '--lifecycle-model',
  '--track-relationship',
  '--track-traceability-refs',
  '--track-note',
  '--team-role',
  '--actor-id',
  '--actor-type',
  '--provider',
  '--evidence',
  '--note',
  '--supersedes',
  '--target-root',
  '--approval-channel',
  // HT-03 (2nd half): `scripts/lib/decided-by-args.ts`'s `--decided-by` /
  // `--decided-by-name` / `--decided-by-role` grammar was read correctly by
  // `resolveDecidedByFromArgv` (a direct `argv.indexOf` lookup) but, absent
  // here, fell through this positional-argument filter as three extra
  // "positional" tokens — corrupting `arg2`/`arg3`/... for any command that
  // reads them (e.g. `create`'s tier-by-position check). Purely additive:
  // every existing caller that never passes these flags is unaffected.
  '--decided-by',
  '--decided-by-name',
  '--decided-by-role',
  '--execution-role',
  '--routing-decision',
  '--goal',
  '--success-condition',
  '--intent-id',
  '--intent-goal',
  '--admission-work-item',
  '--intent-confidence',
  '--confirm-intent-track',
  '--execution-shape',
  '--id',
  '--title',
  '--description',
  '--owner',
  '--reason',
  '--severity',
  '--manifest',
  '--work-item-id',
  '--revert-commit',
  '--output',
  // supersede-task / approval-mediated verbs: their values are never positional.
  '--by',
  '--approval-request-id',
  '--requested-by',
  // Value-taking flags consumed by mission commands — kept in sync by the
  // drift-guard test in tests/mission-controller-cli-args.test.ts. Absent
  // entries fall through the positional filter and corrupt arg2/arg3+.
  '--abandoned-days',
  '--apply',
  '--approval-ref',
  '--approve',
  '--approved-by',
  '--capabilities',
  '--class',
  '--context',
  '--correlation-id',
  '--curation-json',
  '--dispatch-execution-surface',
  '--dispatch-final-status',
  '--dispatch-limit',
  '--dispatch-mode',
  '--dispatch-review-execution-surface',
  '--dispatch-rounds',
  '--dispatch-sources',
  '--dispatch-statuses',
  '--exclude',
  '--findings',
  '--github-owner',
  '--github-repo',
  '--guidance-id',
  '--jira-domain',
  '--jira-project-key',
  '--kind',
  '--knowledge-domain',
  '--live-ticket-targets',
  '--model',
  '--name',
  '--origin-utterance-ref',
  '--outcome',
  '--owner-nhi',
  '--path',
  '--question',
  '--reject',
  '--reviewer-team-role',
  '--roles',
  '--specialist-roles',
  '--stale-days',
  '--ticket-targets',
  '--topic',
]);

export const ACTIVE_TIERS: readonly string[] = STORAGE_DATA_TIERS;
