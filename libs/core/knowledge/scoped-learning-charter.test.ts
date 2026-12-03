import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withExecutionContext, withExecutionContextAsync } from '../authority.js';
import { safeRmSync } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import { auditChain } from '../governance/audit-chain.js';
import * as approvals from '../governance/approval-store.js';
import { humanActor } from '../contracts/actor.js';
import {
  acceptCharterFromForm,
  parseCharterForm,
  renderAcceptanceStatement,
  statementDigest,
} from '../governance/charter-service.js';
import { retireCharter } from '../governance/accountability-charter-registry.js';
import { writeMemberProfile, memberProfilePath } from '../organization/member-registry.js';
import {
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  loadMemoryPromotionCandidate,
  memoryPromotionQueuePath,
} from './memory-promotion-queue.js';
import { approvedLearningPayloadDigest } from './scoped-learning-domain.js';
import { findScopedLearningApprovalRequest } from './scoped-learning-approval-verifier.js';
import {
  charterCoversLearningPromotion,
  curateScopedLearningCandidate,
  inspectScopedLearningCandidate,
  publishScopedLearningCandidate,
} from './scoped-learning-workflow.js';

// Keep governance authority in the test checkout even when Git links it to an operator checkout.
vi.mock(import('../path-resolver.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    primaryCheckoutRootDir: actual.rootDir,
    pathResolver: { ...actual.pathResolver, primaryCheckoutRootDir: actual.rootDir },
  };
});

const cleanup = new Set<string>();
beforeEach(() => {
  vi.stubEnv(
    'KYBERION_MEMORY_QUEUE_PATH',
    'active/shared/tmp/test-scoped-learning-charter-' + randomUUID() + '.jsonl'
  );
  vi.stubEnv('KYBERION_BASE_ROLE', 'ecosystem_architect');
  vi.stubEnv('MISSION_ROLE', 'mission_controller');
});
afterEach(() => {
  vi.restoreAllMocks();
  withExecutionContext('ecosystem_architect', () => {
    safeRmSync(memoryPromotionQueuePath(), { force: true });
    for (const file of cleanup) safeRmSync(file, { recursive: true, force: true });
  });
  cleanup.clear();
  vi.unstubAllEnvs();
});

