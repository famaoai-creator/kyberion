import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { withExecutionContext } from '../authority.js';
import {
  safeExistsSync,
  safeReaddir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';
import {
  loadBackgroundReviewNudgeState,
  recordBackgroundReviewActivity,
  backgroundReviewNudgeStatePath,
} from './background-review-nudge.js';
import {
  loadMemoryPromotionCandidate,
  memoryPromotionQueuePath,
} from '../knowledge/memory-promotion-queue.js';
import { loadBackgroundReviewProposal } from './background-review-proposals.js';
import {
  applyBackgroundReviewPipelinePatch,
  createBackgroundReviewApprovalRequest,
} from './background-review-patch.js';
import { approvalRequestLogicalPath, loadApprovalRequest } from '../governance/approval-store.js';
import {
  clearSurfaceOutboxMessage,
  listSurfaceOutboxMessages,
} from '../surface/surface-coordination-store.js';
import { resolveSurfaceApprovalReply } from '../surface/surface-approval-ui.js';
import { findRelevantPromotedKnowledge } from '../knowledge/promoted-knowledge-retrieval.js';
import {
  knowledgeDeliveryLogDir,
  loadKnowledgeUsageAggregate,
} from '../knowledge/knowledge-feedback-loop.js';
import { getReasoningPayloadScope } from '../reasoning/reasoning-egress-scope.js';
import {
  runBackgroundReviewFork,
  triggerBackgroundReviewFork,
} from './background-review-runner.js';
import { sha256Hex } from '../foundation/hash.js';

// KP-02: mocked so the delegation-context tests below are deterministic and
// do not depend on the real knowledge/product/evolution corpus contents.
vi.mock('../knowledge/promoted-knowledge-retrieval.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/promoted-knowledge-retrieval.js')>()),
  findRelevantPromotedKnowledge: vi.fn(async () => []),
}));
// D8: proposals are captured with the mission's real scope from its state;
// these fixture missions declare a confidential tenant scope.
const missionScopeFor = (missionId: string) => ({
  tier: 'confidential' as const,
  tenant_slug: 'background-review-test-tenant',
  mission_id: missionId,
});
vi.mock('../knowledge/memory-capture-scope.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../knowledge/memory-capture-scope.js')>();
  return {
    ...actual,
    missionMemoryCaptureScope: (missionId: string) =>
      missionId.startsWith('MSN-BACKGROUND-REVIEW-')
        ? { tier: 'confidential' as const, scope: missionScopeFor(missionId) }
        : actual.missionMemoryCaptureScope(missionId),
  };
});
const loadDistillCandidateRecord = (candidateId: string) =>
  loadBackgroundReviewProposal(candidateId);

const queuePath = 'active/shared/tmp/test-memory-queue-background-review-runner.jsonl';
const sessionIds = new Set<string>();
const candidatePaths = new Set<string>();
const pipelineRefs = new Set<string>();
const backupRefs = new Set<string>();
const approvalRefs = new Set<string>();
const outboxRefs = new Set<string>();
const originalQueuePath = process.env.KYBERION_MEMORY_QUEUE_PATH;
const originalRole = process.env.MISSION_ROLE;
const originalPersona = process.env.KYBERION_BASE_ROLE;

// KP-02: hermetic isolation for knowledge delivery telemetry, same
// convention as knowledge-feedback-loop.test.ts (KP-05).
const knowledgeDeliveryDirOverride = pathResolver.sharedTmp(
  `kp02-background-review-runner-knowledge-delivery/${process.pid}`
);
const originalKnowledgeDeliveryDir = process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR;

