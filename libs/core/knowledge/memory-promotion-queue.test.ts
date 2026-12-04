import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  safeAppendFileSync,
  safeExistsSync,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeUnlinkSync,
  safeWriteFile,
} from '../secure-io.js';
import {
  countQueuedMemoryPromotionCandidates,
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  listMemoryPromotionCandidates,
  memoryPromotionQueuePath,
  queueMissionMemoryPromotionCandidate,
  updateMemoryPromotionCandidateStatus,
} from './memory-promotion-queue.js';
import { pathResolver } from '../path-resolver.js';

// Keep the aggregate read from discovering the repository's real tenant
// shards during this queue-unit suite.
process.env.KYBERION_MEMORY_QUEUE_PATH =
  'active/shared/tmp/test-memory-queue-memory-promotion-queue.jsonl';

describe('memory-promotion-queue', () => {
  const queuePath = memoryPromotionQueuePath();
  let originalQueueRaw: string | null = null;

  beforeAll(() => {
    if (safeExistsSync(queuePath)) {
      originalQueueRaw = safeReadFile(queuePath, { encoding: 'utf8' }) as string;
    }
  });

  beforeEach(() => {
    if (safeExistsSync(queuePath)) safeRmSync(queuePath);
  });

  afterAll(() => {
    if (originalQueueRaw !== null) {
      safeWriteFile(queuePath, originalQueueRaw);
      return;
    }
    if (safeExistsSync(queuePath)) safeRmSync(queuePath);
  });

  it('enqueues and lists memory candidates', () => {
    const one = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-QUEUE-1',
      proposedMemoryKind: 'sop',
      summary: 'Promote repeatable mission closing flow.',
      evidenceRefs: ['active/missions/MSN-TEST-QUEUE-1/evidence/ledger.jsonl'],
      sensitivityTier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'tenant-queue' },
    });
    enqueueMemoryPromotionCandidate(one);

    const two = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-TEST-QUEUE-1',
      proposedMemoryKind: 'template',
      summary: 'Promote reusable delivery template.',
      evidenceRefs: ['artifact:ART-TEST-QUEUE-1'],
      sensitivityTier: 'public',
      ratificationRequired: true,
    });
    enqueueMemoryPromotionCandidate(two);

    const rows = listMemoryPromotionCandidates();
    expect(rows.length).toBe(2);
    expect(rows[0]?.candidate_id).toBe(one.candidate_id);
    expect(rows[1]?.candidate_id).toBe(two.candidate_id);
  });

  it('rejects candidates without evidence refs', () => {
    const candidate = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-NO-EVIDENCE',
      proposedMemoryKind: 'sop',
      summary: 'No evidence should fail.',
      evidenceRefs: [],
      sensitivityTier: 'confidential',
    });
    expect(() => enqueueMemoryPromotionCandidate(candidate)).toThrow(/evidence_ref/i);
  });

  it('rejects stale disposition without overwriting a concurrently changed candidate', () => {
    const candidate = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-DISPOSITION-CAS',
      proposedMemoryKind: 'heuristic',
      summary: 'A reviewed candidate must not be rejected from a stale queue view.',
      evidenceRefs: ['artifact:ART-DISPOSITION-CAS'],
      sensitivityTier: 'public',
      ratificationRequired: false,
    });
    enqueueMemoryPromotionCandidate(candidate);
    updateMemoryPromotionCandidateStatus({
      candidateId: candidate.candidate_id,
      status: 'approved',
    });
    const before = safeReadFile(queuePath, { encoding: 'utf8' });

    expect(() =>
      updateMemoryPromotionCandidateStatus({
        candidateId: candidate.candidate_id,
        status: 'rejected',
        expectedStatus: 'queued',
      })
    ).toThrow('[MEMORY_PROMOTION_STALE_STATUS]');
    expect(safeReadFile(queuePath, { encoding: 'utf8' })).toBe(before);

    expect(
      updateMemoryPromotionCandidateStatus({
        candidateId: candidate.candidate_id,
        status: 'rejected',
        expectedStatus: 'approved',
      })?.status
    ).toBe('rejected');
  });

  it('locks approved scoped-learning candidates against rejection and demotion', () => {
    const scope = { tier: 'confidential' as const, tenant_slug: 'tenant-scoped-guard' };
    const approved = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-SCOPED-GUARD',
      knowledgeDomain: 'organization',
      proposedMemoryKind: 'sop',
      summary: 'Scoped SOP awaiting verified publication.',
      evidenceRefs: ['task_session:TSK-SCOPED-GUARD'],
      sensitivityTier: 'confidential',
      scope,
      ratificationRequired: true,
      status: 'approved',
    });
    enqueueMemoryPromotionCandidate(approved);
    const before = safeReadFile(queuePath, { encoding: 'utf8' });

    // Publication may be mid-flight once approval is granted, so neither
    // rejection nor demotion back to queued is allowed anymore.
    for (const status of ['rejected', 'queued'] as const)
      expect(() =>
        updateMemoryPromotionCandidateStatus({
          candidateId: approved.candidate_id,
          scope,
          status,
        })
      ).toThrow('[LEARNING_APPROVAL_IMMUTABLE]');
    expect(safeReadFile(queuePath, { encoding: 'utf8' })).toBe(before);

    // Rejection stays available while the candidate is still queued.
    const queued = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-SCOPED-GUARD-2',
      knowledgeDomain: 'organization',
      proposedMemoryKind: 'sop',
      summary: 'A queued scoped SOP can still be rejected.',
      evidenceRefs: ['task_session:TSK-SCOPED-GUARD-2'],
      sensitivityTier: 'confidential',
      scope,
      ratificationRequired: true,
    });
    enqueueMemoryPromotionCandidate(queued);
    expect(
      updateMemoryPromotionCandidateStatus({
        candidateId: queued.candidate_id,
        scope,
        status: 'rejected',
      })?.status
    ).toBe('rejected');
  });

  it('rejects public-tier candidates that reference confidential or personal data', () => {
    const candidate = createMemoryPromotionCandidate({
      sourceType: 'artifact',
      sourceRef: 'artifact:ART-TEST-SCOPE',
      proposedMemoryKind: 'template',
      summary: 'Public promotion must not leak restricted refs.',
      evidenceRefs: ['knowledge/confidential/projects/acme/incident-42.md'],
      sensitivityTier: 'public',
    });
    expect(() => enqueueMemoryPromotionCandidate(candidate)).toThrow(/public-tier/i);
  });

  it('rejects public-tier candidates that reference confidential mission artifacts', () => {
    const candidate = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-CONFIDENTIAL-REF',
      proposedMemoryKind: 'sop',
      summary: 'Public promotion must not leak confidential mission evidence.',
      evidenceRefs: ['active/missions/confidential/MSN-TEST-CONFIDENTIAL-REF/evidence/trace.jsonl'],
      sensitivityTier: 'public',
    });
    expect(() => enqueueMemoryPromotionCandidate(candidate)).toThrow(/public-tier/i);
  });

  it('requires brokered redaction before a tenant-scoped candidate can become public', () => {
    const candidate = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-BROKERED-MEMORY',
      proposedMemoryKind: 'heuristic',
      summary: 'A redacted reusable pattern.',
      evidenceRefs: ['evidence:MSN-TEST-BROKERED-MEMORY'],
      sensitivityTier: 'public',
      scope: {
        tier: 'confidential',
        tenant_slug: 'acme-corp',
        mission_id: 'MSN-TEST-BROKERED-MEMORY',
        owner_nhi: 'kyberion://agent/org-a/planner',
      },
    });

    expect(() => enqueueMemoryPromotionCandidate(candidate)).toThrow(
      /brokered, redacted promotion/
    );
    expect(() =>
      enqueueMemoryPromotionCandidate({
        ...candidate,
        promotion: {
          source_tenant_slug: 'acme-corp',
          target_tier: 'public',
          redacted: true,
          approved_by: 'human:steward',
        },
      })
    ).not.toThrow();
  });

  it('queues a mission candidate and supports status updates', () => {
    const queued = queueMissionMemoryPromotionCandidate({
      missionId: 'MSN-TEST-STATUS',
      missionType: 'incident_response',
      tier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'tenant-queue', mission_id: 'MSN-TEST-STATUS' },
      summary: 'Mission produced reusable incident containment flow.',
      evidenceRefs: ['active/missions/MSN-TEST-STATUS/evidence/ledger.jsonl'],
    });
    expect(queued.source_ref).toBe('mission:MSN-TEST-STATUS');
    expect(queued.proposed_memory_kind).toBe('risk_rule');

    const updated = updateMemoryPromotionCandidateStatus({
      candidateId: queued.candidate_id,
      status: 'approved',
      knowledgeDomain: 'organization',
      ratificationNote: 'Validated by governance reviewer',
      curation: {
        title: 'Incident containment flow',
        summary: 'Reusable flow for incident containment.',
        content: 'Document the incident containment flow and required decision points.',
        evidence_refs: queued.evidence_refs,
      },
    });
    expect(updated?.status).toBe('approved');
    expect(updated?.ratified_at).toBeTruthy();
    expect(updated?.ratification_note).toContain('governance reviewer');
  });

  it('FD-10 wave 1b: persists decided_by on an approve/reject status update', () => {
    const queued = queueMissionMemoryPromotionCandidate({
      missionId: 'MSN-TEST-DECIDED-BY',
      missionType: 'incident_response',
      tier: 'confidential',
      scope: {
        tier: 'confidential',
        tenant_slug: 'tenant-queue',
        mission_id: 'MSN-TEST-DECIDED-BY',
      },
      summary: 'Mission produced reusable incident containment flow.',
      evidenceRefs: ['active/missions/MSN-TEST-DECIDED-BY/evidence/ledger.jsonl'],
    });

    const approved = updateMemoryPromotionCandidateStatus({
      candidateId: queued.candidate_id,
      status: 'approved',
      knowledgeDomain: 'organization',
      ratificationNote: 'Validated by governance reviewer',
      curation: {
        title: 'Incident containment flow',
        summary: 'Reusable flow for incident containment.',
        content: 'Document the incident containment flow and required decision points.',
        evidence_refs: queued.evidence_refs,
      },
      decidedBy: { kind: 'human', id: 'user:owner-1', display_name: 'Owner One', role: 'owner' },
    });
    expect(approved?.decided_by).toEqual({
      kind: 'human',
      id: 'user:owner-1',
      display_name: 'Owner One',
      role: 'owner',
    });

    // A record without decided_by (legacy / non-human callers) stays valid.
    const legacyQueued = queueMissionMemoryPromotionCandidate({
      missionId: 'MSN-TEST-DECIDED-BY-LEGACY',
      missionType: 'incident_response',
      tier: 'confidential',
      scope: {
        tier: 'confidential',
        tenant_slug: 'tenant-queue',
        mission_id: 'MSN-TEST-DECIDED-BY-LEGACY',
      },
      summary: 'Legacy candidate without a decision maker.',
      evidenceRefs: ['active/missions/MSN-TEST-DECIDED-BY-LEGACY/evidence/ledger.jsonl'],
    });
    const legacyApproved = updateMemoryPromotionCandidateStatus({
      candidateId: legacyQueued.candidate_id,
      status: 'approved',
      knowledgeDomain: 'organization',
      ratificationNote: 'Validated without a decided_by.',
      curation: {
        title: 'Incident flow',
        summary: 'Reusable incident response flow.',
        content: 'Describe the reusable steps for incident response.',
        evidence_refs: legacyQueued.evidence_refs,
      },
    });
    expect(legacyApproved?.decided_by).toBeUndefined();
  });

  it('deduplicates queued candidates by source_ref and content hash', () => {
    const first = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-DEDUP',
      proposedMemoryKind: 'heuristic',
      summary: 'Reuse the weekly review summary step.',
      evidenceRefs: ['active/missions/MSN-TEST-DEDUP/evidence/one.jsonl'],
      sensitivityTier: 'public',
      queuedAt: '2026-07-01T00:00:00.000Z',
    });
    enqueueMemoryPromotionCandidate(first);

    const second = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-DEDUP',
      proposedMemoryKind: 'heuristic',
      summary: 'Reuse the weekly review summary step.',
      evidenceRefs: ['active/missions/MSN-TEST-DEDUP/evidence/two.jsonl'],
      sensitivityTier: 'public',
      queuedAt: '2026-07-02T00:00:00.000Z',
    });
    enqueueMemoryPromotionCandidate(second);

    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.candidate_id).toBe(first.candidate_id);
    expect(rows[0]?.occurrences).toBe(2);
    expect(rows[0]?.last_seen).toBe('2026-07-02T00:00:00.000Z');
    expect(rows[0]?.evidence_refs).toEqual([
      'active/missions/MSN-TEST-DEDUP/evidence/one.jsonl',
      'active/missions/MSN-TEST-DEDUP/evidence/two.jsonl',
    ]);
  });

  it('merges same candidate_id and scope with different summaries (distill + finish)', () => {
    const scope = { tier: 'public', mission_id: 'MSN-TEST-IDENTITY' } as const;
    enqueueMemoryPromotionCandidate(
      createMemoryPromotionCandidate({
        candidateId: 'mem-MSN-TEST-IDENTITY-2026_10_11',
        sourceType: 'mission',
        sourceRef: 'mission:MSN-TEST-IDENTITY',
        proposedMemoryKind: 'heuristic',
        summary: 'Distilled wisdom summary.',
        evidenceRefs: ['active/missions/MSN-TEST-IDENTITY/evidence/distillation.md'],
        sensitivityTier: 'public',
        scope: { ...scope },
        queuedAt: '2026-10-11T00:00:00.000Z',
      })
    );
    enqueueMemoryPromotionCandidate(
      createMemoryPromotionCandidate({
        candidateId: 'mem-MSN-TEST-IDENTITY-2026_10_11',
        sourceType: 'mission',
        sourceRef: 'mission:MSN-TEST-IDENTITY',
        proposedMemoryKind: 'heuristic',
        summary: 'Finish-time MEMORY.md summary with different words.',
        evidenceRefs: ['active/missions/MSN-TEST-IDENTITY/evidence/report.md'],
        sensitivityTier: 'public',
        scope: { ...scope },
        queuedAt: '2026-10-11T01:00:00.000Z',
      })
    );

    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.candidate_id).toBe('mem-MSN-TEST-IDENTITY-2026_10_11');
    expect(rows[0]?.occurrences).toBe(2);
    expect(rows[0]?.evidence_refs).toEqual([
      'active/missions/MSN-TEST-IDENTITY/evidence/distillation.md',
      'active/missions/MSN-TEST-IDENTITY/evidence/report.md',
    ]);
    // The retained summary keeps its own hash: re-queueing the original
    // summary still matches by content hash after an identity merge.
    enqueueMemoryPromotionCandidate(
      createMemoryPromotionCandidate({
        sourceType: 'mission',
        sourceRef: 'mission:MSN-TEST-IDENTITY',
        proposedMemoryKind: 'heuristic',
        summary: 'Distilled wisdom summary.',
        evidenceRefs: ['active/missions/MSN-TEST-IDENTITY/evidence/again.md'],
        sensitivityTier: 'public',
        scope: { tier: 'public', mission_id: 'MSN-TEST-IDENTITY' },
        queuedAt: '2026-10-11T02:00:00.000Z',
      })
    );
    const again = listMemoryPromotionCandidates();
    expect(again).toHaveLength(1);
    expect(again[0]?.occurrences).toBe(3);
  });

  it('queueMission reuses candidateId and scope across distill and finish calls', () => {
    const scope = { tier: 'public', mission_id: 'MSN-TEST-FLOW' } as const;
    queueMissionMemoryPromotionCandidate({
      missionId: 'MSN-TEST-FLOW',
      tier: 'public',
      summary: 'Distilled wisdom summary with enough words.',
      evidenceRefs: ['active/missions/MSN-TEST-FLOW/evidence/d.md'],
      scope: { ...scope },
      candidateId: 'mem-MSN-TEST-FLOW-2026_10_11',
    });
    queueMissionMemoryPromotionCandidate({
      missionId: 'MSN-TEST-FLOW',
      tier: 'public',
      summary: 'Finish-time promotable memory with different words.',
      evidenceRefs: ['active/missions/MSN-TEST-FLOW/evidence/r.md'],
      scope: { ...scope },
      candidateId: 'mem-MSN-TEST-FLOW-2026_10_11',
    });
    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.occurrences).toBe(2);
  });

  it('deduplicates against legacy queue rows without content_hash', () => {
    safeWriteFile(
      queuePath,
      `${JSON.stringify({
        candidate_id: 'MEM-LEGACY-1',
        source_type: 'mission',
        source_ref: 'mission:MSN-TEST-LEGACY',
        proposed_memory_kind: 'heuristic',
        summary: 'Reuse the weekly review summary step.',
        evidence_refs: ['active/missions/MSN-TEST-LEGACY/evidence/one.jsonl'],
        sensitivity_tier: 'public',
        ratification_required: false,
        status: 'queued',
        queued_at: '2026-07-01T00:00:00.000Z',
      })}\n`
    );

    const candidate = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-LEGACY',
      proposedMemoryKind: 'heuristic',
      summary: 'Reuse the weekly review summary step.',
      evidenceRefs: ['active/missions/MSN-TEST-LEGACY/evidence/two.jsonl'],
      sensitivityTier: 'public',
      queuedAt: '2026-07-03T00:00:00.000Z',
    });
    enqueueMemoryPromotionCandidate(candidate);

    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.candidate_id).toBe('MEM-LEGACY-1');
    expect(rows[0]?.content_hash).toBeTruthy();
    expect(rows[0]?.occurrences).toBe(2);
    expect(rows[0]?.last_seen).toBe('2026-07-03T00:00:00.000Z');
  });

  it('never deduplicates candidates across tenant scopes', () => {
    const acme = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-CROSS-TENANT',
      proposedMemoryKind: 'heuristic',
      summary: 'Same wording in separate tenants.',
      evidenceRefs: ['knowledge/confidential/acme/evidence.jsonl'],
      sensitivityTier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'acme-corp' },
    });
    const beta = createMemoryPromotionCandidate({
      sourceType: 'mission',
      sourceRef: 'mission:MSN-CROSS-TENANT',
      proposedMemoryKind: 'heuristic',
      summary: 'Same wording in separate tenants.',
      evidenceRefs: ['knowledge/confidential/beta/evidence.jsonl'],
      sensitivityTier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'beta-corp' },
    });

    enqueueMemoryPromotionCandidate(acme);
    enqueueMemoryPromotionCandidate(beta);

    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.scope?.tenant_slug)).toEqual(['acme-corp', 'beta-corp']);
    expect(rows[0]?.evidence_refs).toEqual(['knowledge/confidential/acme/evidence.jsonl']);
    expect(rows[1]?.evidence_refs).toEqual(['knowledge/confidential/beta/evidence.jsonl']);
  });

  it('resolves tenant-scoped queues below the physical tenant runtime namespace', () => {
    const originalOverride = process.env.KYBERION_MEMORY_QUEUE_PATH;
    delete process.env.KYBERION_MEMORY_QUEUE_PATH;
    try {
      expect(
        memoryPromotionQueuePath({ tier: 'confidential', tenant_slug: 'acme-corp' })
      ).toContain('/runtime/tenants/acme-corp/memory/promotion-queue.jsonl');
      expect(memoryPromotionQueuePath()).toContain(
        'active/shared/runtime/memory/promotion-queue.jsonl'
      );
    } finally {
      if (originalOverride === undefined) delete process.env.KYBERION_MEMORY_QUEUE_PATH;
      else process.env.KYBERION_MEMORY_QUEUE_PATH = originalOverride;
    }
  });

  it('updates every duplicate in one scope only when explicitly requested', () => {
    const candidate = createMemoryPromotionCandidate({
      candidateId: 'MEM-TEST-ALL-DUPLICATES',
      sourceType: 'mission',
      sourceRef: 'mission:MSN-TEST-ALL-DUPLICATES',
      proposedMemoryKind: 'heuristic',
      summary: 'Reject every physical duplicate in this scope.',
      evidenceRefs: ['artifact:ART-TEST-ALL-DUPLICATES'],
      sensitivityTier: 'public',
    });
    enqueueMemoryPromotionCandidate(candidate);
    safeAppendFileSync(queuePath, `${JSON.stringify(candidate)}\n`);

    const updated = updateMemoryPromotionCandidateStatus({
      candidateId: candidate.candidate_id,
      status: 'rejected',
      allMatching: true,
    });
    expect(updated?.status).toBe('rejected');
    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'rejected')).toBe(true);
  });

  it('rejects a queue override outside the repository', () => {
    const originalOverride = process.env.KYBERION_MEMORY_QUEUE_PATH;
    process.env.KYBERION_MEMORY_QUEUE_PATH = '/tmp/memory-promotion-queue-external.jsonl';
    try {
      expect(() => memoryPromotionQueuePath()).toThrow('[RESOURCE_PATH_SCOPE]');
    } finally {
      process.env.KYBERION_MEMORY_QUEUE_PATH = originalOverride;
    }
  });

  it('rejects a queue override that traverses a symbolic link', () => {
    const targetPath = pathResolver.sharedTmp(`memory-queue-target-${process.pid}.jsonl`);
    const linkPath = pathResolver.sharedTmp(`memory-queue-link-${process.pid}.jsonl`);
    safeWriteFile(targetPath, '');
    safeSymlinkSync(targetPath, linkPath);
    const originalOverride = process.env.KYBERION_MEMORY_QUEUE_PATH;
    process.env.KYBERION_MEMORY_QUEUE_PATH = linkPath;
    try {
      expect(() => listMemoryPromotionCandidates()).toThrow('[RESOURCE_PATH_SYMLINK]');
    } finally {
      process.env.KYBERION_MEMORY_QUEUE_PATH = originalOverride;
      safeUnlinkSync(linkPath);
      safeRmSync(targetPath, { force: true });
    }
  });
});

