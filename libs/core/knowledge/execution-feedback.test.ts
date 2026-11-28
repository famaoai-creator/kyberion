import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { dotUpdateMemoryTool, distillDotMemory } from '../dot/dot-memory.js';
import { dotStatePath, DOT_MEMORY_DISTILL_FILE } from '../dot/dot-state-paths.js';
import type { DotCharter } from '../dot/dot-charter.js';
import { runtimeStatePath } from '../foundation/runtime-state-roots.js';
import {
  acceptFeedback,
  CHANNEL_REPLY_RECEIPT_INTENT,
  buildExecutionFeedbackHints,
  loadExecutionFeedbackStore,
  listExecutionFeedbackCandidates,
  materializeExecutionFeedbackCandidate,
  parseExecutionFeedbackText,
  recordExecutionFeedback,
  resolveExecutionFeedbackPath,
  summarizeExecutionFeedback,
  submitExecutionFeedback,
  validateExecutionFeedback,
} from './execution-feedback.js';
import { safeExistsSync, safeReadFile, safeRmSync, safeWriteFile } from '../secure-io.js';
import { executionFeedbackScopeRoot } from './execution-feedback-candidates.js';
import { pathResolver } from '../path-resolver.js';
import { loadMemoryPromotionCandidate } from './memory-promotion-queue.js';
import {
  getIntentPhraseMatcher,
  resetIntentPhraseLexiconCache,
} from '../intent/intent-phrase-lexicon.js';

