import type { HandoffPacket } from '../mesh/handoff-packet.js';

export type WorkItemStatus =
  'backlog' | 'ready' | 'in_progress' | 'blocked' | 'review' | 'done' | 'archived';
export type WorkItemPriority = 'low' | 'normal' | 'high' | 'urgent';
export type WorkItemSource = 'local' | 'github' | 'jira' | 'peer';
export type WorkBoardType = 'project' | 'personal' | 'peer' | 'review' | 'external';
export type WorkLeaseStatus = 'active' | 'released' | 'expired';

export interface WorkItemContext {
  organization_id?: string;
  tenant_slug?: string;
  mission_id?: string;
  project_id?: string;
  task_id?: string;
  work_shape?:
    | 'solution_project'
    | 'service_operation'
    | 'routine_operation'
    | 'incident_response'
    | 'governance_cadence'
    | 'improvement_experiment';
}

export interface WorkDependencyHandoff {
  acceptance_ref: string;
  evidence_refs: string[];
  accepted_artifact_refs: string[];
  merge_commit?: string;
  convergence_ref?: string;
}

export interface WorkDependency {
  predecessor_item_id: string;
  deliverable_id?: string;
  condition: 'accepted' | 'accepted_and_converged';
  handoff?: WorkDependencyHandoff;
}

export interface WorkItem {
  /** Effect ownership outlives the scheduling lease; archive is not proof of stop. */
  effect_ownership?: WorkEffectOwnership;
  item_id: string;
  title: string;
  description: string;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  source: WorkItemSource;
  source_ref: string;
  project_id: string;
  assignee_peer_id?: string;
  assignee_user_id?: string;
  /**
   * D2: display-only markers. Typed {@link WorkItemContext} (canonical chain
   * `tenant_slug → organization_id → project_id → mission_id → task_id`,
   * see `libs/core/entity-scope.ts` ENTITY_SCOPE_HIERARCHY) is the source of
   * truth for search, restoration, and authorization — never resolve those from
   * label strings. Allowed taxonomy namespaces and shapes are declared in
   * `knowledge/product/schemas/workitem-label-taxonomy.schema.json`.
   */
  labels: string[];
  dependencies: string[];
  depends_on?: WorkDependency[];
  /** Calendar day the work starts (`YYYY-MM-DD`, no timezone); see `work-item-schedule.ts`. */
  start_date?: string;
  /** Calendar day the work is due (`YYYY-MM-DD`, no timezone); never before `start_date`. */
  due_date?: string;
  version: number;
  created_at: string;
  updated_at: string;
  lease_id?: string;
  claimed_at?: string;
  released_at?: string;
  claimed_by_peer_id?: string;
  claimed_by_user_id?: string;
  current_attempt_id?: string;
  attempts?: WorkItemAttempt[];
  context?: WorkItemContext;
  /** Value provenance only; never an authorization or managed-project existence claim.
   * Absent on older records, whose origin cannot be reconstructed from the value. */
  context_origin?: Partial<Record<'project_id' | 'work_shape', 'explicit' | 'default'>>;
  /**
   * D1 (concept model v2): a top-level WorkItem is the Issue; a step that
   * needs its own ownership (mission task, dot action on an existing item) is
   * a child WorkItem pointing at its Issue. Absent on top-level items. The
   * parent must exist, share the child's tenant scope, and never form a cycle
   * (see `work-item-hierarchy.ts`).
   */
  parent_item_id?: string;
  /**
   * W2: who set a parent Issue's status last. `children` — aggregated from
   * its steps (`work-item-parent-status.ts`); `manual` — set directly while
   * it had steps, which pins it until it is handed back with
   * `statusFromChildren`. Absent on items that never had steps.
   */
  status_origin?: WorkItemStatusOrigin;
  metadata?: Record<string, unknown>;
}

export type WorkItemStatusOrigin = 'children' | 'manual';

export interface WorkEffectOwnership {
  target: string;
  attempt_id: string;
  actor_id: string;
  tenant_slug?: string;
  state: 'held' | 'settled';
  acquired_at: string;
  settled_at?: string;
  settlement?: 'completed' | 'pre_effect' | 'human_verified' | 'execution_aborted';
  settlement_evidence_ref?: string;
  approval_request_id?: string;
}

export type WorkItemAttemptStatus =
  'running' | 'released' | 'completed' | 'blocked' | 'failed' | 'handed_off';