describe('memory lineage resolution', () => {
  it('uses exact outcome references and does not match substrings', async () => {
    const { memoryCandidateMatchesOutcomeId } = await import('./memory-promotion-queue.js');
    expect(
      memoryCandidateMatchesOutcomeId(
        { candidate_id: 'other', evidence_refs: ['artifact:pptx-extra'] },
        'artifact:pptx'
      )
    ).toBe(false);
    expect(
      memoryCandidateMatchesOutcomeId(
        { candidate_id: 'other', evidence_refs: ['artifact:pptx'] },
        'artifact:pptx'
      )
    ).toBe(true);
    expect(
      memoryCandidateMatchesOutcomeId(
        { candidate_id: 'other', source_ref: 'mission:MSN-1', evidence_refs: [] },
        'MSN-1'
      )
    ).toBe(true);
  });
  it('keeps the scope envelope authoritative over promotion grant source', async () => {
    const { getMemoryPromotionSourceTenant } = await import('./memory-promotion-queue.js');
    expect(
      getMemoryPromotionSourceTenant({
        scope: { tenant_slug: 'tenant-a', tier: 'confidential' } as any,
        promotion: { source_tenant_slug: 'tenant-b', target_tier: 'public', redacted: true },
      })
    ).toBe('tenant-a');
  });
});

