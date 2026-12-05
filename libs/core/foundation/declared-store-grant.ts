/**
 * S4 slice 3 of the scope/identity/grant consolidation (ADR concept-model-v2
 * D6): store grants declared in security-policy.json `store_grants`, replacing
 * the former store-only Authority Roles.
 *
 * A declared store grant is not an Authority Role. It has no role card, is not
 * in the authority role index or `authority_role_permissions`, can never be
 * assumed by name (`withExecutionContext` refuses it) and is never inherited
 * from SYSTEM_ROLE / MISSION_ROLE / a delegated child env (tier-guard denies all
 * I/O to a process running as the name). Only the store facade that owns the
 * store issues it, through authority.ts `withStoreGrant`, after the issuance
 * right check (role-assumption-policy, the same RA-02 rule the former role
 * assumption used) and the tenant binding check. While it is live, the
 * operations it may perform are exactly its declaration in
 * `store_grants.<name>` (`allow_read` / `allow_write` / `deny_read` /
 * `deny_read_descendants` / `narrow`), bound to the issuance tenant
 * (and organization).
 *
 * The live state is a module-private token carried by the execution scope the
 * grant opens: a scope built directly on the (globalThis-reachable) execution
 * scope storage, a copied token after the grant closed, or a scope without a
 * token resolves no declaration. One `@agent/core` instance per process is a
 * precondition (as for every store grant, G2).
 */
import { currentExecutionScope } from './execution-scope.js';
import { isBaseAuthorityRoleName } from './base-authority-role.js';

export interface DeclaredStoreGrantDefinition {
  /**
   * The base Authority Role the grant's operations are evaluated on — the
   * former role's default persona's bundle, so the decisions inside the grant
   * are unchanged (S4 slice 4: formerly `persona: 'worker'`).
   */
  readonly baseRole?: 'base_worker';
  /** The grant is bound to an explicit tenant, equal to the caller's active tenant. */
  readonly tenantBound: boolean;
  /**
   * A cross-store read (scope model P4): every issuance is a disclosure,
   * recorded in the audit chain before the grant opens (fail closed).
   */
  readonly disclosure?: true;
}

/**
 * The declared store grants. Every name here has a `store_grants` entry in
 * security-policy.json and no Authority Role card (libs/core/testing/store-grant-equivalence.test.ts).
 */