function cleanup(): void {
  withExecutionContext('surface_runtime', () => {
    for (const sessionId of sessionIds) {
      safeRmSync(backgroundReviewNudgeStatePath(sessionId), { force: true });
    }
    for (const candidatePath of candidatePaths) {
      safeRmSync(candidatePath, { force: true });
    }
  });
  if (safeExistsSync(pathResolver.rootResolve(queuePath))) {
    withExecutionContext('surface_runtime', () =>
      safeRmSync(pathResolver.rootResolve(queuePath), { force: true })
    );
  }
  withExecutionContext('ecosystem_architect', () => {
    for (const ref of pipelineRefs) safeRmSync(pathResolver.rootResolve(ref), { force: true });
    for (const ref of backupRefs) safeRmSync(pathResolver.rootResolve(ref), { force: true });
  });
  withExecutionContext('mission_controller', () => {
    for (const approvalId of approvalRefs) {
      safeRmSync(
        pathResolver.rootResolve(approvalRequestLogicalPath('background-review', approvalId)),
        { force: true }
      );
    }
  });
  withExecutionContext('slack_bridge', () => {
    for (const messageId of outboxRefs) {
      clearSurfaceOutboxMessage('slack', messageId);
    }
  });
}

beforeAll(() => {
  process.env.KYBERION_MEMORY_QUEUE_PATH = queuePath;
  process.env.MISSION_ROLE = 'surface_runtime';
  process.env.KYBERION_BASE_ROLE = 'worker';
  process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = knowledgeDeliveryDirOverride;
});

beforeEach(() => {
  vi.mocked(findRelevantPromotedKnowledge).mockReset();
  vi.mocked(findRelevantPromotedKnowledge).mockResolvedValue([]);
  safeRmSync(knowledgeDeliveryDirOverride, { recursive: true, force: true });
});

afterEach(cleanup);

