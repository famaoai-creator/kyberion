/**
 * Shadow review dispositions for the external-asset security ledger.
 *
 * Phase 5 of external-asset-inventory.md asks someone to decide, for each
 * shadow-flagged service (unknown owner or contract), whether to retire the
 * entry, supply its governance fields, or accept it with a recorded reason.
 * Before this module that decision was a free-text approval request, and a
 * person then had to re-run `--retire` / `--draft --set` by hand.
 *
 * Now the agent writes the dispositions as a plan. The plan is bound to the
 * ledger heads it was written against (`asset_id@vN`), so a digest names
 * exactly what will be appended. Either:
 *
 * - the tenant's accountability charter names `security_ledger_disposition`.
 *   The charter ledger then records the decision, with the digest as its
 *   correlation id, and the plan is applied at once with
 *   `approval_id: charter:<id>`. The registry is internal and append-only,
 *   so every disposition stays visible and reversible by a later version; or
 * - a person approves the approval request filed for that digest, and the
 *   same plan is applied against that approval. The approval must be usable
 *   (separation of duties), and the digest must still match the heads. Once
 *   applied, the heads move on, so the same approval cannot apply twice.
 */
import { withExecutionContext } from '../authority.js';
import { sha256Hex } from '../foundation/hash.js';
import { nowIso } from '../foundation/time.js';
import { approvalUsabilityRefusal } from '../governance/approval-separation-of-duties.js';
import {
  isApprovalRequestExpired,
  loadApprovalRequest,
} from '../governance/approval-store-reader.js';
import { decideUnderCharter } from '../governance/delegated-decision-charter.js';
import {
  appendSecurityRecord,
  listSecurityAssets,
  type PromoteOptions,
  type SecurityAssetRecord,
  type SecurityLedgerPathOptions,
} from './security-asset-ledger.js';

export const SECURITY_LEDGER_DISPOSITION_DECISION = 'security_ledger_disposition';
export const SECURITY_LEDGER_APPROVAL_CHANNEL = 'terminal';
const CHARTER_REF_PREFIX = 'charter:';

export type ShadowDispositionAction = 'retire' | 'govern' | 'accept';
export type ShadowDispositionGovernance = NonNullable<PromoteOptions['overrides']>;

const GOVERNANCE_KEYS: ReadonlyArray<keyof ShadowDispositionGovernance> = [
  'owner',
  'department',
  'contract_ref',
  'auth_method',
  'mfa_status',
  'log_access',
  'account_admin',
  'data_classification',
];

export interface ShadowDisposition {
  service_id: string;
  action: ShadowDispositionAction;
  /** Governance fields to supply; required for `govern`, refused otherwise. */
  set?: ShadowDispositionGovernance;
  /** Why this disposition is right; recorded on the appended version. */
  justification: string;
}

export interface BoundShadowDispositions {
  tenant: string;
  /** sha256 over the tenant, each target head and its disposition. */
  digest: string;
  items: Array<ShadowDisposition & { head: string }>;
}

function fail(message: string): never {
  throw new Error(`[SECURITY_LEDGER_DISPOSITION] ${message}`);
}

/** Validates the plan's shape: `{dispositions: [...]}` or a bare array. */
export function parseShadowDispositions(raw: unknown): ShadowDisposition[] {
  const list = Array.isArray(raw)
    ? raw
    : raw &&
        typeof raw === 'object' &&
        Array.isArray((raw as { dispositions?: unknown }).dispositions)
      ? (raw as { dispositions: unknown[] }).dispositions
      : fail('expected {dispositions: [{service_id, action, justification, set?}]}');
  if (list.length === 0) fail('the plan has no dispositions');
  return list.map((value, index) => {
    if (!value || typeof value !== 'object') fail(`disposition ${index} must be an object`);
    const item = value as Record<string, unknown>;
    const serviceId = String(item.service_id ?? '').trim();
    const action = item.action as ShadowDispositionAction;
    const justification = String(item.justification ?? '').trim();
    if (!serviceId) fail(`disposition ${index} needs service_id`);
    if (!['retire', 'govern', 'accept'].includes(action))
      fail(`${serviceId}: action must be retire, govern or accept`);
    if (!justification) fail(`${serviceId}: justification is required`);
    const set = item.set as Record<string, unknown> | undefined;
    if (action === 'govern') {
      if (!set || typeof set !== 'object' || Object.keys(set).length === 0)
        fail(`${serviceId}: govern needs set with governance fields`);
      for (const [key, v] of Object.entries(set)) {
        if (!GOVERNANCE_KEYS.includes(key as keyof ShadowDispositionGovernance))
          fail(`${serviceId}: set only accepts ${GOVERNANCE_KEYS.join(', ')}`);
        if (typeof v !== 'string' || !v.trim()) fail(`${serviceId}: set.${key} must be text`);
      }
    } else if (set !== undefined) {
      fail(`${serviceId}: set applies to govern only`);
    }
    return {
      service_id: serviceId,
      action,
      justification,
      ...(action === 'govern' ? { set: set as ShadowDispositionGovernance } : {}),
    };
  });
}