describe('distill experience fields', () => {
  const queuePath = memoryPromotionQueuePath();

  beforeEach(() => {
    if (safeExistsSync(queuePath)) safeRmSync(queuePath);
  });

  it('carries distill_experience through enqueue and the identity merge', () => {
    const base = createMemoryPromotionCandidate({
      candidateId: 'MEM-QUEUE-DISTILL-1',
      sourceType: 'mission',
      sourceRef: 'mission:MSN-QUEUE-DISTILL-1',
      proposedMemoryKind: 'heuristic',
      summary: 'First enqueue without the lesson.',
      evidenceRefs: ['artifact:ART-QUEUE-DISTILL-1'],
      sensitivityTier: 'public',
    });
    enqueueMemoryPromotionCandidate({ ...base, distill_experience_declined: true });

    // Second enqueue of the same logical candidate (different summary forces the
    // identity-match merge path) carries the lesson the first write lacked.
    enqueueMemoryPromotionCandidate({
      ...base,
      summary: 'Second enqueue of the same mission, now carrying the lesson.',
      distill_experience: {
        cue: 'tasks that touch multiple components',
        lesson: 'attribute changes per component via isolated probes',
        evidence: 'edit_rows[0..2]',
        confidence: 'medium',
      },
      distill_experience_declined: false,
    });

    const rows = listMemoryPromotionCandidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.distill_experience?.confidence).toBe('medium');
    expect(rows[0]?.distill_experience_declined).toBe(false);
  });

  it('rejects an experience object missing the evidence field at validation', () => {
    const candidate = createMemoryPromotionCandidate({
      candidateId: 'MEM-QUEUE-DISTILL-INVALID',
      sourceType: 'mission',
      sourceRef: 'mission:MSN-QUEUE-DISTILL-INVALID',
      proposedMemoryKind: 'heuristic',
      summary: 'Candidate with a partial experience record.',
      evidenceRefs: ['artifact:ART-QUEUE-DISTILL-2'],
      sensitivityTier: 'public',
    });
    // The missing `evidence` field makes this an invalid MemoryDistillExperience;
    // JSON.parse yields the malformed shape without an `as any` cast.
    const partialExperience = JSON.parse('{"cue":"c","lesson":"l","confidence":"high"}');
    expect(() =>
      enqueueMemoryPromotionCandidate({
        ...candidate,
        distill_experience: partialExperience,
      })
    ).toThrow(/Invalid memory promotion candidate/);
  });
});

