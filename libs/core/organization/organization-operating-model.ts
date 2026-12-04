import type { StorageDataTier } from '../storage-layout.js';
import { executionAgentId } from '../governance/execution-agent-id.js';
import { withEntityLifecycleLock } from './entity-lifecycle-lock.js';
import { type OrganizationProfile } from './organization-profile.js';
import type { SupportedLocale } from '../localization/locale.js';
import { auditChain } from '../governance/audit-chain.js';
import { nowIso } from '../foundation/time.js';
import { safeRmSync } from '../secure-io.js';
import type { KeyResultSpec } from './key-result-spec.js';

export type OrganizationTier = StorageDataTier;
export type OrganizationWorkShape =
  | 'solution_project'
  | 'service_operation'
  | 'routine_operation'
  | 'incident_response'
  | 'governance_cadence'
  | 'improvement_experiment';
export type OrganizationRelationshipType =
  'owns' | 'supports' | 'delivers' | 'depends_on' | 'responds_to' | 'improves' | 'governs';

export interface OrganizationOperatingModelCatalog {
  version: string;
  work_shapes: Array<{
    id: OrganizationWorkShape;
    management_unit: string;
    lifecycle: string;
    description: string;
    accountable_role?: string;
  }>;
  relationship_types: Array<{
    id: OrganizationRelationshipType;
    description: string;
  }>;
  resolution_examples: Array<{
    scenario_id: string;
    title: string;
    work_shape: OrganizationWorkShape;
    management_unit: string;
    rationale: string;
  }>;
}

export interface OrganizationPurposeObjective {
  objective_id: string;
  title: string;
  description?: string;
  horizon?: string;
  status?: 'planned' | 'active' | 'completed' | 'retired';
  owner_role?: string;
  /** Measurable key results (DL-03); measured by the KR ledger, rolled up by organization-objective-progress. */
  key_results?: KeyResultSpec[];
}

export interface OrganizationPurposeRecord {
  version: string;
  organization_id: string;
  name: string;
  purpose: string;
  principles?: string[];
  objectives?: OrganizationPurposeObjective[];
  tier: OrganizationTier;
  tenant_slug?: string;
  owner_role: string;
  approval_state: 'draft' | 'pending_approval' | 'approved' | 'superseded';
  updated_at: string;
  source_refs?: string[];
  metadata?: Record<string, unknown>;
}

export interface OrganizationServiceHealthSummary {
  healthy: number;
  degraded: number;
  critical: number;
  unknown: number;
}

export interface OrganizationOperationalState {
  organization_id: string;
  name: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  /** Parent organization in the same tier and tenant; subsidiaries share the parent's tenant. */
  parent_organization_id?: string;
  purpose_ref?: string;
  active_project_ids?: string[];
  active_operation_ids?: string[];
  open_incident_ids?: string[];
  pending_decision_ids?: string[];
  service_health_summary?: OrganizationServiceHealthSummary;
  recent_outcome_refs?: string[];
  updated_at: string;
  last_reconciled_at?: string;
  metadata?: Record<string, unknown>;
}

export interface OrganizationDomainRecord {
  version: string;
  domain_id: string;
  organization_id: string;
  name: string;
  purpose?: string;
  owner_role: string;
  capability_ids: string[];
  service_ids: string[];
  policy_refs?: string[];
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'paused' | 'retired';
  updated_at: string;
  source_refs?: string[];
  metadata?: Record<string, unknown>;
}

export interface OrganizationCapabilityRecord {
  version: string;
  capability_id: string;
  organization_id: string;
  domain_id: string;
  name: string;
  description?: string;
  owner_role: string;
  service_ids: string[];
  policy_refs?: string[];
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'paused' | 'retired';
  updated_at: string;
  source_refs?: string[];
  metadata?: Record<string, unknown>;
}

