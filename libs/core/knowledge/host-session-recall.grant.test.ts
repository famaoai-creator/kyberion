/**
 * MSN-MEMORY-REACH B1b: the tenant lane under the REAL host_session_recall_reader
 * store grant (no authority mock). The fixture tenant is laid out in this
 * checkout's gitignored `knowledge/confidential/<tenant>/` and
 * `knowledge/personal/tenants/<tenant>.json`, where the grant admits it, and
 * removed afterwards. Covers, end to end inside the grant: the tenant index
 * build, the organization charter read, `promotedRecordFacts` (retired
 * filter) and the scoped-publication lookup of a governed operations SOP
 * published through the real human-approval workflow.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { withExecutionContext, withExecutionContextAsync } from '../authority.js';
import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import { writeMemberProfile, memberProfilePath } from '../organization/member-registry.js';
import { createDistillCandidateRecord } from './distill-candidate-registry.js';
import {
  saveExecutionFeedbackCandidate,
  executionFeedbackScopeRoot,
} from './execution-feedback-candidates.js';
import { queueExecutionFeedbackLearning } from './execution-feedback-learning.js';
import {
  loadMemoryPromotionCandidate,
  updateMemoryPromotionCandidateStatus,
  type MemoryCandidate,
} from './memory-promotion-queue.js';
import { requestScopedLearningApproval } from './scoped-learning-approval.js';
import {
  computeApprovalPresentedDigest,
  decideApprovalRequest,
  loadApprovalRequest,
  approvalRequestLogicalPath,
  approvalStoreRoots,
} from '../governance/approval-store.js';
import { promoteMemoryCandidateToKnowledge } from './memory-promotion-workflow.js';
import {
  registerReasoningBackend,
  resetReasoningBackend,
  stubReasoningBackend,
} from '../reasoning/reasoning-backend.js';
import { _resetProviderEgressPolicyCacheForTests } from '../provider/provider-egress-gate.js';
import { DEFAULT_HOST_SESSION_RECALL_POLICY } from './knowledge-feedback-loop.js';
import { recallForHostPrompt } from './host-session-recall.js';
import type { MemoryScopeEnvelope } from './memory-scope.js';

const SUFFIX = randomUUID().slice(0, 8);
const TENANT = `recall-grant-${SUFFIX}`;
const MEMBER = `reviewer-${SUFFIX}`;
const SCOPE: MemoryScopeEnvelope = { tier: 'confidential', tenant_slug: TENANT };
const TENANT_ROOT = pathResolver.knowledge(`confidential/${TENANT}`);
const PROFILE = pathResolver.knowledge(`personal/tenants/${TENANT}.json`);
const WISDOM = `knowledge/confidential/${TENANT}/evolution/wisdom/mem-GRANT-${SUFFIX}.md`;
const RETIRED = `knowledge/confidential/${TENANT}/evolution/wisdom/mem-GRANT-RETIRED-${SUFFIX}.md`;
const JOB = pathResolver.sharedTmp(`host-session-recall-grant-${process.pid}-${SUFFIX}`);
const ENV_KEYS = [
  'KYBERION_KNOWLEDGE_DELIVERY_DIR',
  'KYBERION_KNOWLEDGE_USAGE_PATH',
  'KYBERION_KNOWLEDGE_FEEDBACK_DIR',
  'KYBERION_TENANT',
  'KYBERION_SCOPE_ENV_PATH',
  'KYBERION_PROVIDER_EGRESS_POLICY_PATH',
  'MISSION_ID',
  'SYSTEM_ROLE',
  'MISSION_ROLE',
  'KYBERION_BASE_ROLE',
] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
// The provenance flow also stages under the tenant's shared tmp partition.
const cleanup = new Set<string>([
  TENANT_ROOT,
  PROFILE,
  JOB,
  pathResolver.sharedTmp(`confidential/${TENANT}`),
]);
let sopPath = '';

const asArchitect = <T>(fn: () => T): T => withExecutionContext('ecosystem_architect', fn);

function writeRepoFile(relative: string, text: string): void {
  const file = pathResolver.rootResolve(relative);
  asArchitect(() => {
    safeMkdir(path.dirname(file), { recursive: true });
    safeWriteFile(file, text);
  });
}

function wisdom(relative: string, title: string, body: string, extra: string[] = []): void {
  writeRepoFile(
    relative,
    [
      '---',
      `title: ${title}`,
      'kind: knowledge_hint',
      'created_at: 2026-11-20T10:00:00.000Z',
      'tags: [reconciliation, ledger]',
      ...extra,
      '---',
      '',
      `# ${title}`,
      '',
      body,
    ].join('\n')
  );
}

/** A tenant-level SOP published through the real human-approval workflow (verified publication). */
async function publishGovernedSop(): Promise<string> {
  const now = new Date().toISOString();
  withExecutionContext('sovereign_concierge', () =>
    writeMemberProfile({
      member_id: MEMBER,
      display_name: 'Synthetic recall reviewer',
      status: 'active',
      memberships: [{ tenant_slug: TENANT, role: 'owner' }],
      access_registrations: [],
      created_at: now,
      updated_at: now,
    })
  );
  cleanup.add(memberProfilePath(MEMBER));
  cleanup.add(pathResolver.rootResolve(`active/shared/runtime/tenants/${TENANT}`));
  cleanup.add(executionFeedbackScopeRoot(SCOPE));
  return withExecutionContextAsync('ecosystem_architect', async () => {
    registerReasoningBackend(stubReasoningBackend);
    const source = createDistillCandidateRecord({
      candidate_id: `FEEDBACK-${SUFFIX}`,
      source_type: 'task_session',
      tier: 'confidential',
      scope: SCOPE,
      title: 'Quorumgrant reconciliation SOP',
      summary: 'Reconcile quorumgrant ledger totals against source records before the report.',
      target_kind: 'sop_candidate',
      status: 'proposed',
      evidence_refs: [`task_session:synthetic-${SUFFIX}`],
      metadata: { improvement_kind: 'execution_feedback' },
    });
    saveExecutionFeedbackCandidate(source);
    const review = queueExecutionFeedbackLearning(source.candidate_id, SCOPE);
    const queued = loadMemoryPromotionCandidate(review.queue.candidate_id!, SCOPE)!;
    const curation = {
      title: 'Quorumgrant reconciliation SOP',
      summary: queued.summary,
      content:
        'Compare quorumgrant ledger totals with the source records and keep the reconciliation evidence.',
      evidence_refs: queued.evidence_refs,
    };
    const effective: MemoryCandidate = { ...queued, curation };
    const request = requestScopedLearningApproval({
      candidate: effective,
      requester: { requestedBy: 'agent:synthetic-recall', actorId: 'agent:synthetic-recall' },
    });
    const [channel, id] = request.ref.split(':');
    cleanup.add(pathResolver.rootResolve(approvalRequestLogicalPath(channel!, id!)));
    const pending = loadApprovalRequest(channel!, id!)!;
    decideApprovalRequest('mission_controller', {
      channel: channel!,
      requestId: id!,
      decision: 'approved',
      decidedBy: `user:${MEMBER}`,
      decidedByType: 'human',
      authenticated: true,
      authMethod: 'surface_session',
      deciderIdentitySource: 'server_resolved',
      deciderPrincipal: {
        actor: { kind: 'human', id: `user:${MEMBER}` },
        provider: 'browser-session',
      },
      presentedDigest: computeApprovalPresentedDigest(pending),
    });
    updateMemoryPromotionCandidateStatus({
      candidateId: queued.candidate_id,
      scope: SCOPE,
      status: 'approved',
      curation,
      learningApprovalRef: request.ref,
    });
    const promoted = await promoteMemoryCandidateToKnowledge({
      candidateId: queued.candidate_id,
      scope: SCOPE,
    });
    return promoted.promotedRef;
  });
}