function canonicalSet(set: ShadowDispositionGovernance | undefined) {
  if (!set) return undefined;
  return Object.fromEntries(Object.entries(set).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Binds the plan to the ledger's current heads. Every target must be an
 * active, shadow-flagged service, named once.
 */
export function bindShadowDispositions(
  tenant: string,
  dispositions: ShadowDisposition[],
  options: SecurityLedgerPathOptions = {}
): BoundShadowDispositions {
  const heads = new Map(
    listSecurityAssets(tenant, options)
      .filter((r) => r.status === 'active')
      .map((r) => [r.service_id, r])
  );
  const seen = new Set<string>();
  const items = dispositions
    .map((d) => {
      if (seen.has(d.service_id)) fail(`${d.service_id} is named twice`);
      seen.add(d.service_id);
      const head = heads.get(d.service_id);
      if (!head) fail(`${d.service_id} has no active ledger record`);
      if (!head.entry.shadow) fail(`${d.service_id} is not shadow-flagged`);
      return { ...d, set: canonicalSet(d.set), head: `${head.asset_id}@v${head.version}` };
    })
    .sort((a, b) => (a.service_id < b.service_id ? -1 : 1))
    .map(({ set, ...rest }) => ({ ...rest, ...(set ? { set } : {}) }));
  const digest = sha256Hex(JSON.stringify({ tenant, items }));
  return { tenant, digest, items };
}

export function dispositionCorrelationId(plan: BoundShadowDispositions): string {
  return `security-ledger:${plan.tenant}:dispositions:${plan.digest}`;
}

/** One line per disposition, for the approval card and dry runs. */
export function describeShadowDispositions(plan: BoundShadowDispositions): string {
  return plan.items
    .map((d) => {
      const set = d.set
        ? ' ' +
          Object.entries(d.set)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')
        : '';
      return `- ${d.service_id} (${d.head}): ${d.action}${set} — ${d.justification}`;
    })
    .join('\n');
}

/**
 * Decides the plan under the tenant charter. Returns `charter:<id>`, or null
 * when no charter decides (the approval request stays the path).
 */
export function decideShadowDispositionsUnderCharter(
  plan: BoundShadowDispositions,
  opts: { agentId?: string; now?: Date } = {}
): string | null {
  if (plan.tenant === 'common') return null;
  const result = withExecutionContext(
    'mission_controller',
    () =>
      decideUnderCharter({
        decisionType: SECURITY_LEDGER_DISPOSITION_DECISION,
        scope: { kind: 'organization', tenant_slug: plan.tenant },
        operationId: dispositionCorrelationId(plan),
        intentId: 'security:ledger_disposition',
        payload: {
          digest: plan.digest,
          dispositions: plan.items.map(({ service_id, action }) => ({ service_id, action })),
        },
        agentId: opts.agentId ?? 'security-ledger',
        ...(opts.now ? { now: opts.now } : {}),
      }),
    undefined,
    plan.tenant
  );
  return result ? CHARTER_REF_PREFIX + result.charterId : null;
}

/**
 * Verifies that a person approved this exact plan: the request's correlation
 * id names the digest, it is approved and unexpired, and it is usable under
 * separation of duties.
 */
export function assertDispositionApproval(plan: BoundShadowDispositions, approvalId: string): void {
  const record = loadApprovalRequest(SECURITY_LEDGER_APPROVAL_CHANNEL, approvalId);
  if (!record) fail(`approval request ${approvalId} was not found`);
  if (record.correlationId !== dispositionCorrelationId(plan))
    fail(
      `approval request ${approvalId} is for a different plan or ledger state — file a new request for this plan`
    );
  if (record.status !== 'approved') fail(`approval request ${approvalId} is ${record.status}`);
  if (isApprovalRequestExpired(record)) fail(`approval request ${approvalId} has expired`);
  const refusal = approvalUsabilityRefusal(record, 'security_ledger_disposition');
  if (refusal) fail(refusal);
}

export interface AppliedShadowDisposition {
  service_id: string;
  action: ShadowDispositionAction;
  version: number;
  shadow: boolean;
}

/**
 * Appends one version per disposition. The heads must still be the ones the
 * plan was bound to; all records are built before any is appended.
 */
export function applyShadowDispositions(
  plan: BoundShadowDispositions,
  opts: SecurityLedgerPathOptions & { promotedBy: string; approvalId: string }
): AppliedShadowDisposition[] {
  if (!opts.promotedBy?.trim()) fail('promotedBy is required');
  const current = bindShadowDispositions(plan.tenant, plan.items, opts);
  if (current.digest !== plan.digest) fail('the ledger changed since the plan was bound');
  const heads = new Map(
    listSecurityAssets(plan.tenant, opts).map((r) => [r.service_id, r] as const)
  );
  const at = nowIso();
  const records: SecurityAssetRecord[] = plan.items.map((d) => {
    const head = heads.get(d.service_id)!;
    const note = `disposition:${d.action}:${d.justification}`;
    const entry = {
      ...head.entry,
      ...(d.action === 'govern' ? d.set : {}),
      provenance: {
        ...(head.entry.provenance ?? {}),
        evidence: [...(head.entry.provenance?.evidence ?? []), note],
      },
    };
    entry.shadow = !(entry.owner !== 'unknown' && entry.contract_ref !== 'none');
    if (d.action === 'accept') {
      // Accepted as is: the service stays shadow, but a decision now covers it.
      entry.review_status = 'verified';
      entry.last_verified = at.slice(0, 10);
    }
    return {
      asset_id: head.asset_id,
      service_id: head.service_id,
      entry,
      promoted_at: at,
      promoted_by: opts.promotedBy,
      approval_id: opts.approvalId,
      version: head.version + 1,
      supersedes: `${head.asset_id}@v${head.version}`,
      status: d.action === 'retire' ? 'retired' : 'active',
      ...(d.action === 'retire' ? { retired_at: at } : {}),
    };
  });
  for (const record of records) appendSecurityRecord(plan.tenant, record, opts);
  return records.map((r, i) => ({
    service_id: r.service_id,
    action: plan.items[i]!.action,
    version: r.version,
    shadow: r.entry.shadow,
  }));
}