afterAll(() => {
  cleanup();
  safeRmSync(knowledgeDeliveryDirOverride, { recursive: true, force: true });
  if (originalQueuePath === undefined) delete process.env.KYBERION_MEMORY_QUEUE_PATH;
  else process.env.KYBERION_MEMORY_QUEUE_PATH = originalQueuePath;
  if (originalRole === undefined) delete process.env.MISSION_ROLE;
  else process.env.MISSION_ROLE = originalRole;
  if (originalPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
  else process.env.KYBERION_BASE_ROLE = originalPersona;
  if (originalKnowledgeDeliveryDir === undefined)
    delete process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR;
  else process.env.KYBERION_KNOWLEDGE_DELIVERY_DIR = originalKnowledgeDeliveryDir;
});

describe('background-review-runner', () => {
  it('passes existing asset refs and same-read digests into a reuse-first review without publishing', async () => {
    const sessionId = `runner-reuse-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    const target = `pipelines/000-${sessionId}.json`;
    const content = JSON.stringify({
      description: `${sessionId} reproducible quasarfold release procedure`,
      steps: [],
    });
    pipelineRefs.add(target);
    withExecutionContext('ecosystem_architect', () =>
      safeWriteFile(pathResolver.rootResolve(target), content)
    );
    const delegateTask = vi.fn(async (prompt: string) => {
      expect(prompt).toContain('Reuse-first reference inventory');
      expect(prompt).toContain(target);
      expect(prompt).toContain(sha256Hex(content));
      expect(prompt).toContain('Use no_action if it already covers the lesson');
      expect(prompt).toContain('Never copy private source details into a public reference asset');
      return JSON.stringify({ action: 'no_action' });
    });
    const result = await runBackgroundReviewFork({
      sessionId,
      surface: 'slack',
      snapshot: `${sessionId} reproducible quasarfold release procedure`,
      tenantSlug: 'untrusted-hint',
      backend: { delegateTask },
    });
    expect(result.status).toBe('no_action');
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(String(safeReadFile(pathResolver.rootResolve(target)))).toBe(content);
  });

  it('runs a detached review and queues a governed memory candidate', async () => {
    const sessionId = `runner-memory-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    withExecutionContext('surface_runtime', () =>
      recordBackgroundReviewActivity({
        sessionId,
        activity: 'turn',
        config: { turnThreshold: 1, toolThreshold: 10 },
      })
    );
    const delegateTask = vi.fn(async (prompt: string) => {
      expect(prompt).toContain('memory:enqueue');
      // A task-session snapshot is personal material: declared local_only.
      expect(getReasoningPayloadScope()).toMatchObject({
        tier: 'personal',
        training_use: 'local_only',
      });
      return JSON.stringify({
        action: 'memory_candidate',
        title: 'Reusable closure checklist',
        summary: 'Use a bounded closure checklist before marking a mission complete.',
        proposed_memory_kind: 'sop',
      });
    });

    // D8: a session-scoped candidate is captured in its owner's personal partition.
    const ownerScope = {
      tier: 'personal' as const,
      owner_nhi: `kyberion://test/background-review-owner-${process.pid}`,
    };
    const ownerQueue = memoryPromotionQueuePath(ownerScope);
    let result: Awaited<ReturnType<typeof runBackgroundReviewFork>>;
    try {
      result = await runBackgroundReviewFork({
        sessionId,
        surface: 'slack',
        snapshot: 'The operator repeatedly used the same closure checklist.',
        ownerNhi: ownerScope.owner_nhi,
        backend: { delegateTask },
      });
      expect(loadMemoryPromotionCandidate(result.candidate_id!, ownerScope)).toMatchObject({
        kind: 'lesson',
        source_type: 'task_session',
        sensitivity_tier: 'personal',
        ratification_required: true,
        evidence_refs: [`surface:slack:background-review:${sessionId}`],
        scope: ownerScope,
      });
    } finally {
      // active/personal/owners/<owner-hash>/memory/promotion-queue.jsonl
      const ownerDir = path.dirname(path.dirname(ownerQueue));
      if (safeExistsSync(ownerDir)) safeRmSync(ownerDir, { recursive: true, force: true });
    }

    expect(result).toMatchObject({ status: 'queued', action: 'memory_candidate' });
    expect(delegateTask).toHaveBeenCalledTimes(1);
    expect(delegateTask).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ role: 'background_review' })
    );
    expect(loadBackgroundReviewNudgeState(sessionId).review_pending).toBe(false);
  });

  it('does not queue a session candidate without an owner scope (D8)', async () => {
    const sessionId = `runner-unscoped-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    withExecutionContext('surface_runtime', () =>
      recordBackgroundReviewActivity({
        sessionId,
        activity: 'turn',
        config: { turnThreshold: 1, toolThreshold: 10 },
      })
    );
    const result = await runBackgroundReviewFork({
      sessionId,
      surface: 'slack',
      snapshot: 'The operator repeatedly used the same closure checklist.',
      backend: {
        delegateTask: vi.fn(async () =>
          JSON.stringify({
            action: 'memory_candidate',
            title: 'Reusable closure checklist',
            summary: 'Use a bounded closure checklist before marking a mission complete.',
            proposed_memory_kind: 'sop',
          })
        ),
      },
    });
    expect(result.status).toBe('failed');
    expect(result.candidate_id).toBeUndefined();
  });

  it('rejects forbidden durable claims and releases the reservation', async () => {
    const sessionId = `runner-policy-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    withExecutionContext('surface_runtime', () =>
      recordBackgroundReviewActivity({
        sessionId,
        activity: 'turn',
        config: { turnThreshold: 1, toolThreshold: 10 },
      })
    );
    const result = await runBackgroundReviewFork({
      sessionId,
      surface: 'telegram',
      snapshot: 'A temporary network failure happened once.',
      backend: {
        delegateTask: async () =>
          JSON.stringify({
            action: 'memory_candidate',
            summary: 'This was a temporary network failure and should be remembered.',
          }),
      },
    });

    expect(result.status).toBe('rejected');
    expect(loadBackgroundReviewNudgeState(sessionId).review_pending).toBe(false);
    expect(loadMemoryPromotionCandidate(result.candidate_id || '')).toBeNull();
  });

  it('stores skill/pipeline work as provenance-bearing proposals, never as direct patches', async () => {
    const sessionId = `runner-proposal-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    let observedScope: ReturnType<typeof getReasoningPayloadScope>;
    const result = await runBackgroundReviewFork({
      sessionId,
      surface: 'discord',
      missionId: 'MSN-BACKGROUND-REVIEW-1',
      snapshot: 'The same existing pipeline step is repeatedly useful.',
      backend: {
        delegateTask: async () => {
          observedScope = getReasoningPayloadScope();
          return JSON.stringify({
            action: 'pipeline_proposal',
            title: 'Reuse bounded retry pipeline',
            summary:
              'Promote the existing bounded retry sequence as a reviewed pipeline candidate.',
            target_ref: 'pipelines/retry.json',
            patch: {
              operation: 'append_step',
              step: { op: 'system:log', params: { message: 'reviewed' } },
            },
          });
        },
      },
    });

    expect(result).toMatchObject({ status: 'queued', action: 'pipeline_proposal' });
    // A mission snapshot is tenant working material: declared no_training.
    expect(observedScope).toMatchObject({ tier: 'confidential', training_use: 'no_training' });
    expect(result.approval_request_id).toBeUndefined();
    // f896bc5cc made the pipeline target check explicit and symmetric with the
    // skill target check below, replacing the generic secure-io read error.
    expect(result.approval_request_error).toMatch(/Pipeline target not found/);
    const record = loadDistillCandidateRecord(result.candidate_id!);
    candidatePaths.add(
      pathResolver.shared(`runtime/distill-candidates/${result.candidate_id}.json`)
    );
    // D8: a queue row with the mission's real scope — no DistillCandidateRecord.
    expect(
      safeExistsSync(pathResolver.shared(`runtime/distill-candidates/${result.candidate_id}.json`))
    ).toBe(false);
    expect(record?.scope).toEqual(missionScopeFor('MSN-BACKGROUND-REVIEW-1'));
    expect(record).toMatchObject({
      source_type: 'mission',
      tier: 'confidential',
      status: 'proposed',
      target_kind: 'sop_candidate',
      metadata: {
        action: 'pipeline_proposal',
        target_ref: 'pipelines/retry.json',
        patch: { operation: 'append_step' },
        provenance: { session_id: sessionId, generated_by: 'background-review-fork' },
      },
    });
  });

  it('stores a skill append-section proposal without applying it', async () => {
    const sessionId = `runner-skill-${process.pid}-${Date.now()}`;
    sessionIds.add(sessionId);
    const skillProposal = JSON.stringify({
      action: 'skill_patch',
      title: 'Add review checklist',
      summary: 'Append a bounded review checklist to the managed skill.',
      target_ref: 'active/shared/runtime/background-review/skills/review/SKILL.md',
      patch: {
        operation: 'append_section',
        section: '## Review checklist\n\nVerify the output before promotion.',
      },
    });
    // D8: a session proposal is a queue row in its owner's personal partition.
    const ownerScope = {
      tier: 'personal' as const,
      owner_nhi: `kyberion://test/background-review-skill-owner-${process.pid}`,
    };
    const ownerQueue = memoryPromotionQueuePath(ownerScope);
    try {
      const result = await runBackgroundReviewFork({
        sessionId,
        surface: 'slack',
        snapshot: 'A durable checklist belongs in the managed review skill.',
        ownerNhi: ownerScope.owner_nhi,
        backend: { delegateTask: async () => skillProposal },
      });

      expect(result).toMatchObject({ status: 'queued', action: 'skill_patch' });
      expect(result.approval_request_id).toBeUndefined();
      expect(result.approval_request_error).toMatch(/Skill target not found/);
      // Owner partitions are reachable only with their exact scope.
      expect(loadBackgroundReviewProposal(result.candidate_id!)).toBeNull();
      expect(loadMemoryPromotionCandidate(result.candidate_id!, ownerScope)).toMatchObject({
        kind: 'process_improvement',
        status: 'queued',
        scope: ownerScope,
        origin: { record_kind: 'background_review', decided_via: 'pnpm background-review' },
      });
      expect(loadBackgroundReviewProposal(result.candidate_id!, ownerScope)).toMatchObject({
        status: 'proposed',
        tier: 'personal',
        metadata: {
          action: 'skill_patch',
          patch: { operation: 'append_section' },
          provenance: { generated_by: 'background-review-fork' },
        },
      });
    } finally {
      const ownerDir = path.dirname(path.dirname(ownerQueue));
      if (safeExistsSync(ownerDir)) safeRmSync(ownerDir, { recursive: true, force: true });
    }

    // Without an owner the session proposal has no scope and is not captured.
    const unscopedSession = `${sessionId}-unscoped`;
    sessionIds.add(unscopedSession);
    const unscoped = await runBackgroundReviewFork({
      sessionId: unscopedSession,
      surface: 'slack',
      snapshot: 'A durable checklist belongs in the managed review skill.',
      backend: { delegateTask: async () => skillProposal },
    });
    expect(unscoped.status).toBe('failed');
    expect(unscoped.reason).toMatch(/MEMORY_SCOPE_REQUIRED/);
    expect(unscoped.candidate_id).toBeUndefined();
  });

  it('runs the mission-scoped nudge-to-approved-pipeline path end to end', async () => {
    const sessionId = `runner-e2e-${process.pid}-${Date.now()}`;
    const targetRef = `pipelines/background-review-e2e-${process.pid}-${Date.now()}.json`;
    sessionIds.add(sessionId);
    pipelineRefs.add(targetRef);
    withExecutionContext('ecosystem_architect', () =>
      safeWriteFile(
        pathResolver.rootResolve(targetRef),
        `${JSON.stringify(
          {
            action: 'pipeline',
            name: 'background-review-e2e',
            version: '1.0.0',
            steps: [
              { id: 'before', role: 'sink', op: 'system:log', params: { message: 'before' } },
            ],
          },
          null
        )}\n`
      )
    );

    const trigger = triggerBackgroundReviewFork({
      sessionId,
      surface: 'slack',
      missionId: 'MSN-BACKGROUND-REVIEW-E2E',
      approvalChannel: 'e2e-channel',
      approvalThreadTs: 'e2e-thread',
      snapshot: 'The same bounded closure step was useful throughout this mission.',
      nudgeConfig: { turnThreshold: 1, toolThreshold: 10 },
      backend: {
        delegateTask: async () =>
          JSON.stringify({
            action: 'pipeline_proposal',
            title: 'Add closure review step',
            summary: 'Append the bounded closure review step to the existing pipeline.',
            target_ref: targetRef,
            patch: {
              operation: 'append_step',
              step: { id: 'after', role: 'sink', op: 'system:log', params: { message: 'after' } },
            },
          }),
      },
    });

    expect(trigger.review_due).toBe(true);
    expect(trigger.state.review_pending).toBe(true);
    expect(trigger.fork).toBeDefined();
    const forkResult = await trigger.fork!;
    expect(forkResult).toMatchObject({ status: 'queued', action: 'pipeline_proposal' });
    const candidateId = forkResult.candidate_id!;
    candidatePaths.add(pathResolver.shared(`runtime/distill-candidates/${candidateId}.json`));
    expect(loadBackgroundReviewNudgeState(sessionId).review_pending).toBe(false);

    const before = String(safeReadFile(pathResolver.rootResolve(targetRef), { encoding: 'utf8' }));
    const approvalId = forkResult.approval_request_id;
    expect(approvalId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    approvalRefs.add(approvalId!);
    const approval = loadApprovalRequest('background-review', approvalId!);
    expect(approval).toMatchObject({
      id: approvalId,
      status: 'pending',
      correlationId: candidateId,
      accountability: { finalDecision: 'human_only' },
    });
    if (!approval) throw new Error('Background-review approval request was not persisted.');
    const notificationId = forkResult.approval_notification_id;
    expect(notificationId).toBeDefined();
    outboxRefs.add(notificationId!);
    expect(listSurfaceOutboxMessages('slack')).toContainEqual(
      expect.objectContaining({
        message_id: notificationId,
        correlation_id: approval.id,
        channel: 'e2e-channel',
        thread_ts: 'e2e-thread',
      })
    );
    const duplicateRequest = createBackgroundReviewApprovalRequest({
      candidateId,
      expectedSha256: sha256Hex(before),
      missionId: 'MSN-BACKGROUND-REVIEW-E2E',
    });
    expect(duplicateRequest.id).toBe(approval.id);
    const decided = resolveSurfaceApprovalReply({
      surface: 'slack',
      channel: 'e2e-channel',
      threadTs: 'e2e-thread',
      text: `appr:${approval.id}:approve`,
      decidedBy: 'e2e-operator',
    });
    expect(decided).toMatchObject({ handled: true, record: { status: 'approved' } });
    const applied = applyBackgroundReviewPipelinePatch({
      candidateId,
      expectedSha256: sha256Hex(before),
      approvedBy: 'e2e-operator',
      approvalRef: approval.id,
    });
    backupRefs.add(applied.backup_ref);

    const patched = JSON.parse(
      String(safeReadFile(pathResolver.rootResolve(targetRef), { encoding: 'utf8' }))
    ) as { steps: unknown[] };
    expect(patched.steps).toHaveLength(2);
    expect(loadDistillCandidateRecord(candidateId)).toMatchObject({
      status: 'promoted',
      promoted_ref: targetRef,
      tier: 'confidential',
    });
  });

  describe('KP-02: delegateTask knowledge context', () => {
    it('attaches a "Relevant knowledge" section to the delegation context when hints are found', async () => {
      const sessionId = `runner-knowledge-hit-${process.pid}-${Date.now()}`;
      sessionIds.add(sessionId);
      vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
        {
          path: 'knowledge/product/evolution/distill_example_2026-07-01.md',
          title: 'Example distilled knowledge',
          tags: [],
          excerpt: 'A useful excerpt about closure checklists.',
          score: 0.4,
        },
      ]);
      const delegateTask = vi.fn(async (_prompt: string, context?: string) => {
        expect(context).toContain('Relevant knowledge:');
        expect(context).toContain('Example distilled knowledge');
        expect(context).toContain('knowledge/product/evolution/distill_example_2026-07-01.md');
        return JSON.stringify({ action: 'no_action' });
      });

      const result = await runBackgroundReviewFork({
        sessionId,
        surface: 'slack',
        snapshot: 'The operator repeatedly used the same closure checklist.',
        backend: { delegateTask },
      });

      expect(result.status).toBe('no_action');
      expect(delegateTask).toHaveBeenCalledTimes(1);
    });

    it('fails open when knowledge retrieval throws — delegation proceeds with the original context', async () => {
      const sessionId = `runner-knowledge-fail-${process.pid}-${Date.now()}`;
      sessionIds.add(sessionId);
      vi.mocked(findRelevantPromotedKnowledge).mockRejectedValueOnce(new Error('boom'));
      const delegateTask = vi.fn(async (_prompt: string, context?: string) => {
        expect(context).toBe(`background-review:${sessionId}`);
        return JSON.stringify({ action: 'no_action' });
      });

      const result = await runBackgroundReviewFork({
        sessionId,
        surface: 'slack',
        snapshot: 'A one-off event that will not repeat.',
        backend: { delegateTask },
      });

      expect(result.status).toBe('no_action');
      expect(delegateTask).toHaveBeenCalledTimes(1);
    });

    it('records knowledge delivery telemetry with a non-mission scope marker when the fork has no missionId', async () => {
      const sessionId = `runner-knowledge-delivery-${process.pid}-${Date.now()}`;
      sessionIds.add(sessionId);
      vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
        {
          path: 'knowledge/product/evolution/distill_delivery_2026-07-01.md',
          title: 'Delivery test doc',
          tags: [],
          excerpt: 'Delivery excerpt.',
          score: 0.5,
        },
      ]);
      const delegateTask = vi.fn(async () => JSON.stringify({ action: 'no_action' }));

      await runBackgroundReviewFork({
        sessionId,
        surface: 'slack',
        snapshot: 'Something recurring worth remembering.',
        backend: { delegateTask },
      });

      const dir = knowledgeDeliveryLogDir();
      expect(safeExistsSync(dir)).toBe(true);
      const files = safeReaddir(dir).filter((name) => name.endsWith('.jsonl'));
      expect(files.length).toBeGreaterThan(0);
      const raw = String(
        safeReadFile(pathResolver.rootResolve(`${dir}/${files[0]}`), { encoding: 'utf8' })
      );
      const records = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const record = records.find((entry) => entry.task_id === sessionId);
      expect(record).toMatchObject({
        mission_id: `session:${sessionId}`,
        task_id: sessionId,
        recipient_kind: 'background_review_fork',
      });
      expect(record.refs).toContainEqual(
        expect.objectContaining({
          path: 'knowledge/product/evolution/distill_delivery_2026-07-01.md',
          title: 'Delivery test doc',
        })
      );
    });

    it('records cited delivered paths as used and uncited delivered paths as not_used', async () => {
      const usagePath = pathResolver.sharedTmp(`kp02-bgr-usage-${process.pid}/usage.json`);
      const feedbackDir = pathResolver.sharedTmp(`kp02-bgr-feedback-${process.pid}`);
      const prevUsage = process.env.KYBERION_KNOWLEDGE_USAGE_PATH;
      const prevFeedback = process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR;
      process.env.KYBERION_KNOWLEDGE_USAGE_PATH = usagePath;
      process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = feedbackDir;
      safeRmSync(path.dirname(usagePath), { recursive: true, force: true });
      safeRmSync(feedbackDir, { recursive: true, force: true });

      try {
        const sessionId = `runner-knowledge-usage-${process.pid}-${Date.now()}`;
        sessionIds.add(sessionId);
        const usedDoc = 'knowledge/product/evolution/patterns/generated/mem-BGR-USED.md';
        const unusedDoc = 'knowledge/product/evolution/patterns/generated/mem-BGR-UNUSED.md';
        vi.mocked(findRelevantPromotedKnowledge).mockResolvedValueOnce([
          { path: usedDoc, title: 'Used doc', tags: [], excerpt: 'Used.', score: 0.7 },
          { path: unusedDoc, title: 'Unused doc', tags: [], excerpt: 'Unused.', score: 0.4 },
        ]);

        const res = await runBackgroundReviewFork({
          sessionId,
          surface: 'slack',
          snapshot: 'Review checklist repetition.',
          backend: {
            delegateTask: async () =>
              JSON.stringify({
                action: 'no_action',
                used_knowledge_paths: [usedDoc],
              }),
          },
        });

        expect(res.status).toBe('no_action');
        const aggregate = loadKnowledgeUsageAggregate();
        expect(aggregate.find((e) => e.document_path === usedDoc)).toMatchObject({
          delivered_count: 1,
          used_count: 1,
          not_used_count: 0,
        });
        expect(aggregate.find((e) => e.document_path === unusedDoc)).toMatchObject({
          delivered_count: 1,
          used_count: 0,
          not_used_count: 1,
        });
      } finally {
        if (prevUsage === undefined) delete process.env.KYBERION_KNOWLEDGE_USAGE_PATH;
        else process.env.KYBERION_KNOWLEDGE_USAGE_PATH = prevUsage;
        if (prevFeedback === undefined) delete process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR;
        else process.env.KYBERION_KNOWLEDGE_FEEDBACK_DIR = prevFeedback;
        safeRmSync(path.dirname(usagePath), { recursive: true, force: true });
        safeRmSync(feedbackDir, { recursive: true, force: true });
      }
    });
  });
});
