/**
 * Ontology ratification under the tenant's accountability charter.
 *
 * Owner decision 2026-12-03: learning promotion does not need a per-item
 * human approval when the tenant's owner or approver signed a charter naming
 * `learning_promotion`. A ratified ontology revision is the same kind of
 * learning: an immutable, verified candidate published to the tenant's
 * confidential tier (the destination is never public). The human who signed
 * the charter answers for it.
 *
 * The proof is the charter ledger, as for scoped learnings: a consumption
 * entry whose correlation id is the revision's exact effect binding
 * (`ontology-ratification:<revision>:<destination>`). The receipt's
 * `approval_ref` is `charter:<charter_id>`, and every read checks again that
 * the ledger still holds that decision, that the charter was valid when it
 * decided, and that the signer still holds tenant owner/approver authority.
 *
 * Cross-tenant alignment disclosure is not covered: it crosses a tenant
 * boundary and stays with a human.
 */
import { withExecutionContext } from '../authority.js';
import {
  assertCharterId,
  readCharter,
  readCharterLedger,
} from '../governance/accountability-charter-registry.js';
import { delegatedDecisionPolicy } from '../governance/accountability-charter.js';
import { decideUnderCharter } from '../governance/delegated-decision-charter.js';
import {
  assertSignerAuthority,
  CHARTER_LEARNING_REF_PREFIX,
  LEARNING_PROMOTION_DECISION_TYPE,
} from './scoped-learning-charter-proof.js';

export interface OntologyCharterBinding {
  /** `ontology-ratification:<revision>:<destination>` */
  effect: string;
  revision: string;
  tenantSlug: string;
  organizationId?: string;
}

export function isOntologyCharterRef(ref: string): boolean {
  return ref.startsWith(CHARTER_LEARNING_REF_PREFIX);
}

/** Charters and their ledgers live in the tenant's confidential tier. */
function inTenant<T>(binding: OntologyCharterBinding, fn: () => T): T {
  return withExecutionContext(
    'mission_controller',
    fn,
    undefined,
    binding.tenantSlug,
    binding.organizationId
  );
}

const scopeOf = (binding: OntologyCharterBinding) => ({
  kind: 'organization' as const,
  tenant_slug: binding.tenantSlug,
});

/**
 * Verifies a `charter:<id>` reference for this exact revision and destination.
 * Throws `[ONTOLOGY_APPROVAL]` otherwise.
 */
export function verifyOntologyCharterRef(
  approvalRef: string,
  binding: OntologyCharterBinding
): { decidedBy: string; decidedAt: string; charterId: string } {
  const charterId = approvalRef.slice(CHARTER_LEARNING_REF_PREFIX.length);
  try {
    assertCharterId(charterId);
  } catch {
    throw new Error('[ONTOLOGY_APPROVAL] Expected charter:<charter_id>');
  }
  const charter = inTenant(binding, () => readCharter(scopeOf(binding), charterId));
  if (!charter) throw new Error('[ONTOLOGY_APPROVAL] The deciding charter record is missing');
  if (delegatedDecisionPolicy(charter.envelope, LEARNING_PROMOTION_DECISION_TYPE) === 'forbid')
    throw new Error('[ONTOLOGY_APPROVAL] The charter does not delegate learning_promotion');
  const entry = inTenant(binding, () => readCharterLedger(charter)).find(
    (row) =>
      row.kind === 'consumption' &&
      (row as { correlation_id?: string }).correlation_id === binding.effect &&
      ['allow', 'allow_notify'].includes((row as { decision?: string }).decision ?? '')
  ) as { ts: string } | undefined;
  const decidedAt = entry ? Date.parse(entry.ts) : NaN;
  if (!Number.isFinite(decidedAt))
    throw new Error('[ONTOLOGY_APPROVAL] The charter ledger has no decision for this revision');
  if (
    decidedAt < Date.parse(charter.accountable.accepted_at) ||
    decidedAt > Date.parse(charter.accountable.expires_at)
  )
    throw new Error('[ONTOLOGY_APPROVAL] The charter was not valid when it decided');
  let decidedBy: string;
  try {
    decidedBy = assertSignerAuthority(charter, binding.tenantSlug);
  } catch {
    throw new Error(
      '[ONTOLOGY_APPROVAL] The charter signer lacks current tenant approval authority'
    );
  }
  return { decidedBy, decidedAt: entry!.ts, charterId };
}

/**
 * Decides this exact revision under the tenant charter. Returns the approval
 * reference to pass to `ratifyOntologyDraft` (`charter:<id>`), or null when
 * the charter does not decide — the human review stays available.
 */
export function decideOntologyRatificationUnderCharter(
  binding: OntologyCharterBinding,
  opts: { now?: Date } = {}
): string | null {
  try {
    const result = inTenant(binding, () =>
      decideUnderCharter({
        decisionType: LEARNING_PROMOTION_DECISION_TYPE,
        scope: scopeOf(binding),
        operationId: binding.effect,
        intentId: 'knowledge:ontology_ratification',
        payload: { revision: binding.revision },
        agentId: 'ontology-reviewer',
        ...(opts.now ? { now: opts.now } : {}),
      })
    );
    if (!result) return null;
    const ref = CHARTER_LEARNING_REF_PREFIX + result.charterId;
    verifyOntologyCharterRef(ref, binding);
    return ref;
  } catch {
    return null;
  }
}
