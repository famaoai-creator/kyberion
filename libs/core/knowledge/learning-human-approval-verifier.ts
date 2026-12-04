/**
 * Read-only proof checks for the authenticated human approval of a learning
 * candidate that is not an exact-scope organization SOP (those use
 * `scoped-learning-approval-verifier.ts`). This is the path a human takes to
 * approve a candidate the running agent proposed: the self-approval check
 * (`[LEARNING_SELF_APPROVAL]`) refuses the agent, never this verified human.
 * Kept free of approval writers so the memory queue can load it.
 */
import { withExecutionContext } from '../authority.js';
import { resolveAccountableHuman } from '../organization/member-registry.js';
import {
  isApprovalRequestExpired,
  listApprovalRequests,
  loadApprovalRequest,
} from '../governance/approval-store-reader.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import { assertApprovalUsable } from '../governance/approval-separation-of-duties.js';
import { normalizeApprovalPrincipalId } from '../governance/approval-principal-id.js';
import { sha256Hex } from '../foundation/hash.js';
import type { HumanDecidedBy } from '../mission/mission-types.js';
import type { MemoryCandidate } from './memory-promotion-queue.js';
import { isAuthenticatedScopedLearningDecision } from './scoped-learning-approval-verifier.js';

export const LEARNING_HUMAN_APPROVAL_ROLE = 'infrastructure_sentinel';
export const LEARNING_HUMAN_APPROVAL_CHANNEL = 'terminal';
const EFFECT_PREFIX = 'learning-approval:';

/** A verified authenticated human approval of one exact candidate payload. */
export interface LearningHumanApproval {
  version: 1;
  payload_digest: string;
  approval_ref: string;
  decided_by: HumanDecidedBy;
  approved_at: string;
}

type BindingSubject = Pick<
  MemoryCandidate,
  | 'candidate_id'
  | 'source_type'
  | 'source_ref'
  | 'knowledge_domain'
  | 'proposed_memory_kind'
  | 'summary'
  | 'evidence_refs'
  | 'sensitivity_tier'
  | 'scope'
  | 'curation'
>;

function canonicalScope(scope: MemoryCandidate['scope']): Array<[string, unknown]> | null {
  if (!scope) return null;
  return Object.entries(scope)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
}

/** The exact content an approval binds: what the human saw is what gets approved. */
export function learningHumanApprovalBinding(candidate: BindingSubject) {
  const digest = sha256Hex(
    JSON.stringify({
      version: 1,
      candidate_id: candidate.candidate_id,
      source_type: candidate.source_type,
      source_ref: candidate.source_ref,
      knowledge_domain: candidate.knowledge_domain ?? null,
      proposed_memory_kind: candidate.proposed_memory_kind,
      summary: candidate.summary,
      evidence_refs: candidate.evidence_refs,
      sensitivity_tier: candidate.sensitivity_tier,
      scope: canonicalScope(candidate.scope),
      curation: candidate.curation
        ? {
            title: candidate.curation.title,
            summary: candidate.curation.summary,
            content: candidate.curation.content,
            evidence_refs: candidate.curation.evidence_refs,
          }
        : null,
    })
  );
  const tenant = candidate.scope?.tenant_slug;
  const approvalScope = tenant
    ? {
        tier: candidate.scope!.tier,
        tenant_slug: tenant,
        ...(candidate.scope!.organization_id
          ? { organization_id: candidate.scope!.organization_id }
          : {}),
        ...(candidate.scope!.project_id ? { project_id: candidate.scope!.project_id } : {}),
      }
    : undefined;
  return {
    digest,
    effect: `${EFFECT_PREFIX}${digest}:${candidate.candidate_id}`,
    scope: approvalScope,
  };
}

/** The request (any status) opened for this exact payload, if any. */
export function findLearningHumanApprovalRequest(
  candidate: BindingSubject
): ApprovalRequestRecord | undefined {
  const { effect } = learningHumanApprovalBinding(candidate);
  return withExecutionContext(LEARNING_HUMAN_APPROVAL_ROLE, () =>
    listApprovalRequests({ storageChannels: [LEARNING_HUMAN_APPROVAL_CHANNEL] }).find(
      (record) =>
        record.source?.taskId === candidate.candidate_id &&
        record.accountability?.effectBinding === effect
    )
  );
}

