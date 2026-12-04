import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withExecutionContext } from '../authority.js';
import { safeRmSync } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import { writeMemberProfile, memberProfilePath } from '../organization/member-registry.js';
import {
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  memoryPromotionQueuePath,
  updateMemoryPromotionCandidateStatus,
  type MemoryCandidate,
} from './memory-promotion-queue.js';
import { requestLearningHumanApproval } from './learning-human-approval.js';
import {
  loadApprovalRequest,
  decideApprovalRequest,
  computeApprovalPresentedDigest,
  approvalRequestLogicalPath,
  approvalEventLogicalPath,
  approvalStoreRoots,
} from '../governance/approval-store.js';

const memberId = 'learning-reviewer-' + process.pid;
const refs: string[] = [];
let sequence = 0;
const scope = {
  tier: 'confidential' as const,
  tenant_slug: 'synthetic-learning-review-' + process.pid,
};
const curation = (candidate: MemoryCandidate, content = 'Retry once, then escalate.') => ({
  title: 'Synthetic retry heuristic',
  summary: candidate.summary,
  content,
  evidence_refs: candidate.evidence_refs,
});

/** Runs `run` as an agent process carrying exactly the given markers. */
function asAgent<T>(env: Record<string, string>, run: () => T): T {
  const names = ['KYBERION_AGENT_ID', 'AI_AGENT'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return run();
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}
const PROPOSER = { AI_AGENT: 'synthetic-harness_1_agent' };

function proposeAsAgent(): MemoryCandidate {
  const candidate = asAgent(PROPOSER, () =>
    createMemoryPromotionCandidate({
      candidateId: 'MEM-LEARN-HUMAN-' + process.pid + '-' + ++sequence,
      sourceType: 'task_session',
      sourceRef: 'task_session:synthetic-' + sequence,
      knowledgeDomain: 'organization',
      proposedMemoryKind: 'heuristic',
      summary: 'Retry a flaky provider call once before escalating.',
      evidenceRefs: ['task_session:synthetic'],
      sensitivityTier: 'confidential',
      scope,
      ratificationRequired: true,
    })
  );
  enqueueMemoryPromotionCandidate(candidate);
  return candidate;
}
function approveAsProposer(
  candidate: MemoryCandidate,
  extra: Partial<Parameters<typeof updateMemoryPromotionCandidateStatus>[0]> = {},
  env: Record<string, string> = PROPOSER
) {
  return asAgent(env, () =>
    updateMemoryPromotionCandidateStatus({
      candidateId: candidate.candidate_id,
      scope,
      status: 'approved',
      curation: curation(candidate),
      ...extra,
    })
  );
}
function openRequest(candidate: MemoryCandidate): string {
  const { ref } = requestLearningHumanApproval({
    candidate: { ...candidate, curation: curation(candidate) },
    requester: { requestedBy: 'agent:synthetic-harness', actorId: 'agent:synthetic-harness' },
  });
  refs.push(ref);
  return ref;
}
function decide(ref: string) {
  const [channel, requestId] = ref.split(':');
  const record = loadApprovalRequest(channel!, requestId!)!;
  return decideApprovalRequest('infrastructure_sentinel', {
    channel: channel!,
    requestId: requestId!,
    decision: 'approved',
    decidedBy: 'user:' + memberId,
    decidedByType: 'human',
    authenticated: true,
    authMethod: 'surface_session',
    deciderIdentitySource: 'server_resolved',
    presentedDigest: computeApprovalPresentedDigest(record),
  });
}

beforeEach(() => {
  vi.stubEnv('SYSTEM_ROLE', 'operator_surface');
  withExecutionContext('sovereign_concierge', () =>
    writeMemberProfile({
      member_id: memberId,
      display_name: 'Synthetic learning reviewer',
      status: 'active',
      memberships: [{ tenant_slug: scope.tenant_slug, role: 'approver' }],
      access_registrations: [],
      created_at: '2026-12-04T00:00:00.000Z',
      updated_at: '2026-12-04T00:00:00.000Z',
    })
  );
});
afterEach(() => {
  withExecutionContext('infrastructure_sentinel', () => {
    for (const ref of refs.splice(0)) {
      const [channel, id] = ref.split(':');
      safeRmSync(pathResolver.rootResolve(approvalRequestLogicalPath(channel!, id!)), {
        force: true,
      });
    }
    safeRmSync(pathResolver.rootResolve(approvalEventLogicalPath('terminal')), { force: true });
    safeRmSync(pathResolver.rootResolve(approvalStoreRoots().tenantApprovals), {
      recursive: true,
      force: true,
    });
  });
  withExecutionContext('sovereign_concierge', () =>
    safeRmSync(memberProfilePath(memberId), { force: true })
  );
  withExecutionContext('ecosystem_architect', () =>
    safeRmSync(memoryPromotionQueuePath(scope), { force: true })
  );
  vi.unstubAllEnvs();
});

describe('authenticated human approval of an agent-proposed learning', () => {
  it('records the proposer and refuses it even under a different KYBERION_AGENT_ID', () => {
    const candidate = proposeAsAgent();
    expect(candidate.proposed_by?.actor_id).toBe('agent:synthetic-harness');
    expect(() => approveAsProposer(candidate)).toThrow(/LEARNING_SELF_APPROVAL/);
    expect(() =>
      approveAsProposer(candidate, {}, { ...PROPOSER, KYBERION_AGENT_ID: 'someone-else' })
    ).toThrow(/LEARNING_SELF_APPROVAL.*approving runtime actor=agent:synthetic-harness/);
  });

  it('does not let a --decided-by human label bypass the check, and names the real path', () => {
    const candidate = proposeAsAgent();
    expect(() =>
      approveAsProposer(candidate, { decidedBy: { kind: 'human', id: 'user:' + memberId } })
    ).toThrow(/--request-approval.*pnpm kyberion approvals --approve.*--approval-ref/);
  });

  it('accepts an authenticated human approval of the exact content from the proposing process', () => {
    const candidate = proposeAsAgent();
    const ref = openRequest(candidate);
    expect(() => approveAsProposer(candidate, { learningApprovalRef: ref })).toThrow(
      /LEARNING_APPROVAL_REQUIRED/
    );
    decide(ref);
    const approved = approveAsProposer(candidate, { learningApprovalRef: ref });
    expect(approved).toMatchObject({
      status: 'approved',
      decided_by: { kind: 'human', id: 'user:' + memberId },
      approved_by_actor: 'user:' + memberId,
      human_approval: { approval_ref: ref },
    });
  });

  it('refuses the approval when the content differs from what the human approved', () => {
    const candidate = proposeAsAgent();
    const ref = openRequest(candidate);
    decide(ref);
    expect(() =>
      approveAsProposer(candidate, {
        learningApprovalRef: ref,
        curation: curation(candidate, 'Retry forever.'),
      })
    ).toThrow(/LEARNING_APPROVAL_BINDING/);
  });
});
