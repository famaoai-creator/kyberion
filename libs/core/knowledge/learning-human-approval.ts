/**
 * Opens the authenticated human approval for a learning candidate that is
 * not an exact-scope organization SOP — the human path for a candidate the
 * running agent proposed (verification: `learning-human-approval-verifier.ts`).
 */
import { withExecutionContext } from '../authority.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { createApprovalRequest } from '../governance/approval-request-create.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import {
  approvalRequesterActorId,
  resolveApprovalRequesterInput,
  type ApprovalRequesterInput,
} from '../governance/approval-requester.js';
import type { MemoryCandidate } from './memory-promotion-queue.js';
import {
  LEARNING_HUMAN_APPROVAL_CHANNEL,
  LEARNING_HUMAN_APPROVAL_ROLE,
  findLearningHumanApprovalRequest,
  learningHumanApprovalBinding,
} from './learning-human-approval-verifier.js';

export {
  verifyLearningHumanApprovalRef,
  type LearningHumanApproval,
} from './learning-human-approval-verifier.js';

/**
 * Opens (once per exact payload) a human-only approval request for the
 * candidate as it will be approved — curation and knowledge domain applied.
 * An existing request for the same payload is returned, decided or not.
 */
export function requestLearningHumanApproval(input: {
  candidate: MemoryCandidate;
  requester: ApprovalRequesterInput;
}): { ref: string; status: ApprovalRequestRecord['status'] } {
  const candidate = input.candidate;
  if (candidate.status !== 'queued')
    throw new Error(
      `[LEARNING_REVIEW_REQUIRED] candidate '${candidate.candidate_id}' is ${candidate.status}; only a queued candidate can request approval`
    );
  const b = learningHumanApprovalBinding(candidate);
  return withExecutionContext(LEARNING_HUMAN_APPROVAL_ROLE, () =>
    withLockSync('learning-human-approval:' + b.digest, () => {
      const existing = findLearningHumanApprovalRequest(candidate);
      if (existing)
        return {
          ref: `${LEARNING_HUMAN_APPROVAL_CHANNEL}:${existing.id}`,
          status: existing.status,
        };
      const requester = resolveApprovalRequesterInput(input.requester);
      const title = candidate.curation?.title || candidate.summary.slice(0, 80);
      const record = createApprovalRequest(LEARNING_HUMAN_APPROVAL_ROLE, {
        channel: LEARNING_HUMAN_APPROVAL_CHANNEL,
        threadTs: 'learning-approval-' + b.digest,
        correlationId: 'learning-approval:' + b.digest,
        requestedBy: requester.requestedBy,
        ...(requester.displayName ? { requestedByDisplayName: requester.displayName } : {}),
        kind: 'mission_gate',
        expiresAt: new Date(Date.now() + 72 * 3600000).toISOString(),
        source: { taskId: candidate.candidate_id },
        ...(b.scope ? { scope: b.scope } : {}),
        requestedByContext: {
          surface: 'terminal',
          actorId: approvalRequesterActorId(requester),
          actorRole: 'memory_reviewer',
        },
        draft: {
          title: 'Approve learning: ' + title,
          summary:
            'Approve this exact learning for promotion. It was proposed by an agent, which may not approve its own learning. This grants no execution authority.',
          details: [
            'Candidate: ' + candidate.candidate_id,
            'Proposed by: ' + (candidate.proposed_by?.actor_id || 'unknown'),
            'Knowledge domain: ' + (candidate.knowledge_domain || 'unclassified'),
            'Tier: ' + candidate.sensitivity_tier,
            'Summary: ' + (candidate.curation?.summary || candidate.summary),
            ...(candidate.curation ? [candidate.curation.content] : []),
            'Evidence: ' +
              (candidate.curation?.evidence_refs || candidate.evidence_refs).join(', '),
            'Decide in an authenticated approval surface; a CLI human label is not proof.',
          ].join('\n\n'),
          severity: 'medium',
        },
        justification: {
          reason: 'Human approval of an agent-proposed learning (separation of duties)',
          impactSummary: 'Approves only the displayed learning content for promotion',
          requestedEffects: [b.effect],
        },
        accountability: {
          finalDecision: 'human_only',
          payloadHash: b.digest,
          effectBinding: b.effect,
        },
      });
      return { ref: `${record.storageChannel}:${record.id}`, status: record.status };
    })
  );
}
