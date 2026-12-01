import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { withExecutionContext, withExecutionContextAsync } from '@agent/core/authority';
import {
  approvalStoreRoots,
  computeApprovalPresentedDigest,
  decideApprovalRequest,
  loadApprovalRequest,
} from '@agent/core/approval-store';
import {
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  memoryPromotionQueuePath,
  promoteMemoryCandidateToKnowledge,
  updateMemoryPromotionCandidateStatus,
} from '@agent/core/knowledge';
import { requestScopedLearningApproval } from '@agent/core/knowledge/scoped-learning-approval';
import { memberProfilePath, writeMemberProfile } from '@agent/core/member-registry';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
import { tenantProfilePath, writeTenantProfile } from '@agent/core/tenant-registry';
import {
  registerReasoningBackend,
  resetReasoningBackend,
  stubReasoningBackend,
} from '@agent/core/reasoning-backend';
import { runWorkLoopFeedbackKnowledge } from './work-loop-feedback-knowledge.js';
import { explainWorkLoopFeedback, simulateWorkLoopFeedback } from './work-loop-feedback.js';

it('promotes a scoped lesson before delivery, attributes exact use, and deduplicates its receipt', async () => {
  const suffix = randomUUID().slice(0, 8);
  const tenant = 'close-feedback-pilot-' + suffix;
  const memberId = 'close-review-' + suffix;
  const scope = {
    tier: 'confidential' as const,
    tenant_slug: tenant,
    organization_id: 'close-ops',
  };
  const root = pathResolver.sharedTmp('work-loop-feedback-knowledge-' + suffix);
  const now = new Date().toISOString();
  const topic = 'Synthetic Quasar variance support';
  vi.stubEnv('KYBERION_TENANT', tenant);
  vi.stubEnv('KYBERION_DISABLE_EMBEDDINGS', '1');
  vi.stubEnv('KYBERION_KNOWLEDGE_DELIVERY_DIR', root + '/delivery');
  vi.stubEnv('KYBERION_KNOWLEDGE_USAGE_PATH', root + '/usage.json');
  vi.stubEnv('KYBERION_KNOWLEDGE_FEEDBACK_DIR', root + '/feedback');
  registerReasoningBackend(stubReasoningBackend);
  const cleanup = new Set([
    root,
    pathResolver.knowledge('confidential/' + tenant),
    memberProfilePath(memberId),
    tenantProfilePath(tenant),
    memoryPromotionQueuePath(scope),
  ]);
  try {
    await withExecutionContextAsync('ecosystem_architect', async () => {
      withExecutionContext('sovereign_concierge', () => {
        writeMemberProfile({
          member_id: memberId,
          display_name: 'Synthetic close feedback reviewer',
          status: 'active',
          memberships: [{ tenant_slug: tenant, role: 'owner' }],
          access_registrations: [],
          created_at: now,
          updated_at: now,
        });
        writeTenantProfile({
          tenant_slug: tenant,
          display_name: 'Synthetic close feedback tenant',
          status: 'active',
          assigned_role: 'owner',
          isolation_policy: { strict_isolation: true, allow_cross_distillation: false },
        });
      });
      const simulation = await simulateWorkLoopFeedback(tenant);
      const { evidenceRef, evidenceRevision } = simulation.evaluation.observation;
      const evidence = evidenceRef + '@' + evidenceRevision;
      const lesson = createMemoryPromotionCandidate({
        candidateId: 'CLOSE-FEEDBACK-' + suffix,
        sourceType: 'task_session',
        sourceRef: 'task_session:close-feedback-' + suffix,
        knowledgeDomain: 'organization',
        proposedMemoryKind: 'sop',
        summary:
          'Synthetic Quasar variance support requires attaching the source analysis before review.',
        evidenceRefs: [evidence],
        sensitivityTier: 'confidential',
        scope,
      });
      const input = {
        candidateId: lesson.candidate_id,
        candidateScope: scope,
        followUpScope: {
          ...scope,
          mission_id: 'monthly-close-feedback',
          task_id: 'close-followup',
        },
        evidenceRef,
        evidenceRevision,
        topic,
        resultId: simulation.after.observation.runId,
        reportUse: true,
      };
      enqueueMemoryPromotionCandidate(lesson);
      expect(await runWorkLoopFeedbackKnowledge(input)).toEqual({ status: 'awaiting_promotion' });
      const curation = {
        title: topic,
        summary: lesson.summary,
        content: lesson.summary,
        evidence_refs: [evidence],
      };
      const request = requestScopedLearningApproval({
        candidate: { ...lesson, curation },
        requester: { requestedBy: 'agent:synthetic-close', actorId: 'agent:synthetic-close' },
      });
      const [channel, requestId] = request.ref.split(':') as [string, string];
      const pending = loadApprovalRequest(channel, requestId)!;
      decideApprovalRequest('mission_controller', {
        channel,
        requestId,
        decision: 'approved',
        decidedBy: 'user:' + memberId,
        decidedByType: 'human',
        authenticated: true,
        authMethod: 'surface_session',
        deciderIdentitySource: 'server_resolved',
        deciderPrincipal: {
          actor: { kind: 'human', id: 'user:' + memberId },
          source: 'oidc',
          provider: 'browser-session',
          principalId: 'user:' + memberId,
        },
        presentedDigest: computeApprovalPresentedDigest(pending),
      });
      updateMemoryPromotionCandidateStatus({
        candidateId: lesson.candidate_id,
        scope,
        status: 'approved',
        curation,
        learningApprovalRef: request.ref,
      });
      const promotion = await promoteMemoryCandidateToKnowledge({
        candidateId: lesson.candidate_id,
        scope,
      });
      expect(
        await runWorkLoopFeedbackKnowledge({
          ...input,
          followUpScope: { ...input.followUpScope, tenant_slug: 'other-tenant' },
        })
      ).toEqual({ status: 'lesson_unavailable' });
      expect(
        await runWorkLoopFeedbackKnowledge({ ...input, evidenceRevision: 'b'.repeat(64) })
      ).toEqual({ status: 'evidence_mismatch' });
      const usage = await runWorkLoopFeedbackKnowledge(input);
      expect(usage).toMatchObject({
        status: 'delivered',
        documentRef: promotion.promotedRef,
        documentRevision: promotion.candidate.learning_publication!.markdown_sha256,
        deliveredDelta: 1,
        useBeforeReportDelta: 0,
        useDelta: 1,
        usageReceiptId: expect.stringMatching(/^[a-f0-9]{64}$/),
        usageStatus: 'recorded',
        replayAccepted: true,
      });
      if (usage.status !== 'delivered' || !usage.usageReceiptId) {
        throw new Error('The follow-up did not record its knowledge usage receipt');
      }
      expect(explainWorkLoopFeedback(simulation).knowledgeUsage).toEqual([]);
      expect(
        explainWorkLoopFeedback(simulation, {
          scope: usage.scope,
          resultId: usage.resultId,
          usageReceiptId: usage.usageReceiptId,
          documentRef: usage.documentRef,
          documentRevision: usage.documentRevision,
          evidenceRef: usage.evidenceRef,
          evidenceRevision: usage.evidenceRevision,
        }).knowledgeUsage
      ).toMatchObject([
        {
          object: { kind: 'record', recordRef: usage.usageReceiptId },
          sourceRef: usage.documentRef,
          revision: usage.documentRevision,
        },
      ]);
    });
  } finally {
    try {
      withExecutionContext('ecosystem_architect', () => {
        for (const file of cleanup) safeRmSync(file, { recursive: true, force: true });
      });
      withExecutionContext('mission_controller', () =>
        safeRmSync(
          pathResolver.rootResolve(
            `${approvalStoreRoots().tenantApprovals}/confidential/${tenant}`
          ),
          {
            recursive: true,
            force: true,
          }
        )
      );
    } finally {
      resetReasoningBackend();
      vi.unstubAllEnvs();
    }
  }
});