function assertBinding(record: ApprovalRequestRecord, candidate: BindingSubject): void {
  const b = learningHumanApprovalBinding(candidate);
  if (
    record.accountability?.finalDecision !== 'human_only' ||
    record.accountability.payloadHash !== b.digest ||
    record.accountability.effectBinding !== b.effect ||
    record.source?.taskId !== candidate.candidate_id ||
    record.justification?.requestedEffects?.length !== 1 ||
    record.justification.requestedEffects[0] !== b.effect
  )
    throw new Error(
      `[LEARNING_APPROVAL_BINDING] approval does not bind candidate '${candidate.candidate_id}' as it is now — the content changed after the human approved it | next: rerun memory-approve with identical curation, or --request-approval again for the new content`
    );
}

/**
 * Verify `terminal:<request-id>` as an authenticated human approval of this
 * exact candidate content, decided by an active member with approval
 * authority who is not the candidate's proposer.
 */
export function verifyLearningHumanApprovalRef(
  candidate: BindingSubject & Pick<MemoryCandidate, 'proposed_by'>,
  approvalRef: string
): LearningHumanApproval {
  const [channel, id, extra] = String(approvalRef || '').split(':');
  if (channel !== LEARNING_HUMAN_APPROVAL_CHANNEL || !id || extra)
    throw new Error(
      '[LEARNING_APPROVAL_REQUIRED] expected --approval-ref terminal:<request-id> | next: open one with memory-approve <ID> --request-approval'
    );
  const record = withExecutionContext(LEARNING_HUMAN_APPROVAL_ROLE, () =>
    loadApprovalRequest(channel, id)
  );
  if (!record)
    throw new Error(`[LEARNING_APPROVAL_REQUIRED] approval record ${approvalRef} is missing`);
  assertBinding(record, candidate);
  if (!isAuthenticatedScopedLearningDecision(record))
    throw new Error(
      `[LEARNING_APPROVAL_REQUIRED] ${approvalRef} is not an authenticated human approval of the presented candidate | next: a human decides it with pnpm kyberion approvals --approve ${id} on an authenticated surface (not from an agent session)`
    );
  withExecutionContext(LEARNING_HUMAN_APPROVAL_ROLE, () =>
    assertApprovalUsable(record, { consumer: 'learning_human_approval' })
  );
  if (isApprovalRequestExpired(record, Date.parse(record.decidedAt!)))
    throw new Error(`[LEARNING_APPROVAL_EXPIRED] ${approvalRef} expired before it was decided`);
  const member = withExecutionContext('sovereign_concierge', () =>
    resolveAccountableHuman(record.decidedBy!)
  );
  const tenant = candidate.scope?.tenant_slug;
  const authorized = member?.memberships.some(
    (row) => (!tenant || row.tenant_slug === tenant) && ['owner', 'approver'].includes(row.role)
  );
  if (member?.status !== 'active' || !authorized)
    throw new Error(
      `[LEARNING_APPROVAL_AUTHORITY] ${record.decidedBy} has no active owner/approver membership${tenant ? ` in tenant '${tenant}'` : ''}`
    );
  const proposerIds = new Set(
    [candidate.proposed_by?.actor_id, ...(candidate.proposed_by?.actor_ids ?? [])]
      .map(normalizeApprovalPrincipalId)
      .filter(Boolean)
  );
  if (proposerIds.has(normalizeApprovalPrincipalId(record.decidedBy)))
    throw new Error(
      `[LEARNING_SELF_APPROVAL] ${record.decidedBy} proposed candidate '${candidate.candidate_id}' and cannot also approve it | next: ask a different human to decide`
    );
  return {
    version: 1,
    payload_digest: learningHumanApprovalBinding(candidate).digest,
    approval_ref: approvalRef,
    decided_by: { kind: 'human', id: record.decidedBy! },
    approved_at: record.decidedAt!,
  };
}
