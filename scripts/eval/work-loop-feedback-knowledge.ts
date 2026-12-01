import { createHash } from 'node:crypto';
import {
  loadMemoryPromotionCandidate,
  loadKnowledgeUsageAggregate,
  recordKnowledgeDelivery,
  recordKnowledgeUsageFeedback,
} from '@agent/core/knowledge';
import { queryTenantKnowledge } from '@agent/core/tenant-knowledge-retrieval';
import type { ScopeContext } from '@agent/core/scope-context';

interface ScopedFollowUp {
  tier: 'confidential';
  tenant_slug: string;
  organization_id: string;
  mission_id: string;
  task_id: string;
  project_id?: string;
}

/** Reuse an already promoted lesson through scoped retrieval and result attribution. */
export async function runWorkLoopFeedbackKnowledge(input: {
  candidateId: string;
  evidenceRef: string;
  evidenceRevision: string;
  candidateScope: ScopeContext;
  followUpScope: ScopedFollowUp;
  topic: string;
  resultId: string;
  reportUse: boolean;
}) {
  const { candidateScope, followUpScope: scope } = input;
  if (
    candidateScope.tier !== 'confidential' ||
    candidateScope.tenant_slug !== scope.tenant_slug ||
    candidateScope.organization_id !== scope.organization_id ||
    (candidateScope.project_id !== undefined && candidateScope.project_id !== scope.project_id)
  ) {
    return { status: 'lesson_unavailable' } as const;
  }
  const candidate = loadMemoryPromotionCandidate(input.candidateId, candidateScope);
  if (!candidate || candidate.status !== 'promoted' || !candidate.promoted_ref) {
    return { status: 'awaiting_promotion' } as const;
  }
  const verifiedEvidenceRef = `${input.evidenceRef}@${input.evidenceRevision}`;
  if (!candidate.evidence_refs.includes(verifiedEvidenceRef)) {
    return { status: 'evidence_mismatch' } as const;
  }
  const hits = await queryTenantKnowledge({
    tenantSlug: scope.tenant_slug,
    scope,
    topic: input.topic,
    limit: 10,
  });
  const hit = hits.find(({ path }) => path === candidate.promoted_ref);
  if (
    !hit?.source_sha256 ||
    hit.learning_publication?.candidate_id !== candidate.candidate_id ||
    hit.learning_publication.markdown_sha256 !== hit.source_sha256
  ) {
    return { status: 'lesson_unavailable' } as const;
  }
  const before = loadKnowledgeUsageAggregate(scope).find(
    ({ document_path }) => document_path === hit.path
  );
  const delivery = recordKnowledgeDelivery({
    missionId: scope.mission_id,
    taskId: scope.task_id,
    recipientKind: 'worker',
    scope,
    refs: [
      {
        path: hit.path,
        title: hit.title,
        snapshot: {
          version: 1,
          form: 'context_string',
          text: hit.excerpt,
          sha256: createHash('sha256').update(hit.excerpt, 'utf8').digest('hex'),
          source_sha256: hit.source_sha256,
          learning_publication: hit.learning_publication,
        },
      },
    ],
  });
  if (!delivery?.refs[0]?.delivery_id) return { status: 'delivery_failed' } as const;
  const delivered = loadKnowledgeUsageAggregate(scope).find(
    ({ document_path }) => document_path === hit.path
  );
  const reportUsage = {
    missionId: scope.mission_id,
    taskId: scope.task_id,
    scope,
    deliveredRefs: delivery.refs,
    feedback: { used: [hit.path] },
    resultId: input.resultId,
    outcome: 'worker_report_complete' as const,
  };
  const use = input.reportUse ? recordKnowledgeUsageFeedback(reportUsage) : undefined;
  const usageReceiptId =
    use?.usageUpdated &&
    use.usedRefs?.some(
      (used) =>
        used.path === hit.path &&
        used.delivery_id === delivery.refs[0]?.delivery_id &&
        used.snapshot?.source_sha256 === hit.source_sha256
    )
      ? use.receiptId
      : undefined;
  const replay = usageReceiptId ? recordKnowledgeUsageFeedback(reportUsage) : undefined;
  const after = loadKnowledgeUsageAggregate(scope).find(
    ({ document_path }) => document_path === hit.path
  );
  return {
    status: 'delivered',
    scope: { ...scope },
    resultId: input.resultId,
    documentRef: hit.path,
    documentRevision: hit.source_sha256,
    evidenceRef: input.evidenceRef,
    evidenceRevision: input.evidenceRevision,
    deliveryId: delivery.refs[0].delivery_id,
    deliveredDelta: (delivered?.delivered_count ?? 0) - (before?.delivered_count ?? 0),
    useBeforeReportDelta: (delivered?.used_count ?? 0) - (before?.used_count ?? 0),
    useDelta: (after?.used_count ?? 0) - (delivered?.used_count ?? 0),
    usageReceiptId,
    usageStatus: !input.reportUse ? 'not_reported' : usageReceiptId ? 'recorded' : 'failed',
    replayAccepted: replay?.receiptId === usageReceiptId && replay?.usageUpdated === false,
  } as const;
}