export const DECLARED_STORE_GRANTS: Readonly<Record<string, DeclaredStoreGrantDefinition>> =
  Object.freeze({
    // localization/locale.ts: the tenant reply locale, bound to the turn's tenant.
    scope_locale_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // mesh/peer-conversation.ts, peer-task-exchange.ts: a tenant's peer catalogs and profile.
    peer_catalog_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // mesh/peer-task-exchange.ts: an accepted peer task's report and the tenant artifact index.
    peer_task_artifact_writer: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // scripts/onboarding/onboarding_first_job_tenant_status.ts: one tenant profile.
    first_job_tenant_status_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // authn/authn-providers.ts, concierge viewer-context.ts: the viewer token registry.
    chronos_token_registry_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // agent/nhi-lifecycle-governance.ts: accountable member status.
    nhi_accountability_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // secret/credential-eligibility-deps.ts: member tenant role ({member, tenant, role} only).
    member_owner_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // operator-surface selection-service.ts: the reasoning route settings and their history.
    reasoning_settings_writer: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // analysis/metrics.ts: the partitioned metrics ledgers for cap enforcement (numbers only).
    metrics_cap_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // knowledge/operational-learning.ts: organization learning candidates.
    operational_learning_writer: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // organization/deal-store.ts: a tenant's deal files.
    customer_decision_deal_note_writer: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: true,
    }),
    // secret/credential-allocations.ts: a tenant's credential allocation records.
    credential_allocation_reader: Object.freeze({ tenantBound: true }),
    // governance/grant-store.ts: one tenant's standing-grant record partition.
    credential_allocation_store: Object.freeze({ tenantBound: true }),
    // scripts/reasoning/reasoning_credential_probe.ts: the probe's mission read
    // and API-verification proof partition, bound to the probed tenant.
    credential_probe_store: Object.freeze({ tenantBound: true }),
    // secret/secret-bridge.ts, secret-actuator helpers, secret/secret-guard.ts:
    // the operator's file vault under vault/secrets/ (not a tenant partition).
    secret_vault_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // secret/secret-guard.ts: the operator's personal connection documents
    // (knowledge/personal/connections/) shared by every introduction flow.
    personal_connections_store: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: false,
    }),
    // decision-ledger/ledger.ts call sites: one tenant's decision ledger and
    // customer actor registries.
    decision_ledger_store: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // actuators/ingest-actuator commit.ts: the landing card + asset ledger of
    // the ingested tenant (public/ingest on steward approval).
    ingest_knowledge_store: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // governance/ledger.ts: one tenant's hybrid ledger partition.
    tenant_ledger_store: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // workforce/delegation-store-partition.ts: one tenant's delegated-task partition.
    delegation_record_store: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // governance/approval-store-location.ts: one tenant's approval store partition.
    tenant_approval_store: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // governance/approval-store-location.ts: the tenant directory names of the approval store.
    tenant_approval_partition_index_reader: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: false,
    }),
    // governance/audit-chain.ts tenant mirror (seam registered by authority.ts), bound per entry.
    audit_mirror_writer: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // governance/audit-chain.ts tenant mirror verify (reader seam registered by
    // authority.ts): tenant-bound like tenant_ledger_store so a caller bound to
    // another tenant cannot bind it and the verifier withholds that partition.
    audit_mirror_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // foundation/operational-store-policy.ts (seam registered by authority.ts): ops alert files.
    ops_alert_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // tenant registry: one tenant profile (operational membership, mission, egress, workspace).
    workspace_tenant_registry_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: true }),
    // tenant registry: the tenant directory listing only (descendant reads denied).
    workspace_tenant_registry_index_reader: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: false,
    }),
    // surface/operator-notifications.ts: the operator notification routing preferences file.
    notification_preferences_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // tool/tool-runtime-policy.ts: the canonical tool runtime policy and its configured overlay.
    tool_runtime_policy_reader: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // Owner decision (2026-11-10): deny-only roles become explicit deny declarations
    // (store_grants.<name>.narrow) on the grant their facade opens, not roles.
    // task/deliverable-inbox.ts addInboxEntry (bolt review, operator hand-off, escalation).
    deliverable_inbox_writer: Object.freeze({ tenantBound: false }),
    // organization/customer-channel-binding.ts, scripts/customer-channel/bindings.ts.
    customer_channel_binding_store: Object.freeze({ tenantBound: true }),
    // mission/mission-decision-lock.ts, inside the exact archived state capability.
    archived_mission_state_reader: Object.freeze({ tenantBound: true }),
    // Owner decision: flow writers are issued per write by the flow's facade.
    // surface/concierge-management-access.ts, per request inside its exact writer capability.
    concierge_management_writer: Object.freeze({ tenantBound: false }),
    // dot/dot-lifecycle.ts (the decomposed dot_lifecycle_writer), per charter/runtime write.
    dot_charter_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    dot_lifecycle_runtime_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // Owner decision: cross-store readers are audited disclosures (scope model P4).
    // surface/workspace-graph.ts (system scope), concierge home-dashboard.ts.
    workspace_graph_reader: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: false,
      disclosure: true,
    }),
    // surface/concierge-management-access.ts, inside its exact read-only capability.
    concierge_management_reader: Object.freeze({ tenantBound: false, disclosure: true }),
    // mesh/peer-auto-reply.ts: tenant knowledge for an opt-in peer reply.
    peer_responder_reader: Object.freeze({
      baseRole: 'base_worker',
      tenantBound: true,
      disclosure: true,
    }),
    // knowledge/host-session-recall.ts: a tenant's promoted lanes recalled into a direct host session.
    host_session_recall_reader: Object.freeze({ tenantBound: true, disclosure: true }),
    // daemon/environment-capability.ts: the env:bootstrap setup receipt store (system scope).
    env_setup_receipt_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
    // actuators/meeting-browser-driver cookie-store.ts: persisted session cookie jars.
    browser_cookie_store: Object.freeze({ baseRole: 'base_worker', tenantBound: false }),
  });