export interface WorkItemAttempt {
  attempt_id: string;
  run_id: string;
  status: WorkItemAttemptStatus;
  started_at: string;
  ended_at?: string;
  actor_peer_id?: string;
  actor_user_id?: string;
  lease_id?: string;
  summary?: string;
  blocked_reason?: string;
  failure_reason?: string;
  trace_id?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkBoardFilter {
  project_id?: string;
  tenant_slugs?: string[];
  organization_ids?: string[];
  project_ids?: string[];
  source?: WorkItemSource | WorkItemSource[];
  status?: WorkItemStatus | WorkItemStatus[];
  assignee_peer_id?: string;
  assignee_user_id?: string;
  labels?: string[];
  text?: string;
}

export interface WorkBoard {
  board_id: string;
  name: string;
  type: WorkBoardType;
  description?: string;
  filters: WorkBoardFilter;
  sort_by: 'priority' | 'updated_at' | 'created_at' | 'status';
  lanes?: string[];
  created_at: string;
  updated_at: string;
}

export interface WorkBoardCatalog {
  version: '1';
  boards: WorkBoard[];
}

export interface WorkLease {
  lease_id: string;
  item_id: string;
  holder_peer_id: string;
  holder_user_id?: string;
  purpose: string;
  status: WorkLeaseStatus;
  expires_at: string;
  created_at: string;
  renewed_at: string;
  released_at?: string;
  idempotency_key?: string;
  /** R5: normalized hash of the claimed payload; a replay must carry the same hash. */
  payload_hash?: string;
  expected_version?: number;
  previous_lease_id?: string;
  /** Claim generation (W3); absent on leases written before W3 (read as 0). */
  fence?: number;
}

export type WorkCoordinationEventType =
  | 'item_imported'
  | 'item_created'
  | 'item_updated'
  | 'item_claimed'
  | 'item_released'
  | 'item_handed_off'
  | 'handoff_written'
  | 'handoff_consumed'
  | 'item_blocked'
  | 'item_unblocked'
  | 'item_attempt_started'
  | 'item_attempt_released'
  | 'item_attempt_completed'
  | 'item_attempt_blocked'
  | 'item_attempt_failed'
  | 'mission_handoff_written'
  | 'review_requested'
  | 'change_request_linked'
  | 'change_request_updated'
  | 'external_sync_pulled'
  | 'external_sync_pushed'
  | 'conflict_detected'
  | 'board_created'
  | 'board_updated'
  | 'lease_expired';

export interface CoordinationEvent {
  event_id: string;
  ts: string;
  event_type: WorkCoordinationEventType;
  item_id?: string;
  board_id?: string;
  lease_id?: string;
  actor_peer_id?: string;
  actor_user_id?: string;
  command_id?: string;
  idempotency_key?: string;
  expected_version?: number;
  status?: string;
  note?: string;
  payload?: Record<string, unknown>;
}

export interface ImportExternalWorkItemInput {
  source: WorkItemSource;
  sourceRef: string;
  title: string;
  description: string;
  status: WorkItemStatus;
  priority?: WorkItemPriority;
  projectId?: string;
  assigneePeerId?: string;
  assigneeUserId?: string;
  labels?: string[];
  dependencies?: string[];
  dependsOn?: CreateWorkItemInput['dependsOn'];
  context?: WorkItemContext;
  /** D1: the Issue this imported step belongs to (kept when omitted on re-sync). */
  parentItemId?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateWorkItemInput {
  itemId?: string;
  title: string;
  description: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  source?: WorkItemSource;
  sourceRef?: string;
  projectId?: string;
  assigneePeerId?: string;
  assigneeUserId?: string;
  labels?: string[];
  dependencies?: string[];
  dependsOn?: WorkDependency[];
  /** `YYYY-MM-DD`; see `work-item-schedule.ts`. */
  startDate?: string;
  /** `YYYY-MM-DD`; see `work-item-schedule.ts`. */
  dueDate?: string;
  metadata?: Record<string, unknown>;
  attempts?: WorkItemAttempt[];
  currentAttemptId?: string;
  context?: WorkItemContext;
  /** D1: the Issue this step belongs to; omit for a top-level WorkItem. */
  parentItemId?: string;
  rootDir?: string;
}

export interface UpdateWorkItemInput {
  itemId: string;
  expectedVersion?: number;
  title?: string;
  description?: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  projectId?: string;
  assigneePeerId?: string;
  assigneeUserId?: string;
  labels?: string[];
  dependencies?: string[];
  dependsOn?: WorkDependency[];
  /** `YYYY-MM-DD` sets, `null` clears, omitted keeps the start date. */
  startDate?: string | null;
  /** `YYYY-MM-DD` sets, `null` clears, omitted keeps the due date. */
  dueDate?: string | null;
  metadata?: Record<string, unknown>;
  attempts?: WorkItemAttempt[];
  currentAttemptId?: string;
  context?: WorkItemContext;
  /** D1: set (string) or detach (null) the parent Issue; omit to keep it. */
  parentItemId?: string | null;
  /**
   * W2: hand a parent Issue's status back to its steps — clears a `manual`
   * pin and applies the aggregated status now. Ignored with `status`.
   */
  statusFromChildren?: boolean;
  /**
   * With `status: 'blocked'`: end the running attempt as blocked and release
   * its lease now. For a block that waits on someone else (a customer
   * decision hold), not on the worker that holds the claim: otherwise the
   * lease outlives the attempt and refuses a re-claim until it expires.
   */
  endAttempt?: boolean;
  rootDir?: string;
}

export interface CreateBoardInput {
  boardId?: string;
  name: string;
  type: WorkBoardType;
  description?: string;
  filters?: WorkBoardFilter;
  sortBy?: WorkBoard['sort_by'];
  lanes?: string[];
}

export interface AppendCoordinationEventInput {
  eventType: WorkCoordinationEventType;
  itemId?: string;
  boardId?: string;
  leaseId?: string;
  actorPeerId?: string;
  actorUserId?: string;
  commandId?: string;
  idempotencyKey?: string;
  expectedVersion?: number;
  status?: string;
  note?: string;
  payload?: Record<string, unknown>;
}

/**
 * W4: opt-in advisory consult on the claim path. When supplied, the claim
 * evaluation additionally asks this injected lease manager whether the
 * claimant is a *suspended contender* on the resource — Mastra-style
 * follower suspension (`MissionLeaseManager.isSuspended`). Purely advisory:
 * it never blocks the claim and never replaces the WorkLease fence/lease
 * mechanics; the verdict travels back on `advisory` in the claim result.
 *
 * The manager is declared structurally so this types module keeps zero
 * runtime imports; `MissionLeaseManager` satisfies it.
 */
export interface ClaimWorkItemLeaseAdvisory {
  /** Injected lease namespace (e.g. a `MissionLeaseManager` instance). */
  manager: {
    isSuspended(resource: string, holder: string, now: number): boolean;
    getHolder(resource: string, now: number): string | undefined;
  };
  /** Lease resource consulted; defaults to the claimed work item id. */
  resource?: string;
  /** Evaluation instant (epoch ms); defaults to `Date.now()`. */
  now?: number;
}

export interface ClaimWorkItemInput {
  /** Executors require fresh ownership; an idempotent retry must never execute twice. */
  requireNewLease?: boolean;
  itemId: string;
  actorPeerId: string;
  actorUserId?: string;
  purpose: string;
  ttlMs?: number;
  expectedVersion?: number;
  idempotencyKey?: string;
  /** R5: normalized payload hash bound to idempotencyKey (compared on replay when both sides carry one). */
  payloadHash?: string;
  traceId?: string;
  metadata?: Record<string, unknown>;
  /** W4 opt-in: consult an injected lease manager for contender suspension. */
  leaseAdvisory?: ClaimWorkItemLeaseAdvisory;
}

export interface ReleaseWorkItemInput {
  /** Trusted executor result, persisted before this exact-lease release. */
  effectDisposition?: 'completed' | 'pre_effect';
  itemId: string;
  leaseId: string;
  actorPeerId: string;
  actorUserId?: string;
  expectedVersion?: number;
  nextStatus?: WorkItemStatus;
  summary?: string;
  traceId?: string;
  metadata?: Record<string, unknown>;
}

export interface RenewWorkItemLeaseInput {
  leaseId: string;
  ttlMs?: number;
  expectedVersion?: number;
  /** Refuse renewal when this actor no longer holds the lease. */
  actorPeerId?: string;
}

export interface HandoffWorkItemInput {
  itemId: string;
  fromLeaseId: string;
  fromPeerId: string;
  toPeerId: string;
  toUserId?: string;
  purpose: string;
  ttlMs?: number;
  expectedVersion?: number;
  idempotencyKey?: string;
  traceId?: string;
  correlationId?: string;
  handoffPacket?: HandoffPacket;
  metadata?: Record<string, unknown>;
}

export interface RecordMissionHandoffInput {
  missionId: string;
  fromPersona: string;
  toPersona: string;
  handoffPacket: HandoffPacket;
}

export interface WorkItemFilter {
  boardId?: string;
  projectId?: string;
  tenantSlugs?: string[];
  tenant_slugs?: string[];
  organizationIds?: string[];
  organization_ids?: string[];
  projectIds?: string[];
  project_ids?: string[];
  source?: WorkItemSource | WorkItemSource[];
  status?: WorkItemStatus | WorkItemStatus[];
  assigneePeerId?: string;
  assigneeUserId?: string;
  labels?: string[];
  text?: string;
  /** D1: only top-level WorkItems (Issues). Default false: every item. */
  topLevelOnly?: boolean;
  /** D1: only the direct children of this parent Issue. */
  parentItemId?: string;
}