export interface OrganizationServiceRecord {
  version: string;
  service_id: string;
  organization_id: string;
  domain_id: string;
  name: string;
  outcome: string;
  owner_role: string;
  consumers: string[];
  slo: {
    target: string;
    measurement_window: string;
    objective?: number;
    unit?: string;
  };
  slis: Array<{
    sli_id: string;
    name: string;
    source_ref: string;
    freshness_seconds: number;
    threshold?: string;
  }>;
  runbook_refs: string[];
  escalation_path: string[];
  dependencies: string[];
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'degraded' | 'paused' | 'retired';
  updated_at: string;
  source_refs?: string[];
  metadata?: Record<string, unknown>;
}

export interface OrganizationServiceState {
  service_id: string;
  organization_id: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  health: 'healthy' | 'degraded' | 'critical' | 'unknown';
  observed_at: string;
  source_timestamp: string;
  freshness_seconds: number;
  confidence: number;
  active_project_ids?: string[];
  active_operation_ids?: string[];
  open_incident_ids?: string[];
  last_outcome_refs?: string[];
  reconcile_status: 'current' | 'stale' | 'missing_source' | 'conflict' | 'unknown';
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export type OrganizationOperationType = 'continuous' | 'scheduled' | 'event_driven' | 'governance';

export interface OrganizationOperationRecord {
  version: string;
  operation_id: string;
  organization_id: string;
  service_id?: string;
  capability_id?: string;
  name: string;
  purpose?: string;
  operation_type: OrganizationOperationType;
  owner_role: string;
  trigger: {
    kind: 'schedule' | 'event' | 'manual' | 'cadence';
    expression?: string;
    event_ref?: string;
    timezone?: string;
  };
  /** Completion deadline per period, on the Japanese bank business-day calendar. */
  deadline?: OrganizationOperationDeadline;
  automation_boundary: {
    allowed_actions: string[];
    approval_required_actions: string[];
    forbidden_actions: string[];
  };
  escalation_path: string[];
  evidence_outputs: string[];
  execution_target: {
    kind: 'mission' | 'task_session' | 'pipeline' | 'actuator' | 'runbook';
    ref?: string;
  };
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'paused' | 'retired';
  updated_at: string;
  source_refs?: string[];
  metadata?: Record<string, unknown>;
}

export interface OrganizationOperationDeadline {
  kind: 'business_day_of_month';
  /** 1-based business day of the month, e.g. 2 = second business day. */
  business_day: number;
  /** Wall-clock HH:MM in the trigger timezone. */
  time: string;
  /**
   * When this deadline (business_day/time) took effect. Periods whose deadline
   * passed before it are `untracked`; later unrelated edits do not move it.
   * Absent on legacy records, which fall back to the operation's updated_at.
   */
  deadline_effective_from?: string;
}

export interface OrganizationOperationState {
  operation_id: string;
  organization_id: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'planned' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'paused';
  due_status: 'current' | 'due' | 'overdue' | 'not_scheduled' | 'unknown';
  last_run_at?: string;
  next_due_at?: string;
  last_result_summary?: string;
  last_evidence_refs?: string[];
  exception_refs?: string[];
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export interface OrganizationOperationRun {
  run_id: string;
  operation_id: string;
  organization_id: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'started' | 'succeeded' | 'failed' | 'blocked' | 'cancelled';
  started_at: string;
  completed_at?: string;
  execution_ref?: string;
  result_summary?: string;
  evidence_refs?: string[];
  exception_refs?: string[];
  recorded_at: string;
  metadata?: Record<string, unknown>;
}

export type OrganizationManagementUnit =
  'project' | 'service' | 'operation' | 'incident' | 'cadence' | 'experiment' | 'task_session';

export interface OrganizationWorkResolution {
  kind: 'organization_work_resolution';
  utterance: string;
  organization_id: string;
  tenant_slug?: string;
  tier?: OrganizationTier;
  work_shape: OrganizationWorkShape;
  management_unit: OrganizationManagementUnit;
  context_refs?: {
    domain_id?: string;
    service_id?: string;
    operation_id?: string;
    project_id?: string;
    incident_id?: string;
    cadence_id?: string;
  };
  selected_intent_id?: string;
  selected_confidence?: number;
  proposed_parent?: {
    kind: Exclude<OrganizationManagementUnit, 'task_session'>;
    id?: string;
    reason?: string;
  };
  confidence: number;
  authority_class: 'low' | 'normal' | 'high' | 'approval_required';
  human_decision: 'pending' | 'accepted' | 'corrected' | 'rejected';
  reasons: string[];
  next_questions: string[];
  dry_run: true;
}

export interface OrganizationIncidentRecord {
  version: string;
  incident_id: string;
  organization_id: string;
  service_id?: string;
  operation_id?: string;
  title: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'detected' | 'triaging' | 'mitigating' | 'resolved' | 'closed';
  owner_role: string;
  impact_summary: string;
  trigger_refs?: string[];
  mitigation_mission_id?: string;
  post_incident_review_ref?: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  created_at: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export interface OrganizationCadenceRecord {
  version: string;
  cadence_id: string;
  organization_id: string;
  name: string;
  cadence_type: 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual' | 'ad_hoc';
  schedule: string;
  owner_role: string;
  decision_ids: string[];
  tier: OrganizationTier;
  tenant_slug?: string;
  status: 'draft' | 'active' | 'paused' | 'retired';
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export interface OrganizationDecisionRecord {
  version: string;
  decision_id: string;
  organization_id: string;
  cadence_id: string;
  title: string;
  decision_type?:
    | 'approval'
    | 'policy_change'
    | 'slo_change'
    | 'automation_boundary'
    | 'prioritization'
    | 'review';
  status: 'proposed' | 'pending_approval' | 'approved' | 'rejected' | 'deferred' | 'implemented';
  requested_by?: string;
  decision_owner: string;
  due_at: string;
  options: string[];
  chosen_option?: string;
  rationale?: string;
  approval_refs?: string[];
  follow_up_refs: string[];
  tier: OrganizationTier;
  tenant_slug?: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
}

/**
 * `runtime_signal` is a recurring failure the learning-signal adapter clustered
 * from a runtime log (conversation, approvals, audit, traces, ...); the
 * originating log is named in `metadata.signal_source`. `customer_decision`
 * is a CD-12 suggestion from a tenant's customer decisions (`customer-decision
 * learning`): `metadata` names the template, entry and suggested change.
 */
export type OrganizationLearningSourceType =
  | 'incident_review'
  | 'routine_exception'
  | 'project_closure'
  | 'governance_decision'
  | 'runtime_signal'
  | 'customer_decision';

export interface OrganizationLearningCandidate {
  version: string;
  learning_id: string;
  organization_id: string;
  source_type: OrganizationLearningSourceType;
  source_ref: string;
  title: string;
  summary: string;
  evidence_refs: string[];
  target_kind: 'pattern' | 'sop_candidate' | 'knowledge_hint' | 'report_template';
  status: 'proposed' | 'approved' | 'rejected' | 'promoted';
  tier: OrganizationTier;
  tenant_slug?: string;
  /** Why it was approved or rejected. */
  decision_note?: string;
  /** The knowledge/ document the learning landed in (set when promoted). */
  promoted_ref?: string;
  /**
   * The runtime agent that captured the learning (projected from the queue
   * row). Approval by that same actor is refused (`[LEARNING_SELF_APPROVAL]`).
   */
  proposed_by?: { actor_id: string; actor_ids?: string[]; mission_id?: string };
  created_at: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
}

export interface QueueOrganizationLearningCandidateInput {
  learningId: string;
  organizationId: string;
  sourceType: OrganizationLearningSourceType;
  sourceRef: string;
  title: string;
  summary: string;
  evidenceRefs?: string[];
  targetKind: OrganizationLearningCandidate['target_kind'];
  tier: OrganizationTier;
  tenantSlug?: string;
  /** Personal-tier learnings need their owner (D8: scope is written at capture, never inferred). */
  ownerNhi?: string;
  metadata?: Record<string, unknown>;
  rootDir?: string;
}

export interface OrganizationCatalog {
  version: string;
  organization_id: string;
  tier: OrganizationTier;
  tenant_slug?: string;
  domains: OrganizationDomainRecord[];
  capabilities: OrganizationCapabilityRecord[];
  services: OrganizationServiceRecord[];
}

export interface OrganizationCatalogReconciliation {
  status: 'clean' | 'attention';
  missing_capabilities: string[];
  missing_services: string[];
  orphan_capabilities: string[];
  orphan_services: string[];
  services_without_state: string[];
  stale_services: string[];
  invalid_runbook_refs: string[];
  missing_operation_services: string[];
  operations_without_state: string[];
  overdue_operations: string[];
  missing_incident_services: string[];
  missing_incident_operations: string[];
  missing_decision_cadences: string[];
  pending_decisions: string[];
  missing_project_refs: string[];
  invalid_execution_refs: string[];
  invalid_evidence_refs: string[];
}

export interface OrganizationProjectLineage {
  project_id: string;
  name: string;
  status: string;
  tier: OrganizationTier;
  role: 'solution_project';
  current_phase?:
    'initiate' | 'define' | 'design' | 'build' | 'validate' | 'transfer_run' | 'run' | 'unknown';
  state_updated_at?: string;
  track_ids: string[];
  mission_ids: string[];
  task_session_ids: string[];
  /** Organization objectives the project record says it advances. */
  objective_ids?: string[];
}

export interface OrganizationLineage {
  nodes: Array<{
    id: string;
    kind:
      | 'organization'
      | 'domain'
      | 'capability'
      | 'service'
      | 'operation'
      | 'incident'
      | 'cadence'
      | 'decision'
      | 'project'
      | 'mission';
  }>;
  edges: Array<{
    from: string;
    to: string;
    relationship: OrganizationRelationshipType;
  }>;
}

export interface OrganizationReconciliationResult {
  mode: 'dry_run' | 'apply';
  reconciliation: OrganizationCatalogReconciliation;
  actions: Array<{
    action: 'refresh_operational_summary';
    reason: string;
    target: string;
  }>;
  blocked_issues: string[];
  updated_paths: string[];
}

export interface OrganizationManagementView {
  organization_id: string;
  profile: OrganizationProfile | null;
  purpose: OrganizationPurposeRecord | null;
  operational_state: OrganizationOperationalState | null;
  domains: OrganizationDomainRecord[];
  capabilities: OrganizationCapabilityRecord[];
  services: OrganizationServiceRecord[];
  service_states: OrganizationServiceState[];
  operations: OrganizationOperationRecord[];
  operation_states: OrganizationOperationState[];
  incidents: OrganizationIncidentRecord[];
  cadences: OrganizationCadenceRecord[];
  decisions: OrganizationDecisionRecord[];
  solution_projects: OrganizationProjectLineage[];
  lineage: OrganizationLineage;
  learning_candidates: OrganizationLearningCandidate[];
  reconciliation: OrganizationCatalogReconciliation;
  catalog_version: string;
  control_plane: {
    accounting: {
      active_projects: number;
      active_services: number;
      healthy_services: number;
      degraded_or_critical_services: number;
      active_operations: number;
      overdue_operations: number;
      open_incidents: number;
      pending_decisions: number;
    };
    outcome_accounting: {
      objectives: Array<{
        objective_id: string;
        title: string;
        coverage: 'linked' | 'unlinked';
        refs: string[];
        progress?: number;
        key_results: Array<{
          kr_id: string;
          title: string;
          progress?: number;
          measured_at?: string;
        }>;
        projects: Array<{
          project_id: string;
          name: string;
          status: string;
          mission_ids: string[];
        }>;
      }>;
      services: Array<{
        service_id: string;
        outcome: string;
        health: OrganizationServiceState['health'];
        refs: string[];
      }>;
      operations: Array<{
        operation_id: string;
        result_summary?: string;
        evidence_refs: string[];
      }>;
    };
    intervention_points: Array<{
      kind: 'reconciliation' | 'project' | 'incident' | 'decision' | 'operation';
      id: string;
      priority: 'high' | 'medium' | 'low';
      reason: string;
    }>;
    learning_refs: string[];
  };
  readiness: {
    purpose: 'missing' | 'draft' | 'approved';
    operational_state: 'missing' | 'available';
    pending_human_decisions: number;
  };
}

export interface ResolveOrganizationWorkInput {
  utterance: string;
  organizationId: string;
  tier?: OrganizationTier;
  tenantSlug?: string;
  contextRefs?: OrganizationWorkResolution['context_refs'];
  locale?: SupportedLocale;
}

import {
  validatorFor,
  validationErrors,
  assertOrganizationId,
  assertTenantSlug,
  recordTenant,
  assertRecordIdentity,
  statePath,
  purposePath,
  recordPath,
  recordQueryTiers,
  recordQueryTenant,
  readJsonRecord,
  saveValidated,
  loadOrganizationOperatingModelCatalog,
  validateOrganizationPurpose,
  validateOrganizationOperationalState,
  validateOrganizationDomain,
  validateOrganizationCapability,
  validateOrganizationService,
  validateOrganizationServiceState,
  validateOrganizationOperation,
  validateOrganizationOperationState,
  validateOrganizationOperationRun,
  validateOrganizationWorkResolution,
  validateOrganizationIncident,
  validateOrganizationCadence,
  validateOrganizationDecision,
  validateOrganizationLearningCandidate,
  classifyOrganizationWork,
  resolveOrganizationWork,
  organizationPurposePath,
  organizationOperationalStatePath,
  saveOrganizationPurpose,
  loadOrganizationPurpose,
  saveOrganizationOperationalState,
  transitionOrganizationLifecycle,
  loadOrganizationOperationalState,
  saveOrganizationDomain,
  saveOrganizationCapability,
  saveOrganizationService,
  saveOrganizationServiceState,
  loadOrganizationDomain,
  loadOrganizationCapability,
  loadOrganizationService,
  loadOrganizationServiceState,
  operationDirectory,
  organizationRecordFiles,
  listOrganizationRecordFiles,
} from './organization-operating-model-persistence.js';
import {
  saveOrganizationOperation,
  saveOrganizationOperationState,
  saveOrganizationOperationRun,
  loadOrganizationOperation,
  loadOrganizationOperationState,
  listOrganizationOperations,
  listOrganizationOperationStates,
  listOrganizationOperationRuns,
  saveOrganizationIncident,
  loadOrganizationIncident,
  saveOrganizationCadence,
  loadOrganizationCadence,
  saveOrganizationDecision,
  saveOrganizationLearningCandidate,
  buildOrganizationLearningCandidate,
  enqueueOrganizationLearningCandidate,
  buildOrganizationScaffold,
  buildOrganizationPurposeRecord,
  buildOrganizationObjectiveAddition,
  buildOrganizationKeyResultAddition,
  buildOrganizationKeyResultRemoval,
  buildOrganizationDomainRecord,
  buildOrganizationServiceAddition,
  buildOrganizationServiceState,
} from './organization-operating-model-operations.js';
import {
  buildOrganizationOperationRecord,
  buildOrganizationCadence,
  buildOrganizationDecision,
  buildOrganizationProjectLink,
  listOrganizationIncidents,
  listOrganizationCadences,
  listOrganizationDecisions,
  listOrganizationLearningCandidates,
  listOrganizationDomains,
  listOrganizationCapabilities,
  listOrganizationServices,
  listOrganizationServiceStates,
  loadOrganizationCatalog,
  reconcileOrganizationCatalog,
  reconcileOrganizationState,
  buildOrganizationProjectLineage,
  buildOrganizationLineage,
  organizationStateFiles,
  listOrganizationOperationalStates,
  buildOrganizationManagementView,
} from './organization-operating-model-management.js';
import type {
  OrganizationRecordKind,
  OrganizationRetireKind,
} from './organization-operating-model-persistence.js';
export type { OrganizationRecordKind } from './organization-operating-model-persistence.js';
export type { OrganizationLifecycleVerb } from './organization-operating-model-persistence.js';
export type { OrganizationRetireKind } from './organization-operating-model-persistence.js';
export type { BuildOrganizationScaffoldInput } from './organization-operating-model-operations.js';
export type { OrganizationScaffold } from './organization-operating-model-operations.js';
export type { BuildOrganizationPurposeInput } from './organization-operating-model-operations.js';
export type { BuildOrganizationObjectiveInput } from './organization-operating-model-operations.js';
export type {
  BuildOrganizationKeyResultInput,
  RemoveOrganizationKeyResultInput,
} from './organization-operating-model-operations.js';
export type { BuildOrganizationDomainInput } from './organization-operating-model-operations.js';
export type { BuildOrganizationServiceInput } from './organization-operating-model-operations.js';
export type { OrganizationServiceAddition } from './organization-operating-model-operations.js';
export type { BuildOrganizationServiceStateInput } from './organization-operating-model-operations.js';
export type { BuildOrganizationOperationInput } from './organization-operating-model-operations.js';
export type { BuildOrganizationCadenceInput } from './organization-operating-model-management.js';
export type { BuildOrganizationDecisionInput } from './organization-operating-model-management.js';
export type { OrganizationDecisionAddition } from './organization-operating-model-management.js';
export type { BuildOrganizationProjectLinkInput } from './organization-operating-model-management.js';

interface OrganizationEntityQuery {
  organizationId: string;
  tier: OrganizationTier;
  tenantSlug?: string;
  rootDir?: string;
}

type RetirableOrganizationEntity = {
  status?: string;
  updated_at?: string;
  tenant_slug?: string;
  metadata?: Record<string, unknown>;
  capability_ids?: string[];
  service_ids?: string[];
};

interface OrganizationEntityKindHandler {
  load(recordId: string, query: OrganizationEntityQuery): unknown;
  save(record: RetirableOrganizationEntity, options: { rootDir?: string; retire: true }): unknown;
  fileName: string;
  directory: OrganizationRecordKind;
  /** Throw to veto the lifecycle verb while blocking relations remain. */
  assertNoBlockingRelations?(
    record: { capability_ids?: string[]; service_ids?: string[] },
    catalog: ReturnType<typeof loadOrganizationCatalog>,
    recordId: string,
    verb: 'retire' | 'remove',
    query: OrganizationEntityQuery
  ): void;
}

const ORGANIZATION_ENTITY_KIND_HANDLERS: Record<
  OrganizationRetireKind,
  OrganizationEntityKindHandler
> = {
  domain: {
    load: (recordId, query) => loadOrganizationDomain(recordId, query),
    save: (record, options) => saveOrganizationDomain(record as OrganizationDomainRecord, options),
    fileName: 'domain.json',
    directory: 'domains',
    assertNoBlockingRelations(record, catalog, recordId, verb) {
      if (
        (record.capability_ids || []).length ||
        (record.service_ids || []).length ||
        catalog.capabilities.some(
          (child) => child.domain_id === recordId && child.status !== 'retired'
        ) ||
        catalog.services.some((child) => child.domain_id === recordId && child.status !== 'retired')
      ) {
        throw new Error(`Cannot ${verb} domain '${recordId}' while child records remain.`);
      }
    },
  },
  capability: {
    load: (recordId, query) => loadOrganizationCapability(recordId, query),
    save: (record, options) =>
      saveOrganizationCapability(record as OrganizationCapabilityRecord, options),
    fileName: 'capability.json',
    directory: 'capabilities',
    assertNoBlockingRelations(record, catalog, recordId, verb, query) {
      if (
        (record.service_ids || []).length ||
        catalog.domains.some(
          (domain) => domain.status !== 'retired' && domain.capability_ids.includes(recordId)
        ) ||
        listOrganizationOperations(query).some(
          (op) => op.status !== 'retired' && op.capability_id === recordId
        )
      ) {
        throw new Error(`Cannot ${verb} capability '${recordId}' while references remain.`);
      }
    },
  },
  service: {
    load: (recordId, query) => loadOrganizationService(recordId, query),
    save: (record, options) =>
      saveOrganizationService(record as OrganizationServiceRecord, options),
    fileName: 'service.json',
    directory: 'services',
    assertNoBlockingRelations(_record, catalog, recordId, verb, query) {
      if (catalog.domains.some((domain) => domain.service_ids.includes(recordId))) {
        throw new Error(`Cannot ${verb} service '${recordId}' while a domain references it.`);
      }
      if (
        catalog.capabilities.some(
          (entry) => entry.status !== 'retired' && entry.service_ids.includes(recordId)
        ) ||
        listOrganizationOperations(query).some(
          (op) => op.status !== 'retired' && op.service_id === recordId
        )
      ) {
        throw new Error(
          `Cannot ${verb} service '${recordId}' while operational references remain.`
        );
      }
    },
  },
  operation: {
    load: (recordId, query) => loadOrganizationOperation(recordId, query),
    save: (record, options) =>
      saveOrganizationOperation(record as OrganizationOperationRecord, options),
    fileName: 'operation.json',
    directory: 'operations',
  },
  cadence: {
    load: (recordId, query) =>
      listOrganizationCadences(query).find((entry) => entry.cadence_id === recordId) ?? null,
    save: (record, options) =>
      saveOrganizationCadence(record as OrganizationCadenceRecord, options),
    fileName: 'cadence.json',
    directory: 'cadences',
  },
};

export function retireOrganizationEntity(input: {
  organizationId: string;
  tier: OrganizationTier;
  tenantSlug?: string;
  rootDir?: string;
  kind: OrganizationRetireKind;
  recordId: string;
  reason?: string;
}): Record<string, unknown> {
  return withEntityLifecycleLock(() => retireOrganizationEntityUnderLock(input));
}

function retireOrganizationEntityUnderLock(
  input: Parameters<typeof retireOrganizationEntity>[0]
): Record<string, unknown> {
  const query = {
    organizationId: input.organizationId,
    tier: input.tier,
    tenantSlug: input.tenantSlug,
    rootDir: input.rootDir,
  };
  const handler = ORGANIZATION_ENTITY_KIND_HANDLERS[input.kind];
  const record = handler.load(input.recordId, query) as RetirableOrganizationEntity | undefined;
  if (!record) throw new Error(`${input.kind} not found: ${input.recordId}`);
  const catalog = loadOrganizationCatalog(query);
  handler.assertNoBlockingRelations?.(record, catalog, input.recordId, 'retire', query);
  const next = {
    ...record,
    status: 'retired',
    updated_at: nowIso(),
    metadata: {
      ...(record.metadata || {}),
      ...(input.reason ? { retire_reason: input.reason } : {}),
    },
  };
  handler.save(next, { rootDir: input.rootDir, retire: true });
  auditChain.record({
    agentId: executionAgentId('organization_controller'),
    action: `organization.${input.kind}.retire`,
    operation: `retire:${input.recordId}`,
    result: 'completed',
    ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
    metadata: { organization_id: input.organizationId, reason: input.reason },
  });
  return next;
}

/**
 * Destructive removal is an explicit, fail-closed lifecycle verb. Callers
 * must choose it deliberately; ordinary lifecycle transitions use retire.
 */
export function removeOrganizationEntity(input: {
  organizationId: string;
  tier: OrganizationTier;
  tenantSlug?: string;
  rootDir?: string;
  kind: OrganizationRetireKind;
  recordId: string;
  reason?: string;
}): { status: 'removed'; kind: OrganizationRetireKind; record_id: string } {
  return withEntityLifecycleLock(() => removeOrganizationEntityUnderLock(input));
}

function removeOrganizationEntityUnderLock(
  input: Parameters<typeof removeOrganizationEntity>[0]
): ReturnType<typeof removeOrganizationEntity> {
  const query = {
    organizationId: input.organizationId,
    tier: input.tier,
    tenantSlug: input.tenantSlug,
    rootDir: input.rootDir,
  };
  const handler = ORGANIZATION_ENTITY_KIND_HANDLERS[input.kind];
  const record = handler.load(input.recordId, query) as RetirableOrganizationEntity | undefined;
  if (!record) throw new Error(`${input.kind} not found: ${input.recordId}`);

  const catalog = loadOrganizationCatalog(query);
  handler.assertNoBlockingRelations?.(record, catalog, input.recordId, 'remove', query);

  safeRmSync(
    recordPath(
      handler.directory,
      input.recordId,
      handler.fileName,
      input.organizationId,
      input.tier,
      recordTenant(record),
      input.rootDir
    ),
    { force: true }
  );
  auditChain.record({
    agentId: executionAgentId('organization_controller'),
    action: `organization.${input.kind}.remove`,
    operation: `remove:${input.recordId}`,
    result: 'completed',
    ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
    metadata: { organization_id: input.organizationId, reason: input.reason },
  });
  return { status: 'removed', kind: input.kind, record_id: input.recordId };
}

export {
  validatorFor,
  validationErrors,
  assertOrganizationId,
  assertTenantSlug,
  recordTenant,
  assertRecordIdentity,
  statePath,
  purposePath,
  recordPath,
  recordQueryTiers,
  recordQueryTenant,
  readJsonRecord,
  saveValidated,
  loadOrganizationOperatingModelCatalog,
  validateOrganizationPurpose,
  validateOrganizationOperationalState,
  validateOrganizationDomain,
  validateOrganizationCapability,
  validateOrganizationService,
  validateOrganizationServiceState,
  validateOrganizationOperation,
  validateOrganizationOperationState,
  validateOrganizationOperationRun,
  validateOrganizationWorkResolution,
  validateOrganizationIncident,
  validateOrganizationCadence,
  validateOrganizationDecision,
  validateOrganizationLearningCandidate,
  classifyOrganizationWork,
  resolveOrganizationWork,
  organizationPurposePath,
  organizationOperationalStatePath,
  saveOrganizationPurpose,
  loadOrganizationPurpose,
  saveOrganizationOperationalState,
  transitionOrganizationLifecycle,
  loadOrganizationOperationalState,
  saveOrganizationDomain,
  saveOrganizationCapability,
  saveOrganizationService,
  saveOrganizationServiceState,
  loadOrganizationDomain,
  loadOrganizationCapability,
  loadOrganizationService,
  loadOrganizationServiceState,
  operationDirectory,
  saveOrganizationOperation,
  saveOrganizationOperationState,
  saveOrganizationOperationRun,
  loadOrganizationOperation,
  loadOrganizationOperationState,
  listOrganizationOperations,
  listOrganizationOperationStates,
  listOrganizationOperationRuns,
  saveOrganizationIncident,
  loadOrganizationIncident,
  saveOrganizationCadence,
  loadOrganizationCadence,
  saveOrganizationDecision,
  saveOrganizationLearningCandidate,
  buildOrganizationLearningCandidate,
  enqueueOrganizationLearningCandidate,
  buildOrganizationScaffold,
  buildOrganizationPurposeRecord,
  buildOrganizationObjectiveAddition,
  buildOrganizationKeyResultAddition,
  buildOrganizationKeyResultRemoval,
  buildOrganizationDomainRecord,
  buildOrganizationServiceAddition,
  buildOrganizationServiceState,
  buildOrganizationOperationRecord,
  buildOrganizationCadence,
  buildOrganizationDecision,
  buildOrganizationProjectLink,
  listOrganizationIncidents,
  listOrganizationCadences,
  listOrganizationDecisions,
  listOrganizationLearningCandidates,
  organizationRecordFiles,
  listOrganizationRecordFiles,
  listOrganizationDomains,
  listOrganizationCapabilities,
  listOrganizationServices,
  listOrganizationServiceStates,
  loadOrganizationCatalog,
  reconcileOrganizationCatalog,
  reconcileOrganizationState,
  buildOrganizationProjectLineage,
  buildOrganizationLineage,
  organizationStateFiles,
  listOrganizationOperationalStates,
  buildOrganizationManagementView,
};