export function isDeclaredStoreGrantName(name: string | undefined): boolean {
  return typeof name === 'string' && Object.hasOwn(DECLARED_STORE_GRANTS, name);
}

export function declaredStoreGrantDefinition(
  name: string
): DeclaredStoreGrantDefinition | undefined {
  return Object.hasOwn(DECLARED_STORE_GRANTS, name) ? DECLARED_STORE_GRANTS[name] : undefined;
}

// Global like the execution-scope registry: a src module and its built dist
// copy are two module instances in the same process, and a token opened by
// one must still resolve in the other's liveDeclaredStoreGrant() — otherwise
// dev/tsx mixes (script importing src paths while packages resolve to dist)
// see every grant's I/O denied as STORE_GRANT_REQUIRED.
const LIVE_TOKENS_KEY = Symbol.for('kyberion.core.declared-store-grant-tokens.v1');
const liveTokens: WeakMap<object, string> =
  (globalThis as Record<symbol, WeakMap<object, string> | undefined>)[LIVE_TOKENS_KEY] ??
  ((globalThis as Record<symbol, WeakMap<object, string> | undefined>)[LIVE_TOKENS_KEY] =
    new WeakMap());

/** Open a grant token for `name`. Import-restricted to authority.ts (boundary test). */
export function openDeclaredStoreGrantToken(name: string): object {
  if (!isDeclaredStoreGrantName(name))
    throw new Error(`[STORE_GRANT_UNKNOWN] '${name}' is not a declared store grant`);
  const token = Object.freeze({});
  liveTokens.set(token, name);
  return token;
}

/** Revoke a grant token. Import-restricted to authority.ts (boundary test). */
export function closeDeclaredStoreGrantToken(token: object): void {
  liveTokens.delete(token);
}

/** The declared store grant live in the current execution scope, if any. */
export function liveDeclaredStoreGrant(): string | undefined {
  const scope = currentExecutionScope();
  const token = scope?.storeGrantToken;
  if (!token) return undefined;
  const name = liveTokens.get(token);
  return name !== undefined && name === scope?.assumedRole ? name : undefined;
}

type PermissionRecord = Record<string, unknown>;

/**
 * The shape the tier guard reads from a role or grant permission record. The
 * values are not validated here (the policy is schema-checked); readers keep
 * their own fail-closed checks.
 */
export interface PolicyPermissionRecord {
  allow_read?: string[];
  allow_write?: string[];
  deny_read?: unknown;
  deny_read_descendants?: unknown;
  narrow?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is PermissionRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The permission record the tier guard evaluates for `role`. A declared store
 * grant name resolves only its `store_grants` declaration, and only while that
 * grant is live in the current scope — never an `authority_role_permissions`
 * entry of the same name (a role created later under a grant's name cannot
 * change what the grant permits). Any other name resolves its
 * `authority_role_permissions` entry. Returns `undefined` when there is no
 * record, and the raw (possibly malformed) value otherwise so callers keep
 * their own fail-closed checks.
 */
export function rolePermissionRecord(
  policy: unknown,
  role: string | undefined
): PolicyPermissionRecord | undefined {
  if (!role || !isRecord(policy)) return undefined;
  // S4 slice 4: a base Authority Role is never a principal's own role; running as its
  // name (SYSTEM_ROLE / MISSION_ROLE) resolves no record (the tier guard adds a base
  // role only through the principal's persona).
  if (isBaseAuthorityRoleName(role)) return undefined;
  if (isDeclaredStoreGrantName(role)) {
    if (liveDeclaredStoreGrant() !== role) return undefined;
    const grants = policy.store_grants;
    return isRecord(grants) && Object.hasOwn(grants, role)
      ? (grants[role] as PolicyPermissionRecord | undefined)
      : undefined;
  }
  const roles = policy.authority_role_permissions;
  return isRecord(roles) && Object.hasOwn(roles, role)
    ? (roles[role] as PolicyPermissionRecord | undefined)
    : undefined;
}