function writeCharter(): void {
  const charterId = `chr-recall-grant-${SUFFIX}`;
  writeRepoFile(
    `knowledge/confidential/${TENANT}/charters/${charterId}.json`,
    JSON.stringify({
      charter_id: charterId,
      scope: { kind: 'organization', tenant_slug: TENANT },
      accountable: {
        actor: 'user:owner',
        authority_basis: { kind: 'owner', evidence_ref: 'test' },
        accepted_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2030-01-01T00:00:00.000Z',
        statement_sha256: 'a'.repeat(64),
        deputies: [],
      },
      envelope: {
        money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
        data_tier: { read: [`confidential:${TENANT}`], write: [] },
        external_effects: {},
        irreversible: 'forbid',
        information_flow: {
          purposes: [],
          recipient_classes: [],
          categories: [],
          max_attachments: 0,
          processor_ids: ['claude'],
          processing_purposes: ['memory:host-session-recall'],
          processing_categories: ['unknown'],
        },
      },
      appetite: {
        max_loss_per_incident: 0,
        reputational_class_max: 'A',
        blast_radius_max: { recipients: 0, systems: 0 },
        tripwires: [],
      },
    })
  );
}

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = path.join(JOB, 'delivery');
  process.env.KYBERION_KNOWLEDGE_USAGE_PATH = path.join(JOB, 'usage/usage.json');
  process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = path.join(JOB, 'feedback');
  _resetProviderEgressPolicyCacheForTests();
  sopPath = await publishGovernedSop();
  writeRepoFile(
    path.relative(pathResolver.rootDir(), PROFILE),
    JSON.stringify({
      tenant_slug: TENANT,
      display_name: TENANT,
      status: 'active',
      assigned_role: 'owner',
      provider_attestations: {
        claude: {
          training_use: 'none',
          attested_at: new Date(Date.now() - 86_400_000).toISOString(),
        },
      },
    })
  );
  wisdom(
    WISDOM,
    'Quorumgrant ledger reconciliation witness lesson',
    'Keep one quorumgrant witness per region while reconciling the ledger.'
  );
  wisdom(
    RETIRED,
    'Quorumgrant ledger reconciliation retiredgrant lesson',
    'Retired quorumgrant ledger advice.',
    [`superseded_by: mem-GRANT-${SUFFIX}`]
  );
  writeCharter();
}, 120_000);