describe('execution feedback loop', () => {
  const feedbackPath = resolveExecutionFeedbackPath();
  let originalExists = false;
  let originalRaw: string | null = null;
  const createdCandidateIds = new Set<string>();
  const scopedRoots = new Set<string>();
  // D8: proposals are MemoryCandidate queue rows; namespace the queue.
  const queuePath = `active/shared/tmp/test-memory-queue-execution-feedback-${process.pid}.jsonl`;
  const originalQueuePath = process.env.KYBERION_MEMORY_QUEUE_PATH;

  beforeAll(() => {
    process.env.KYBERION_MEMORY_QUEUE_PATH = queuePath;
    originalExists = safeExistsSync(feedbackPath);
    originalRaw = originalExists
      ? (safeReadFile(feedbackPath, { encoding: 'utf8' }) as string)
      : null;
  });

  beforeEach(() => {
    if (originalExists && originalRaw !== null) safeWriteFile(feedbackPath, originalRaw);
    else if (safeExistsSync(feedbackPath)) safeRmSync(feedbackPath);
  });

  afterAll(() => {
    if (originalExists && originalRaw !== null) safeWriteFile(feedbackPath, originalRaw);
    else if (safeExistsSync(feedbackPath)) safeRmSync(feedbackPath);
    if (originalQueuePath === undefined) delete process.env.KYBERION_MEMORY_QUEUE_PATH;
    else process.env.KYBERION_MEMORY_QUEUE_PATH = originalQueuePath;
  });

  afterEach(() => {
    safeRmSync(pathResolver.rootResolve(queuePath), { force: true });
    for (const candidateId of createdCandidateIds) {
      safeRmSync(pathResolver.shared(`runtime/distill-candidates/${candidateId}.json`), {
        force: true,
      });
    }
    createdCandidateIds.clear();
    for (const root of scopedRoots) safeRmSync(root, { recursive: true, force: true });
    scopedRoots.clear();
    safeRmSync(
      executionFeedbackScopeRoot({ tier: 'confidential', tenant_slug: 'synthetic-feedback-a' }),
      { recursive: true, force: true }
    );
    safeRmSync(
      executionFeedbackScopeRoot({
        tier: 'confidential',
        tenant_slug: 'synthetic-feedback-a',
        mission_id: 'MSN-SYNTHETIC-OTHER',
      }),
      { recursive: true, force: true }
    );
    safeRmSync(
      executionFeedbackScopeRoot({ tier: 'confidential', tenant_slug: 'synthetic-feedback-b' }),
      { recursive: true, force: true }
    );
  });

  it('acknowledges a domain evaluation only after its native write succeeds', () => {
    const request = {
      domain: 'discussion',
      subject_ref: 'message-1',
      outcome: 'withdrawn',
    } as const;
    const persist = vi.fn(() => 'recorded event');
    expect(acceptFeedback(request, persist)).toEqual({
      record: 'recorded event',
      receipt: { status: 'recorded', ...request },
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(() =>
      acceptFeedback(request, () => {
        throw new Error('write failed');
      })
    ).toThrow('write failed');
  });

  it('counts one evaluation per correlated result and closes obsolete unqueued review', () => {
    const scope = {
      tier: 'confidential' as const,
      tenant_slug: 'synthetic-feedback-a',
      organization_id: `fixture-${randomUUID()}`,
    };
    scopedRoots.add(executionFeedbackScopeRoot(scope));
    const input = {
      scenario_id: 'pipeline:retry-fixture',
      intent_id: 'pipeline-result',
      correlation_id: 'fixture-run',
      surface: 'pipeline',
      scope,
      outcome: 'dissatisfied' as const,
    };
    const first = submitExecutionFeedback(input, { replaceCorrelated: true });
    expect(first.improvement.candidate?.status).toBe('proposed');
    expect(first.review_argv).toEqual([
      'pnpm',
      'kyberion',
      'improvements',
      '--review',
      first.improvement.candidate?.candidate_id,
    ]);
    const retry = submitExecutionFeedback(input, { replaceCorrelated: true });
    expect(retry.feedback.feedback_id).toBe(first.feedback.feedback_id);
    const other = submitExecutionFeedback(
      { ...input, correlation_id: 'other-run' },
      { replaceCorrelated: true }
    );
    const third = submitExecutionFeedback(
      { ...input, correlation_id: 'third-run' },
      { replaceCorrelated: true }
    );
    expect(third.improvement.candidate?.evidence_refs).toEqual(
      expect.arrayContaining([
        `execution-feedback:${first.feedback.feedback_id}`,
        `execution-feedback:${other.feedback.feedback_id}`,
      ])
    );
    const corrected = submitExecutionFeedback(
      { ...input, outcome: 'satisfied' },
      { replaceCorrelated: true }
    );
    expect(corrected.improvement.summary).toMatchObject({
      sample_count: 3,
      outcome_counts: { satisfied: 1, dissatisfied: 2 },
    });
    expect(corrected.improvement.candidate?.evidence_refs).toContain(
      `execution-feedback:${other.feedback.feedback_id}`
    );
    expect(corrected.improvement.candidate?.evidence_refs).not.toContain(
      `execution-feedback:${first.feedback.feedback_id}`
    );
    expect(corrected.improvement.candidate?.task_session_id).toBe('third-run');
    expect(corrected.improvement.candidate?.evidence_refs).toContain(
      `execution-feedback:${third.feedback.feedback_id}`
    );
    submitExecutionFeedback(
      { ...input, correlation_id: 'third-run', outcome: 'satisfied' },
      { replaceCorrelated: true }
    );
    const settled = submitExecutionFeedback(
      { ...input, correlation_id: 'other-run', outcome: 'satisfied' },
      { replaceCorrelated: true }
    );
    expect(settled.improvement.summary).toMatchObject({
      sample_count: 3,
      outcome_counts: { satisfied: 3, dissatisfied: 0 },
    });
    expect(
      listExecutionFeedbackCandidates(scope).find(
        (value) => value.candidate_id === first.improvement.candidate?.candidate_id
      )?.status
    ).toBe('archived');
  });

  it('records feedback and summarizes repeated corrections per scenario', () => {
    recordExecutionFeedback({
      scenario_id: 'use-case-schedule-read-agenda',
      intent_id: 'schedule-read-agenda',
      outcome: 'partially_satisfied',
      correction: '対象期間を確認してから取得してほしい',
      comment: '予定は取れたが期間が違った',
    });
    recordExecutionFeedback({
      scenario_id: 'use-case-schedule-read-agenda',
      intent_id: 'schedule-read-agenda',
      outcome: 'dissatisfied',
      correction: '対象期間を確認してから取得してほしい',
    });

    const summary = summarizeExecutionFeedback({
      scenarioId: 'use-case-schedule-read-agenda',
      intentId: 'schedule-read-agenda',
    });
    expect(summary).toMatchObject({
      sample_count: 2,
      outcome_counts: { satisfied: 0, partially_satisfied: 1, dissatisfied: 1 },
      improvement_status: 'candidate',
    });
    expect(summary.common_corrections).toEqual(['対象期間を確認してから取得してほしい']);
    expect(buildExecutionFeedbackHints(summary)).toEqual([
      'Prior user corrections for this scenario: 対象期間を確認してから取得してほしい',
      'Previous user feedback included dissatisfaction; confirm scope and success conditions before repeating the same handoff.',
    ]);
    expect(loadExecutionFeedbackStore().entries).toHaveLength(2);
    expect(validateExecutionFeedback(loadExecutionFeedbackStore())).toMatchObject({ valid: true });
  });

  it('parses the user-facing text fallback', () => {
    expect(
      parseExecutionFeedbackText('評価 use-case-schedule-read-agenda: 一部違う: 対象期間を確認して')
    ).toMatchObject({
      scenario_id: 'use-case-schedule-read-agenda',
      intent_id: 'schedule-read-agenda',
      outcome: 'partially_satisfied',
      correction: '対象期間を確認して',
    });
  });

  it('parses the English feedback prefix and rejects look-alikes', () => {
    expect(
      parseExecutionFeedbackText('feedback use-case-schedule-read-agenda: dissatisfied: wrong week')
    ).toMatchObject({
      scenario_id: 'use-case-schedule-read-agenda',
      outcome: 'dissatisfied',
      correction: 'wrong week',
    });
    expect(parseExecutionFeedbackText('Feedback use-case-a: satisfied')).toMatchObject({
      outcome: 'satisfied',
    });
    expect(parseExecutionFeedbackText('feedbacks use-case-a: satisfied')).toBeNull();
  });

  it('rejects an invalid existing feedback store instead of resetting it', () => {
    safeWriteFile(feedbackPath, '{"version":"1.0.0","entries":[{}]}\n');

    expect(() => loadExecutionFeedbackStore()).toThrow('Invalid catalog execution-feedback');
  });

  it('preserves the canonical tenant scope on feedback and its improvement candidate', () => {
    const scope = { tier: 'confidential' as const, tenant_slug: 'synthetic-feedback-a' };
    const feedback = recordExecutionFeedback({
      scenario_id: 'scope-preservation-synthetic',
      intent_id: 'scope-preservation-synthetic',
      outcome: 'dissatisfied',
      correction: 'Confirm the fictional deadline before the next run.',
      scope,
    });
    const result = materializeExecutionFeedbackCandidate({ feedback });
    if (result.candidate) createdCandidateIds.add(result.candidate.candidate_id);
    expect(feedback.scope).toEqual(scope);
    expect(result.candidate).toMatchObject({ tier: 'confidential', scope, status: 'proposed' });
  });

  it('does not merge tenant feedback, deeper scopes, or legacy unscoped feedback', () => {
    const a = { tier: 'confidential' as const, tenant_slug: 'synthetic-feedback-a' };
    const scopes = [
      undefined,
      a,
      { ...a, tenant_slug: 'synthetic-feedback-b' },
      { ...a, mission_id: 'MSN-SYNTHETIC-OTHER' },
    ];
    const candidates = scopes.map((scope, index) => {
      const { feedback, improvement: result } = submitExecutionFeedback(
        {
          scenario_id: 'shared-synthetic-scenario',
          intent_id: 'shared-synthetic-intent',
          outcome: 'dissatisfied',
          correction: 'Fictional correction ' + index,
          scope,
        },
        { procedureId: 'synthetic-fixture' }
      );
      expect(feedback.scope).toEqual(scope);
      if (result.candidate) createdCandidateIds.add(result.candidate.candidate_id);
      expect(result.summary.sample_count).toBe(1);
      expect(result.summary.common_corrections).toEqual(['Fictional correction ' + index]);
      // D8: legacy unscoped feedback is recorded, but its proposal is not captured.
      if (!scope) expect(result.not_captured).toMatch(/MEMORY_SCOPE_REQUIRED/);
      return result.candidate;
    });
    expect(candidates[0]).toBeNull();
    const scoped = candidates.slice(1).map((entry) => entry!);
    expect(new Set(scoped.map((entry) => entry.candidate_id)).size).toBe(3);
    expect(scoped.map((entry) => entry.scope)).toEqual(scopes.slice(1));
    expect(loadExecutionFeedbackStore().entries.every((entry) => !entry.scope)).toBe(true);
    expect(resolveExecutionFeedbackPath(a)).not.toBe(resolveExecutionFeedbackPath());
  });

  it('isolates owner-only scoped storage without reading or evicting legacy data', () => {
    const before = safeExistsSync(feedbackPath)
      ? safeReadFile(feedbackPath, { encoding: 'utf8' })
      : null;
    for (const owner_nhi of [
      'user:synthetic-a-' + randomUUID(),
      'user:synthetic-b-' + randomUUID(),
    ]) {
      const scope = { tier: 'personal' as const, owner_nhi };
      scopedRoots.add(executionFeedbackScopeRoot(scope));
      recordExecutionFeedback({
        scenario_id: 'owner-only',
        intent_id: 'owner-only',
        outcome: 'dissatisfied',
        scope,
      });
      expect(loadExecutionFeedbackStore(scope).entries).toHaveLength(1);
      expect(resolveExecutionFeedbackPath(scope)).toContain('/personal/shared/owners/');
    }
    expect(
      safeExistsSync(feedbackPath) ? safeReadFile(feedbackPath, { encoding: 'utf8' }) : null
    ).toEqual(before);
  });

  it('retains human feedback when the reply receipt window rolls over', () => {
    const scope = { tier: 'personal' as const, owner_nhi: 'user:' + randomUUID() };
    scopedRoots.add(executionFeedbackScopeRoot(scope));
    const input = {
      scope,
      scenario_id: 'fixture-chat',
      intent_id: 'human-rating',
      source: 'operator' as const,
      outcome: 'satisfied' as const,
    };
    const evaluation = recordExecutionFeedback(input);
    const entries = [
      ...Array.from({ length: 500 }, (_, index) => ({
        ...evaluation,
        feedback_id: index === 0 ? evaluation.feedback_id : randomUUID(),
        correlation_id: 'rating-' + index,
      })),
      ...Array.from({ length: 100 }, (_, index) => ({
        ...evaluation,
        feedback_id: randomUUID(),
        intent_id: CHANNEL_REPLY_RECEIPT_INTENT,
        correlation_id: 'reply-' + index,
      })),
    ];
    safeWriteFile(
      resolveExecutionFeedbackPath(scope),
      JSON.stringify({ version: '1.0.0', entries })
    );
    const latest = recordExecutionFeedback({
      ...input,
      intent_id: CHANNEL_REPLY_RECEIPT_INTENT,
      correlation_id: 'latest-reply',
    });
    const retained = loadExecutionFeedbackStore(scope).entries;
    expect(retained.filter((row) => row.intent_id === input.intent_id)).toHaveLength(500);
    expect(retained.filter((row) => row.intent_id === CHANNEL_REPLY_RECEIPT_INTENT)).toHaveLength(
      100
    );
    expect(retained.some((row) => row.feedback_id === evaluation.feedback_id)).toBe(true);
    expect(retained.some((row) => row.feedback_id === latest.feedback_id)).toBe(true);
    expect(retained.some((row) => row.correlation_id === 'reply-0')).toBe(false);
  });

  it('does not drop unknown scope restrictions before storage', () => {
    expect(() =>
      recordExecutionFeedback({
        scenario_id: 'unknown-scope',
        intent_id: 'unknown-scope',
        outcome: 'dissatisfied',
        scope: {
          tier: 'confidential',
          tenant_slug: 'synthetic-feedback-a',
          future_restriction: 'synthetic-owner-only',
        } as never,
      })
    ).toThrow(/SCOPE_UNSUPPORTED/);
  });

  it.each(['confidential', 'personal'] as const)(
    'retains confirmed and refuted %s lessons through production distillation',
    async (tier) => {
      const id = randomUUID();
      const scope =
        tier === 'personal'
          ? { tier, owner_nhi: 'user:memory-' + id }
          : { tier, tenant_slug: 'memory-' + id.slice(0, 8) };
      const charter = { dot_id: 'memory-' + id, scope } as DotCharter;
      const rootDir = 'active/shared/tmp/production-memory-' + id;
      scopedRoots.add(rootDir);
      scopedRoots.add(executionFeedbackScopeRoot(scope));
      if (tier === 'personal')
        scopedRoots.add(
          dirname(
            pathResolver.rootResolve(runtimeStatePath('memory.promotionQueue', scope).physicalPath)
          )
        );
      const ctx = { rootDir, now: () => new Date('2026-11-15T00:00:00Z') };
      dotUpdateMemoryTool.apply(
        charter,
        [
          { op: 'add_hypothesis', text: 'Synthetic confirmed lesson ' + id },
          { op: 'resolve_hypothesis', id: 'h-1', status: 'confirmed' },
        ],
        ctx
      );
      const first = await distillDotMemory(charter, ctx);
      expect(first?.candidate_id).toBeTruthy();
      const confirmed = loadMemoryPromotionCandidate(first!.candidate_id!, scope);
      expect(confirmed?.summary).toContain('Synthetic confirmed lesson ' + id);
      expect(confirmed?.scope).toEqual(scope);
      const nextCtx = { ...ctx, now: () => new Date('2026-11-22T00:00:00Z') };
      dotUpdateMemoryTool.apply(
        charter,
        [
          { op: 'add_hypothesis', text: 'Synthetic refuted lesson ' + id },
          { op: 'resolve_hypothesis', id: 'h-2', status: 'refuted' },
        ],
        nextCtx
      );
      const next = await distillDotMemory(charter, nextCtx);
      const refuted = loadMemoryPromotionCandidate(next!.candidate_id!, scope);
      expect(refuted?.summary).toContain('Synthetic refuted lesson ' + id);
      const frozen = String(
        safeReadFile(
          pathResolver.rootResolve(rootDir + '/' + dotStatePath(charter, DOT_MEMORY_DISTILL_FILE))
        )
      );
      expect(frozen).toContain('Synthetic confirmed lesson ' + id);
      expect(frozen).toContain('Synthetic refuted lesson ' + id);
      expect(
        loadExecutionFeedbackStore().entries.some(
          (entry) => entry.scenario_id === 'dot-memory:' + charter.dot_id
        )
      ).toBe(false);
      expect(
        loadMemoryPromotionCandidate(first!.candidate_id!, {
          ...scope,
          ...(tier === 'personal'
            ? { owner_nhi: 'user:foreign' }
            : { tenant_slug: 'foreign-memory' }),
        })
      ).toBeNull();
    }
  );

  it('rejects incomplete confidential scope before recording feedback', () => {
    expect(() =>
      recordExecutionFeedback({
        scenario_id: 'scope-invalid',
        intent_id: 'scope-invalid',
        outcome: 'dissatisfied',
        scope: { tier: 'confidential' },
      })
    ).toThrow(/tenant_slug/);
  });

  it('keeps organization feedback separate and aggregates source correlations without changing identity', () => {
    const scopes = ['org-a', 'org-b'].map((organization_id) => ({
      tier: 'confidential' as const,
      tenant_slug: 'synthetic-feedback-a',
      organization_id,
    }));
    const candidates = scopes.map((scope, index) => {
      scopedRoots.add(executionFeedbackScopeRoot(scope));
      const feedback = recordExecutionFeedback({
        scenario_id: 'use-case-scoped-provenance',
        intent_id: 'scoped-provenance',
        outcome: 'dissatisfied',
        correction: 'Check the original brief.',
        scope,
        correlation_id: 'execution-' + index,
      });
      return materializeExecutionFeedbackCandidate({ feedback }).candidate!;
    });
    expect(candidates[0].candidate_id).not.toBe(candidates[1].candidate_id);
    for (const [index, scope] of scopes.entries()) {
      expect(listExecutionFeedbackCandidates(scope).map((row) => row.candidate_id)).toEqual([
        candidates[index].candidate_id,
      ]);
      expect(candidates[index].scope).toEqual(scope);
    }
    const feedback = recordExecutionFeedback({
      scenario_id: 'use-case-scoped-provenance',
      intent_id: 'scoped-provenance',
      outcome: 'dissatisfied',
      correction: 'Check the original brief.',
      scope: scopes[0],
      correlation_id: 'execution-next',
    });
    const aggregated = materializeExecutionFeedbackCandidate({ feedback }).candidate!;
    expect(aggregated.candidate_id).toBe(candidates[0].candidate_id);
    expect(aggregated.evidence_refs).toEqual(
      expect.arrayContaining(['correlation:execution-0', 'correlation:execution-next'])
    );
    expect(aggregated.evidence_refs).not.toContain('correlation:execution-1');
    expect(aggregated.task_session_id).toBe('execution-0');
    expect(aggregated.metadata?.learning_link).toBeUndefined();
    expect(aggregated.status).toBe('proposed');
  });

  it('materializes a non-positive result as a reviewable procedure candidate', () => {
    const feedback = recordExecutionFeedback({
      scenario_id: 'use-case-browser-invoice',
      intent_id: 'browser-invoice',
      outcome: 'dissatisfied',
      correction: '送信前に内容を確認したい',
      source: 'operator',
      scope: { tier: 'confidential', tenant_slug: 'synthetic-feedback-a' },
    });
    const result = materializeExecutionFeedbackCandidate({
      feedback,
      procedureId: 'invoice.submit',
    });
    if (result.candidate) createdCandidateIds.add(result.candidate.candidate_id);

    expect(result.summary.improvement_status).toBe('candidate');
    expect(result.candidate?.status).toBe('proposed');
    expect(result.candidate?.target_kind).toBe('procedure');
    // D8: a queue row with origin, never a DistillCandidateRecord file.
    expect(
      safeExistsSync(
        pathResolver.shared(`runtime/distill-candidates/${result.candidate?.candidate_id}.json`)
      )
    ).toBe(false);
    expect(
      loadMemoryPromotionCandidate(result.candidate!.candidate_id, {
        tier: 'confidential',
        tenant_slug: 'synthetic-feedback-a',
      })
    ).toMatchObject({
      kind: 'execution_feedback',
      status: 'queued',
      origin: { record_kind: 'execution_feedback', decided_via: 'pnpm kyberion improvements' },
    });
    expect(result.candidate?.metadata).toMatchObject({
      improvement_kind: 'execution_feedback',
      procedure_id: 'invoice.submit',
      review_required: true,
    });
  });
});

describe('execution feedback reply pattern caching', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('compiles the reply pattern once per lexicon matcher', () => {
    resetIntentPhraseLexiconCache();
    const matcher = getIntentPhraseMatcher();
    const source = vi.spyOn(matcher, 'source');
    for (let i = 0; i < 5; i += 1) {
      expect(
        parseExecutionFeedbackText('feedback use-case-schedule-read-agenda: satisfied')?.outcome
      ).toBe('satisfied');
    }
    const compiledCalls = source.mock.calls.length;
    expect(compiledCalls).toBeGreaterThan(0);
    parseExecutionFeedbackText('評価 use-case-schedule-read-agenda: 満足');
    expect(source.mock.calls.length).toBe(compiledCalls);
  });
});
