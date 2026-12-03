/**
 * Deciding half of scoped learning promotion under the tenant charter; the
 * proof and its rationale are in scoped-learning-charter-proof.ts.
 */
import { readCharter } from '../governance/accountability-charter-registry.js';
import { decideUnderCharter } from '../governance/delegated-decision-charter.js';
import type { MemoryCandidate } from './memory-promotion-queue.js';
import {
  assertSignerAuthority,
  charterScope,
  CHARTER_LEARNING_REF_PREFIX,
  inTenant,
  LEARNING_PROMOTION_DECISION_TYPE,
} from './scoped-learning-charter-proof.js';

/**
 * Decides this exact candidate under the tenant charter. Returns the approval
 * reference to record (`charter:<id>`), or null when the charter does not
 * decide — the caller keeps the human path.
 */
export function decideScopedLearningUnderCharter(
  candidate: MemoryCandidate,
  opts: { now?: Date } = {}
): string | null {
  try {
    const { b, scope } = charterScope(candidate);
    const result = inTenant(candidate, () =>
      decideUnderCharter({
        decisionType: LEARNING_PROMOTION_DECISION_TYPE,
        scope,
        operationId: b.effect,
        intentId: 'knowledge:learning_promotion',
        payload: { candidate_id: candidate.candidate_id, payload_digest: b.digest },
        agentId: 'memory-promotion',
        ...(opts.now ? { now: opts.now } : {}),
      })
    );
    if (!result) return null;
    const charter = inTenant(candidate, () => readCharter(scope, result.charterId));
    if (!charter) return null;
    assertSignerAuthority(charter, scope.tenant_slug);
    return CHARTER_LEARNING_REF_PREFIX + result.charterId;
  } catch {
    return null;
  }
}