afterAll(() => {
  asArchitect(() => {
    for (const target of cleanup) safeRmSync(target, { recursive: true, force: true });
  });
  withExecutionContext('mission_controller', () =>
    safeRmSync(pathResolver.rootResolve(approvalStoreRoots().tenantApprovals), {
      recursive: true,
      force: true,
    })
  );
  resetReasoningBackend();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  _resetProviderEgressPolicyCacheForTests();
});

describe('tenant lane under the real host_session_recall_reader grant', () => {
  it('reads index, charter, record facts and the scoped publication inside the grant', async () => {
    expect(sopPath).toMatch(new RegExp(`^knowledge/confidential/${TENANT}/evolution/operations/`));
    process.env.KYBERION_TENANT = TENANT;
    try {
      const result = await recallForHostPrompt({
        host: 'claude',
        hostSession: `grant-${SUFFIX}`,
        prompt:
          'quorumgrant ledger reconciliation totals drifted from the source records again witness',
        env: { CLAUDECODE: '1' },
        // A generous budget: this suite scans the real corpus and must not flake under load.
        policy: {
          ...DEFAULT_HOST_SESSION_RECALL_POLICY,
          rare_term_max_df_ratio: 1,
          max_items: 5,
          deadline_ms: 60_000,
        },
      });
      // The charter in force was read (processor-scoped, reads the tenant) and admitted the host.
      expect(result.lane).toBe('tenant');
      expect(result.tenantClosure).toBeUndefined();
      // The tenant index and the verified scoped publication: both records reached the agent.
      expect(result.text).toContain(WISDOM);
      expect(result.text).toContain(sopPath);
      // promotedRecordFacts read the retired record inside the grant and dropped it.
      expect(result.text).not.toContain(RETIRED);
      expect(result.tenantInjected).toBe(2);
    } finally {
      delete process.env.KYBERION_TENANT;
    }
  });
});