describe('countQueuedMemoryPromotionCandidates', () => {
  it('counts queued rows only, for finish-line backlog surfacing', () => {
    const queued = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-COUNT-QUEUED',
      proposedMemoryKind: 'heuristic',
      summary: 'Stays queued.',
      evidenceRefs: ['artifact:ART-COUNT-QUEUED'],
      sensitivityTier: 'public',
      ratificationRequired: false,
    });
    enqueueMemoryPromotionCandidate(queued);
    const approved = createMemoryPromotionCandidate({
      sourceType: 'task_session',
      sourceRef: 'task_session:TSK-COUNT-APPROVED',
      proposedMemoryKind: 'heuristic',
      summary: 'Gets approved and drops out of the queued count.',
      evidenceRefs: ['artifact:ART-COUNT-APPROVED'],
      sensitivityTier: 'public',
      ratificationRequired: false,
    });
    enqueueMemoryPromotionCandidate(approved);
    updateMemoryPromotionCandidateStatus({
      candidateId: approved.candidate_id,
      status: 'approved',
    });
    expect(countQueuedMemoryPromotionCandidates()).toBe(1);
  });

  describe('learning separation of duties', () => {
    const withAgent = <T>(agentId: string | undefined, run: () => T): T => {
      const previous = process.env.KYBERION_AGENT_ID;
      if (agentId === undefined) delete process.env.KYBERION_AGENT_ID;
      else process.env.KYBERION_AGENT_ID = agentId;
      try {
        return run();
      } finally {
        if (previous === undefined) delete process.env.KYBERION_AGENT_ID;
        else process.env.KYBERION_AGENT_ID = previous;
      }
    };
    const queueAs = (agentId: string | undefined, missionId: string) =>
      withAgent(agentId, () =>
        queueMissionMemoryPromotionCandidate({
          missionId,
          missionType: 'incident_response',
          tier: 'confidential',
          scope: { tier: 'confidential', tenant_slug: 'tenant-queue', mission_id: missionId },
          summary: `Mission ${missionId} produced a reusable incident containment flow.`,
          evidenceRefs: [`active/missions/${missionId}/evidence/ledger.jsonl`],
        })
      );
    const approve = (
      candidate: { candidate_id: string; evidence_refs: string[] },
      extra: Partial<Parameters<typeof updateMemoryPromotionCandidateStatus>[0]> = {}
    ) =>
      updateMemoryPromotionCandidateStatus({
        candidateId: candidate.candidate_id,
        status: 'approved',
        knowledgeDomain: 'organization',
        curation: {
          title: 'Incident containment flow',
          summary: 'Reusable flow for incident containment.',
          content: 'Document the incident containment flow and required decision points.',
          evidence_refs: candidate.evidence_refs,
        },
        ...extra,
      });

    it('records the proposing runtime actor and mission on capture', () => {
      const queued = queueAs('worker-a', 'MSN-SOD-RECORD');
      expect(queued.proposed_by).toEqual({
        actor_id: 'agent:worker-a',
        mission_id: 'MSN-SOD-RECORD',
      });
      const stored = listMemoryPromotionCandidates().find(
        (row) => row.candidate_id === queued.candidate_id
      );
      expect(stored?.proposed_by?.actor_id).toBe('agent:worker-a');
    });

    it('refuses approval by the proposing agent and leaves the row queued', () => {
      const queued = queueAs('worker-a', 'MSN-SOD-SELF');
      expect(() => withAgent('worker-a', () => approve(queued))).toThrow(
        /\[LEARNING_SELF_APPROVAL\].*\| next: ask a different agent, or have a human approve it/
      );
      const stored = listMemoryPromotionCandidates().find(
        (row) => row.candidate_id === queued.candidate_id
      );
      expect(stored?.status).toBe('queued');
    });

    it('refuses a decided_by that names the proposer', () => {
      const queued = queueAs('user:worker-a', 'MSN-SOD-DECIDED');
      expect(() =>
        withAgent(undefined, () =>
          approve(queued, { decidedBy: { kind: 'human', id: 'user:worker-a' } })
        )
      ).toThrow(/LEARNING_SELF_APPROVAL.*decided_by=user:worker-a/);
    });

    it('lets a different agent approve and records the approving actor', () => {
      const queued = queueAs('worker-a', 'MSN-SOD-OTHER');
      const approved = withAgent('worker-b', () => approve(queued));
      expect(approved?.status).toBe('approved');
      expect(approved?.approved_by_actor).toBe('agent:worker-b');
      expect(approved?.proposed_by?.actor_id).toBe('agent:worker-a');
    });

    it('keeps legacy candidates without a proposer approvable by any actor', () => {
      const queued = queueAs(undefined, 'MSN-SOD-LEGACY');
      expect(queued.proposed_by).toBeUndefined();
      const approved = withAgent('worker-a', () => approve(queued));
      expect(approved?.status).toBe('approved');
      expect(approved?.approved_by_actor).toBe('agent:worker-a');
    });

    it('does not treat lane self-ratification or the pr_review channel as self-approval', () => {
      const laneQueued = queueAs('worker-a', 'MSN-SOD-LANE');
      const laneApproved = withAgent('worker-a', () =>
        approve(laneQueued, { laneSelfRatification: 'auto' })
      );
      expect(laneApproved?.approved_by_actor).toBe('policy:promotion-lane:auto');

      const prCandidate = withAgent('worker-a', () =>
        createMemoryPromotionCandidate({
          sourceType: 'task_session',
          sourceRef: 'task_session:TSK-SOD-PR',
          knowledgeDomain: 'product',
          proposedMemoryKind: 'heuristic',
          summary: 'Product lesson ratified by the PR reviewer at merge.',
          evidenceRefs: ['active/missions/public/MSN-SOD-PR/evidence/distillation.md'],
          sensitivityTier: 'public',
        })
      );
      enqueueMemoryPromotionCandidate(prCandidate);
      const prApproved = withAgent('worker-a', () =>
        updateMemoryPromotionCandidateStatus({
          candidateId: prCandidate.candidate_id,
          status: 'approved',
          approvalChannel: 'pr_review',
        })
      );
      expect(prApproved?.status).toBe('approved');
    });
  });
});
