/**
 * Read-only proof half of scoped learning promotion under the tenant's
 * accountability charter (the deciding half is scoped-learning-charter.ts;
 * kept apart so the verifier never reaches the charter gate's import graph).
 *
 * Scoped learning promotion under the tenant's accountability charter
 * (harness accountability kernel; owner decision 2026-12-03: learning
 * promotion does not need a per-candidate human approval).
 *
 * The human who signed a charter naming `learning_promotion` answers for every
 * promotion it decides, as the steward. The proof that replaces the per-
 * candidate approval record is the charter ledger: a consumption entry whose
 * correlation id is this candidate's exact effect binding
 * (`scoped-learning:<payload digest>:<destination>`), so the decision covers
 * exactly the curated content and the publication path — a changed payload is
 * a new decision. The receipt's `approval_ref` is `charter:<charter_id>`.
 *
 * Fails closed: no tenant charter, a charter that does not name the type, a
 * gate that does not allow, a signer without tenant owner/approver authority,
 * or any error means no decision; the human approval path stays available.
 * Scoped learnings are confidential-tier only, so the public tier is never
 * reached from here.
 */
import { withExecutionContext } from '../authority.js';
import {
  assertCharterId,
  findActiveCharter,
  readCharter,
  readCharterLedger,
} from '../governance/accountability-charter-registry.js';
import type { Charter } from '../governance/accountability-charter.js';
import { delegatedDecisionPolicy } from '../governance/accountability-charter.js';
import { resolveAccountableHuman } from '../organization/member-registry.js';
import {
  approvedLearningPayloadDigest,
  assertScopedLearningScope,
  scopedLearningMarkdownPath,
  type ScopedLearningApproval,
} from './scoped-learning-domain.js';
import type { MemoryCandidate } from './memory-promotion-queue.js';

export const LEARNING_PROMOTION_DECISION_TYPE = 'learning_promotion';
export const CHARTER_LEARNING_REF_PREFIX = 'charter:';

export function isCharterLearningApprovalRef(ref: string | undefined): boolean {
  return typeof ref === 'string' && ref.startsWith(CHARTER_LEARNING_REF_PREFIX);
}

/** Same binding as the human approval (scoped-learning-approval-verifier.ts). */
export function charterScope(candidate: MemoryCandidate) {
  const scoped = assertScopedLearningScope(candidate.scope!);
  const digest = approvedLearningPayloadDigest(candidate);
  const destination = scopedLearningMarkdownPath(scoped, candidate.candidate_id);
  const b = { digest, effect: 'scoped-learning:' + digest + ':' + destination };
  return { b, scope: { kind: 'organization' as const, tenant_slug: scoped.tenant_slug! } };
}

/**
 * Charters and their ledgers live in the tenant's confidential tier; read and
 * append them as mission_controller bound to the candidate's tenant, the same
 * context the publication proof uses for the tenant's files.
 */
export function inTenant<T>(candidate: MemoryCandidate, fn: () => T): T {
  const scoped = assertScopedLearningScope(candidate.scope!);
  return withExecutionContext(
    'mission_controller',
    fn,
    undefined,
    scoped.tenant_slug,
    scoped.organization_id
  );
}

/** The signer must still hold owner/approver authority in the candidate's tenant. */
export function assertSignerAuthority(charter: Charter, tenantSlug: string): string {
  const actor = charter.accountable.actor;
  const member = withExecutionContext('sovereign_concierge', () => resolveAccountableHuman(actor));
  const membership = member?.memberships.find((row) => row.tenant_slug === tenantSlug);
  if (
    !/^user:[a-z][a-z0-9-]{1,30}$/.test(actor) ||
    member?.status !== 'active' ||
    !membership ||
    !['owner', 'approver'].includes(membership.role)
  )
    throw new Error(
      '[LEARNING_APPROVAL_AUTHORITY] The charter signer has no tenant approval authority'
    );
  return actor;
}

/**
 * True when the tenant's active charter names `learning_promotion`. Reads
 * only — consumes nothing; use it to skip opening a human request.
 */
export function charterCoversLearningPromotion(candidate: MemoryCandidate): boolean {
  try {
    const { scope } = charterScope(candidate);
    const charter = inTenant(candidate, () => findActiveCharter(scope, new Date()));
    return (
      !!charter &&
      delegatedDecisionPolicy(charter.envelope, LEARNING_PROMOTION_DECISION_TYPE) !== 'forbid'
    );
  } catch {
    return false;
  }
}

/**
 * Verifies a `charter:<id>` reference for this exact candidate and returns the
 * steward receipt. Throws `[LEARNING_APPROVAL_REQUIRED]` otherwise. Re-run on
 * every read, like the human branch: the ledger entry must still bind this
 * payload and destination, and the signer must still hold tenant authority.
 */
export function verifyScopedLearningCharterRef(
  candidate: MemoryCandidate,
  approvalRef: string
): ScopedLearningApproval {
  const charterId = approvalRef.slice(CHARTER_LEARNING_REF_PREFIX.length);
  try {
    assertCharterId(charterId);
  } catch {
    throw new Error('[LEARNING_APPROVAL_REQUIRED] Expected charter:<charter_id>');
  }
  const { b, scope } = charterScope(candidate);
  const charter = inTenant(candidate, () => readCharter(scope, charterId));
  if (!charter)
    throw new Error('[LEARNING_APPROVAL_REQUIRED] The deciding charter record is missing');
  if (delegatedDecisionPolicy(charter.envelope, LEARNING_PROMOTION_DECISION_TYPE) === 'forbid')
    throw new Error(
      '[LEARNING_APPROVAL_REQUIRED] The charter does not delegate learning_promotion'
    );
  const entry = inTenant(candidate, () => readCharterLedger(charter)).find(
    (row) =>
      row.kind === 'consumption' &&
      (row as { correlation_id?: string }).correlation_id === b.effect &&
      ['allow', 'allow_notify'].includes((row as { decision?: string }).decision ?? '')
  ) as { ts: string } | undefined;
  if (!entry || !Number.isFinite(Date.parse(entry.ts)))
    throw new Error(
      '[LEARNING_APPROVAL_REQUIRED] The charter ledger has no decision for this exact content'
    );
  const decidedAt = Date.parse(entry.ts);
  if (
    decidedAt < Date.parse(charter.accountable.accepted_at) ||
    decidedAt > Date.parse(charter.accountable.expires_at)
  )
    throw new Error('[LEARNING_APPROVAL_EXPIRED] The charter was not valid when it decided');
  const steward = assertSignerAuthority(charter, scope.tenant_slug);
  return {
    version: 1,
    payload_digest: b.digest,
    approval_ref: approvalRef,
    decided_by: { kind: 'human', id: steward },
    approved_at: entry.ts,
    channel: 'steward',
  };
}