function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const scope = {
    tier: 'confidential' as const,
    tenant_slug: 'learn-chr-' + suffix,
    organization_id: 'org-learn',
  };
  const candidate = createMemoryPromotionCandidate({
    candidateId: 'MEM-LEARN-CHR-' + suffix,
    sourceType: 'task_session',
    sourceRef: 'task_session:learn-' + suffix,
    knowledgeDomain: 'organization',
    proposedMemoryKind: 'sop',
    summary: 'Reconcile source record totals before preparing the scoped report.',
    evidenceRefs: ['task_session:learn-' + suffix],
    sensitivityTier: 'confidential',
    scope,
    ratificationRequired: true,
  });
  candidate.audit_ref =
    'audit:' +
    auditChain.record({
      agentId: 'synthetic-learning-charter',
      action: 'knowledge_promotion_candidate',
      operation: 'enqueue',
      result: 'completed',
      tenantSlug: scope.tenant_slug,
    }).id;
  enqueueMemoryPromotionCandidate(candidate);
  cleanup.add(pathResolver.rootResolve('active/shared/runtime/tenants/' + scope.tenant_slug));
  cleanup.add(pathResolver.knowledge('confidential/' + scope.tenant_slug));
  const address = { candidateId: candidate.candidate_id, scope };
  const current = () => loadMemoryPromotionCandidate(candidate.candidate_id, scope)!;
  curateScopedLearningCandidate({
    ...address,
    curation: {
      title: 'Source record reconciliation SOP',
      summary: candidate.summary,
      content:
        'Compare source record totals. Investigate every discrepancy and retain its evidence before publishing the report.',
      evidence_refs: candidate.evidence_refs,
    },
    expectedPayloadDigest: approvedLearningPayloadDigest(current()),
  });
  const memberId = 'learn-owner-' + suffix;
  const member = (role: 'owner' | 'viewer') => {
    cleanup.add(memberProfilePath(memberId));
    withExecutionContext('sovereign_concierge', () =>
      writeMemberProfile({
        member_id: memberId,
        display_name: 'Learning steward',
        status: 'active',
        memberships: [{ tenant_slug: scope.tenant_slug, role }],
        access_registrations: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
    );
  };
  const sign = (decisions: string[]) => {
    const now = new Date();
    const parsed = parseCharterForm({
      scope_kind: 'organization',
      tenant_slug: scope.tenant_slug,
      per_action: 0,
      per_day: 0,
      per_month: 0,
      max_loss_per_incident: 0,
      expires_in_days: 30,
      delegated_decisions: decisions,
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const statement = renderAcceptanceStatement({
      form: parsed.form,
      accountableId: 'user:' + memberId,
      displayName: 'Learning steward',
      now,
    });
    return acceptCharterFromForm({
      form: parsed.form,
      acceptedBy: humanActor(memberId),
      displayName: 'Learning steward',
      holderRole: 'owner',
      statementSha256: statementDigest(statement),
      now,
    });
  };
  const publish = () =>
    withExecutionContextAsync('chronos_gateway', () =>
      publishScopedLearningCandidate({
        ...address,
        expectedPayloadDigest: approvedLearningPayloadDigest(current()),
      })
    );
  return { scope, address, current, member, sign, publish, memberId };
}

describe('scoped learning promotion under a tenant charter', () => {
  it('keeps the human path when the tenant has no charter naming learning_promotion', async () => {
    const f = fixture();
    f.member('owner');
    expect(charterCoversLearningPromotion(f.current())).toBe(false);
    await expect(f.publish()).rejects.toThrow(/LEARNING_APPROVAL_REQUIRED/);
    const charter = f.sign(['internal_document_approval']);
    expect(charterCoversLearningPromotion(f.current())).toBe(false);
    await expect(f.publish()).rejects.toThrow(/LEARNING_APPROVAL_REQUIRED/);
    expect(inspectScopedLearningCandidate(f.address).learning.state).toBe('draft');
    retireCharter(charter, humanActor(f.memberId), 'test', {}, new Date());
  });

  it('publishes the exact curated SOP without a human request when the charter names it', async () => {
    const f = fixture();
    f.member('owner');
    const charter = f.sign(['learning_promotion']);
    expect(charterCoversLearningPromotion(f.current())).toBe(true);
    const published = await f.publish();
    expect(published.learning.state).toBe('published');
    expect(published.learning.approvalRef).toBe('charter:' + charter.charter_id);
    expect(f.current().learning_approval).toMatchObject({
      approval_ref: 'charter:' + charter.charter_id,
      decided_by: { kind: 'human', id: 'user:' + f.memberId },
      channel: 'steward',
    });
    // No per-candidate human approval request was ever opened.
    expect(
      withExecutionContext('ecosystem_architect', () =>
        findScopedLearningApprovalRequest(f.current())
      )
    ).toBeUndefined();
    // Re-verified on read; a second publish converges.
    expect(inspectScopedLearningCandidate(f.address).learning.state).toBe('published');
    expect((await f.publish()).learning.publication).toEqual(published.learning.publication);
  });

  it('stops verifying once the signer loses tenant approval authority', async () => {
    const f = fixture();
    f.member('owner');
    f.sign(['learning_promotion']);
    await f.publish();
    f.member('viewer');
    expect(inspectScopedLearningCandidate(f.address).learning.state).toBe('error');
  });

  it('does not decide when the signer has no tenant approval authority', async () => {
    const f = fixture();
    f.member('viewer');
    f.sign(['learning_promotion']);
    await expect(f.publish()).rejects.toThrow(/LEARNING_APPROVAL_REQUIRED/);
    expect(approvals).toBeDefined();
  });
});
