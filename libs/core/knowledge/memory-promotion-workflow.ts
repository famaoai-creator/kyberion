import { recordScopedLearningPublicationConsumption } from './scoped-learning-approval.js';
import { withLock } from '../foundation/lock-utils.js';
import {
  createDistillCandidateRecord,
  loadDistillCandidateRecord,
  saveDistillCandidateRecord,
  type DistillCandidateRecord,
  updateDistillCandidateRecord,
} from './distill-candidate-registry.js';
import { getReasoningBackend } from '../reasoning/reasoning-backend.js';
import {
  buildScopedIndex,
  queryKnowledgeHybrid,
  type KnowledgeHint,
  type KnowledgeScope,
} from './knowledge-index.js';
import { parseStructuredJson } from '../reasoning/structured-reasoning.js';
import { z } from 'zod';
import {
  loadMemoryPromotionCandidate,
  listMemoryPromotionCandidates,
  type MemoryCandidate,
  type MemoryWriteCapability,
  assertQueueWriteCapability,
  updateMemoryPromotionCandidateStatus,
  isPublicMemoryEvidencePath,
} from './memory-promotion-queue.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { nowIso } from '../foundation/time.js';
import { assertScopedLearningApproval } from './scoped-learning-approval-verification.js';
import {
  isScopedLearningCandidate,
  approvedLearningPayloadDigest,
} from './scoped-learning-domain.js';
import {
  inspectScopedLearningPublication,
  verifyScopedLearningPublication,
} from './scoped-learning-publication.js';
import type { MemoryScopeEnvelope } from './memory-scope.js';
import { normalizeMemoryFact } from './memory-notebook.js';
import {
  savePromotedMemoryRecord,
  NotMeaningfulPromotionCandidateError,
} from './promoted-memory.js';
import { logger } from '../core.js';
import { reviewMemoryPromotionCandidate } from './memory-promotion-review.js';
import { assertReusableLearningBinding } from './reusable-learning-binding.js';
import { laneApprovesWithoutSteward } from './promotion-lanes.js';
import { resolvePromotionTargetRoot } from './memory-promotion-git.js';
import { assessMissionMemoryCandidate } from '../mission/mission-assessment.js';
import { listInboxEntries } from '../task/deliverable-inbox.js';
import { evaluateBackgroundReviewText } from '../workforce/background-review-policy.js';
import {
  checkProviderEgress,
  providerIdForReasoningIdentifier,
} from '../provider/provider-egress-gate.js';
import { sha256Hex } from '../foundation/hash.js';

type PromotedMemoryExecutionRole = 'mission_controller' | 'chronos_gateway';

const PromotionContradictionAssessmentSchema = z.object({
  verdict: z.enum(['yes', 'no', 'unrelated']),
  reason: z.string().min(1),
});

export interface PromotionKnowledgeMatch {
  topic: string;
  hint: string;
  source: string;
  confidence: number;
  tier?: KnowledgeHint['tier'];
  tags?: string[];
}

export interface PromotionContradictionAssessment {
  verdict: 'yes' | 'no' | 'unrelated';
  reason: string;
}

export interface PromotionReview {
  reviewed_at: string;
  backend: string;
  similar_knowledge: PromotionKnowledgeMatch[];
  contradiction?: PromotionContradictionAssessment;
}

export interface PersonalAutopromoteSummary {
  enabled: boolean;
  considered: number;
  promoted: string[];
  skipped: Array<{ candidate_id: string; reason: string }>;
}

function promotionKnowledgeScope(candidate: MemoryCandidate): KnowledgeScope {
  if (candidate.scope?.tenant_slug) {
    return {
      tiers: ['public', 'product', 'confidential'],
      customerId: candidate.scope.tenant_slug,
      scopeContext: candidate.scope,
    };
  }
  // Legacy/unscoped candidates may compare only against public/product. They
  // must never trigger the former all-confidential scan.
  return { tiers: ['public', 'product'] };
}

function mapKnowledgeMatch(hint: KnowledgeHint): PromotionKnowledgeMatch {
  return {
    topic: hint.topic,
    hint: hint.hint,
    source: hint.source,
    confidence: hint.confidence,
    tier: hint.tier,
    tags: hint.tags,
  };
}

function formatKnowledgeMatch(match: PromotionKnowledgeMatch, index: number): string {
  const tags = match.tags && match.tags.length > 0 ? ` tags=${match.tags.join(', ')}` : '';
  const tier = match.tier ? ` tier=${match.tier}` : '';
  return `${index + 1}. ${match.topic} (${match.source}) confidence=${match.confidence.toFixed(2)}${tier}${tags}`;
}

async function inspectPromotionReview(candidate: MemoryCandidate): Promise<PromotionReview> {
  const reviewedAt = nowIso();
  // Scoped publication is a deterministic, human-reviewed lane. Do not hydrate a
  // broader semantic index or send other project content to a model here.
  if (isScopedLearningCandidate(candidate))
    return {
      reviewed_at: reviewedAt,
      backend: 'deterministic-scoped-review',
      similar_knowledge: [],
    };
  try {
    const index = await buildScopedIndex(promotionKnowledgeScope(candidate));
    const similar = await queryKnowledgeHybrid(index, candidate.summary, {
      maxResults: 3,
      ...(candidate.scope ? { scopeContext: candidate.scope } : {}),
    });
    const similarKnowledge = similar.map(mapKnowledgeMatch);
    const backend = getReasoningBackend();
    let contradiction: PromotionContradictionAssessment | undefined;

    for (const [idx, match] of similarKnowledge.entries()) {
      logger.info(
        `[memory-promotion] similar knowledge ${idx + 1}/${similarKnowledge.length}: ${formatKnowledgeMatch(match, idx)}`
      );
    }

    if (backend.name !== 'stub' && similarKnowledge.length > 0) {
      const provider = providerIdForReasoningIdentifier(backend.name);
      if (candidate.sensitivity_tier !== 'public' && provider) {
        const egress = checkProviderEgress({
          provider,
          dataTier: candidate.sensitivity_tier,
          ...(candidate.scope?.tenant_slug ? { tenant_slug: candidate.scope.tenant_slug } : {}),
        });
        if (!egress.allowed) {
          logger.warn(
            `[memory-promotion] contradiction prompt withheld for ${candidate.candidate_id}: ${egress.reason}`
          );
          return {
            reviewed_at: reviewedAt,
            backend: backend.name,
            similar_knowledge: similarKnowledge,
          };
        }
      }
      const topMatch = similarKnowledge[0];
      const prompt = [
        'Assess whether the proposed memory candidate conflicts with the existing knowledge item.',
        'Return exactly one JSON object with keys: verdict, reason.',
        'verdict must be one of: yes, no, unrelated.',
        'Use yes only if the candidate and the knowledge item materially contradict.',
        'Use no if they are compatible or complementary.',
        'Use unrelated if they are not about the same factual claim.',
        '',
        `Candidate summary: ${candidate.summary}`,
        `Candidate source_ref: ${candidate.source_ref}`,
        '',
        'Existing knowledge item:',
        JSON.stringify(topMatch, null, 2),
      ].join('\n');
      try {
        const raw = await backend.prompt(prompt);
        const parsed = parseStructuredJson(raw, 'memory-promotion contradiction assessment');
        const validated = PromotionContradictionAssessmentSchema.safeParse(parsed);
        if (validated.success) {
          contradiction = validated.data;
          if (contradiction.verdict === 'yes') {
            logger.warn(
              `[memory-promotion] contradiction suspected for ${candidate.candidate_id}: ${contradiction.reason}`
            );
          } else {
            logger.info(
              `[memory-promotion] contradiction check for ${candidate.candidate_id}: ${contradiction.verdict} — ${contradiction.reason}`
            );
          }
        } else {
          logger.warn(
            `[memory-promotion] contradiction assessment returned invalid JSON for ${candidate.candidate_id}: ${validated.error.message}`
          );
        }
      } catch (err: any) {
        logger.warn(
          `[memory-promotion] contradiction assessment failed for ${candidate.candidate_id}: ${err?.message || err}`
        );
      }
    }

    return {
      reviewed_at: reviewedAt,
      backend: backend.name,
      similar_knowledge: similarKnowledge,
      ...(contradiction ? { contradiction } : {}),
    };
  } catch (err: any) {
    logger.warn(
      `[memory-promotion] knowledge review skipped for ${candidate.candidate_id}: ${err?.message || err}`
    );
    return defaultPromotionReview();
  }
}

function mapMemoryKindToDistillTarget(
  kind: MemoryCandidate['proposed_memory_kind']
): DistillCandidateRecord['target_kind'] {
  switch (kind) {
    case 'sop':
      return 'sop_candidate';
    case 'template':
      return 'report_template';
    case 'heuristic':
      return 'knowledge_hint';
    case 'risk_rule':
      return 'pattern';
    case 'clarification_prompt':
      return 'knowledge_hint';
  }
}

function normalizeTier(tier: MemoryCandidate['sensitivity_tier']): DistillCandidateRecord['tier'] {
  if (tier === 'personal' || tier === 'public') return tier;
  return 'confidential';
}

function parseSourceRef(sourceRef: string): {
  missionId?: string;
  taskSessionId?: string;
  artifactIds?: string[];
  deliverableId?: string;
} {
  const trimmed = String(sourceRef || '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('mission:')) {
    return { missionId: trimmed.replace(/^mission:/u, '').trim() || undefined };
  }
  if (trimmed.startsWith('task_session:')) {
    return { taskSessionId: trimmed.replace(/^task_session:/u, '').trim() || undefined };
  }
  if (trimmed.startsWith('artifact:')) {
    const artifactId = trimmed.replace(/^artifact:/u, '').trim();
    return artifactId ? { artifactIds: [artifactId] } : {};
  }
  if (trimmed.startsWith('deliverable:')) {
    const deliverableId = trimmed.replace(/^deliverable:/u, '').trim();
    return deliverableId ? { deliverableId } : {};
  }
  if (trimmed.startsWith('heuristic:')) {
    return {};
  }
  return {};
}

function assertDeliverablePromotionReady(candidate: MemoryCandidate): void {
  const source = parseSourceRef(candidate.source_ref);
  if (!source.deliverableId) return;
  const entry = listInboxEntries({ query: source.deliverableId, limit: 10 }).find(
    (item) => item.entry_id === source.deliverableId
  );
  if (!entry?.acceptance_receipt || !entry.delivery_receipt) {
    throw new Error(
      `Memory promotion candidate ${candidate.candidate_id} requires a human acceptance and delivery receipt for ${source.deliverableId}.`
    );
  }
  if (entry.acceptance_receipt.artifact_digest !== entry.delivery_receipt.artifact_digest) {
    throw new Error(
      `Memory promotion candidate ${candidate.candidate_id} references a deliverable with mismatched artifact receipts.`
    );
  }
}

function toDistillSourceType(
  sourceType: MemoryCandidate['source_type']
): DistillCandidateRecord['source_type'] {
  if (sourceType === 'mission') return 'mission';
  if (sourceType === 'task_session') return 'task_session';
  return 'artifact';
}

const CURATED_FRONTMATTER_TAGS_PATTERN = /^tags:\s*\[([^\]]*)\]/m;

function deriveHintTriggerPhrases(candidate: MemoryCandidate, curatedContent: string): string[] {
  const phrases = new Set<string>();
  const title = candidate.curation?.title?.trim();
  if (title) phrases.add(title);
  const tagBlock = CURATED_FRONTMATTER_TAGS_PATTERN.exec(curatedContent)?.[1];
  for (const raw of (tagBlock || '').split(',')) {
    const tag = raw.trim().replace(/^["']+|["']+$/g, '');
    if (tag) phrases.add(tag);
  }
  if (phrases.size === 0 && candidate.summary.trim()) phrases.add(candidate.summary.trim());
  return [...phrases];
}

function buildPromotionMetadata(candidate: MemoryCandidate): Record<string, unknown> {
  const curatedContent = candidate.curation?.content || candidate.summary;
  const base = {
    knowledge_domain: candidate.knowledge_domain || 'organization',
    ...(candidate.learning_approval
      ? { approved_payload_digest: candidate.learning_approval.payload_digest }
      : {}),
    ...(candidate.knowledge_domain === 'personal' && candidate.scope?.owner_nhi
      ? { personal_owner_nhi: candidate.scope.owner_nhi }
      : {}),
    memory_candidate_source_ref: candidate.source_ref,
    memory_candidate_kind: candidate.proposed_memory_kind,
    memory_ratification_required: candidate.ratification_required,
    // Preserve the distill-time evidence basis on the runtime
    // DistillCandidateRecord (active/shared/runtime/distill-candidates/) so the
    // candidate record keeps its cue/lesson/evidence/confidence after the queue
    // row is done with it. The durable promoted .md/.json artifact is built
    // from a fixed field whitelist in promoted-memory.ts and does not carry the
    // structured lesson — the durable link is evidence_refs -> distillation.md.
    ...(candidate.distill_experience ? { distill_experience: candidate.distill_experience } : {}),
    ...(candidate.distill_experience_declined !== undefined
      ? { distill_experience_declined: candidate.distill_experience_declined }
      : {}),
  };
  switch (candidate.proposed_memory_kind) {
    case 'sop':
      return {
        ...base,
        procedure_steps: [curatedContent],
      };
    case 'template':
      return {
        ...base,
        template_sections: [curatedContent],
      };
    case 'risk_rule':
      return {
        ...base,
        applicability: [candidate.source_type, candidate.source_ref],
        expected_outcome: curatedContent,
      };
    case 'heuristic':
    case 'clarification_prompt':
      return {
        ...base,
        hint_scope: candidate.source_type,
        hint_triggers: deriveHintTriggerPhrases(candidate, curatedContent),
        ...(curatedContent !== candidate.summary ? { hint_content: curatedContent } : {}),
      };
  }
}

function buildDistillCandidateFromMemoryCandidate(
  candidate: MemoryCandidate
): DistillCandidateRecord {
  const summary = normalizeMemoryFact(
    candidate.curation?.summary || candidate.summary,
    Date.parse(candidate.queued_at) || Date.now()
  );
  const sourceRefParts = parseSourceRef(candidate.source_ref);
  return createDistillCandidateRecord({
    candidate_id: candidate.candidate_id,
    source_type: toDistillSourceType(candidate.source_type),
    tier: normalizeTier(candidate.sensitivity_tier),
    mission_id: sourceRefParts.missionId,
    task_session_id: sourceRefParts.taskSessionId,
    artifact_ids: sourceRefParts.artifactIds,
    title:
      candidate.curation?.title ||
      summary.slice(0, 80) ||
      `Memory candidate ${candidate.candidate_id}`,
    summary,
    status: 'proposed',
    target_kind: mapMemoryKindToDistillTarget(candidate.proposed_memory_kind),
    evidence_refs: candidate.curation?.evidence_refs || candidate.evidence_refs,
    ...(candidate.scope ? { scope: candidate.scope } : {}),
    metadata: buildPromotionMetadata(candidate),
  });
}

function defaultPromotionReview(): PromotionReview {
  return {
    reviewed_at: nowIso(),
    backend: getReasoningBackend().name,
    similar_knowledge: [],
  };
}

function resolveAutopromoteMode(): 'personal' | null {
  return String(getRegisteredEnvText('KYBERION_MEMORY_AUTOPROMOTE') || '')
    .trim()
    .toLowerCase() === 'personal'
    ? 'personal'
    : null;
}

function shouldConsiderPersonalAutopromote(candidate: MemoryCandidate): boolean {
  return (
    candidate.sensitivity_tier === 'personal' &&
    // D8: facade-owned rows (organization learning, process improvement) decide elsewhere.
    !candidate.origin &&
    candidate.status !== 'promoted' &&
    candidate.status !== 'rejected'
  );
}

function assessPersonalAutopromoteEligibility(candidate: MemoryCandidate) {
  if (candidate.source_type !== 'mission') {
    return {
      eligible: false,
      reason: 'Personal autopromote only considers mission-sourced candidates.',
    };
  }
  const missionId = parseSourceRef(candidate.source_ref).missionId || '';
  return assessMissionMemoryCandidate({
    missionId,
    missionType: candidate.proposed_memory_kind,
    summary: candidate.summary,
    evidenceCount: candidate.evidence_refs.length,
    tier: candidate.sensitivity_tier,
  });
}

export async function promotePersonalMemoryCandidates(
  input: {
    executionRole?: PromotedMemoryExecutionRole;
    ratificationNote?: string;
    dryRun?: boolean;
  } = {}
): Promise<PersonalAutopromoteSummary> {
  if (resolveAutopromoteMode() !== 'personal') {
    return { enabled: false, considered: 0, promoted: [], skipped: [] };
  }

  const candidates = listMemoryPromotionCandidates().filter(shouldConsiderPersonalAutopromote);
  const promoted: string[] = [];
  const skipped: Array<{ candidate_id: string; reason: string }> = [];

  for (const candidate of candidates) {
    const policy = evaluateBackgroundReviewText(candidate.summary);
    if (!policy.allowed) {
      const reason = policy.reason || 'Background review policy rejected the candidate.';
      updateMemoryPromotionCandidateStatus({
        candidateId: candidate.candidate_id,
        status: 'rejected',
        ratificationNote: `Background review policy: ${reason}`,
        ...(candidate.scope ? { scope: candidate.scope } : {}),
      });
      skipped.push({ candidate_id: candidate.candidate_id, reason });
      continue;
    }
    const eligibility = assessPersonalAutopromoteEligibility(candidate);
    if (!eligibility.eligible) {
      skipped.push({ candidate_id: candidate.candidate_id, reason: eligibility.reason });
      continue;
    }

    const review = await inspectPromotionReview(candidate);
    if (review.contradiction?.verdict === 'yes') {
      skipped.push({
        candidate_id: candidate.candidate_id,
        reason: `Contradiction warning: ${review.contradiction.reason}`,
      });
      continue;
    }

    if (input.dryRun) {
      promoted.push(candidate.candidate_id);
      continue;
    }

    const result = await promoteMemoryCandidateToKnowledge({
      candidateId: candidate.candidate_id,
      executionRole: input.executionRole || 'mission_controller',
      ratificationNote: input.ratificationNote || 'Autopromoted personal memory candidate.',
    });
    promoted.push(result.candidate.candidate_id);
  }

  return {
    enabled: true,
    considered: candidates.length,
    promoted,
    skipped,
  };
}

/** Serialize complete scoped publication attempts, without nesting primitive publication locks. */
export async function promoteMemoryCandidateToKnowledge(
  input: Parameters<typeof promoteMemoryCandidateToKnowledgeUnlocked>[0]
): ReturnType<typeof promoteMemoryCandidateToKnowledgeUnlocked> {
  const candidate = loadMemoryPromotionCandidate(input.candidateId, input.scope);
  if (candidate && isScopedLearningCandidate(candidate))
    return withLock('scoped-learning-workflow:' + sha256Hex(input.candidateId), () =>
      promoteMemoryCandidateToKnowledgeUnlocked(input)
    );
  return promoteMemoryCandidateToKnowledgeUnlocked(input);
}

async function promoteMemoryCandidateToKnowledgeUnlocked(input: {
  candidateId: string;
  expectedPayloadDigest?: string;
  executionRole?: PromotedMemoryExecutionRole;
  ratificationNote?: string;
  supersedes?: string;
  scope?: MemoryScopeEnvelope;
  /** KL-05: write the promoted record into this same-repository worktree. */
  targetRoot?: string;
  /** W3: capability token threaded to the governed queue writes (asserted only when required). */
  capability?: MemoryWriteCapability;
}): Promise<{
  candidate: MemoryCandidate;
  promotedRef: string;
  review: PromotionReview;
  targetRoot?: string;
}> {
  const candidateId = String(input.candidateId || '').trim();
  if (!candidateId) throw new Error('candidateId is required.');
  const candidate = loadMemoryPromotionCandidate(candidateId, input.scope);
  if (!candidate) throw new Error(`Memory promotion candidate not found: ${candidateId}`);
  // D8: one promotion path per learning — a row whose decision belongs to
  // another facade is never promoted (or self-ratified) here.
  if (candidate.origin) {
    throw new Error(
      `[MEMORY_PROMOTION_OWNED] ${candidateId} is a ${candidate.origin.record_kind} decided by its own facade | next: ${
        candidate.origin.decided_via ||
        (candidate.origin.record_kind === 'organization_learning'
          ? 'pnpm organization learning transition'
          : 'pnpm mission improvements --approve|--apply')
      } ${candidate.origin.record_id}`
    );
  }
  assertReusableLearningBinding(candidate);
  // W3: fail closed before any durable publication — the per-row queue gate
  // below re-asserts at commit, but the capability must be proven before
  // the distill record and promoted knowledge are written.
  assertQueueWriteCapability(input.capability, candidate);
  if (
    input.expectedPayloadDigest !== undefined &&
    input.expectedPayloadDigest !== approvedLearningPayloadDigest(candidate)
  )
    throw new Error('[LEARNING_STALE_PAYLOAD] Candidate changed; reload before publishing');
  const domain = candidate.knowledge_domain || 'organization';
  const scopedLearning = isScopedLearningCandidate(candidate);
  if (scopedLearning) {
    assertScopedLearningApproval(candidate);
    if (input.supersedes)
      throw new Error(
        '[LEARNING_SCOPE_UNSUPPORTED] Superseding another publication requires a separately approved effect'
      );
  }
  if (domain === 'unclassified')
    throw new Error(
      `Memory promotion candidate ${candidateId} requires an explicit knowledge domain classification.`
    );
  if (
    domain === 'product' &&
    (candidate.sensitivity_tier !== 'public' ||
      candidate.scope ||
      candidate.evidence_refs.some((ref) => !isPublicMemoryEvidencePath(ref)))
  )
    throw new Error(
      'Product knowledge promotion requires public, unscoped records with evidence under knowledge/public or active/missions/public.'
    );
  if (
    domain === 'personal' &&
    (candidate.sensitivity_tier !== 'personal' || !candidate.scope?.owner_nhi?.trim())
  ) {
    throw new Error(
      'Personal knowledge promotion requires personal tier and an explicit owner_nhi.'
    );
  }
  if (candidate.status === 'rejected') {
    throw new Error(
      `Memory promotion candidate ${candidateId} is rejected and cannot be promoted.`
    );
  }
  if (input.targetRoot?.trim() && candidate.status !== 'promoted') {
    // Fail before any distill/queue side effect; savePromotedMemoryRecord
    // re-validates at the write boundary.
    const target = resolvePromotionTargetRoot(input.targetRoot.trim());
    if (!target.sameAsCurrent && domain !== 'product') {
      throw new Error(
        `[PROMOTION_TARGET_ROOT] --target-root only supports product-domain knowledge — candidate ${candidateId} is ${domain} | next: promote without --target-root`
      );
    }
    if (!target.sameAsCurrent && candidate.approval_channel !== 'pr_review') {
      throw new Error(
        `[PROMOTION_TARGET_ROOT] --target-root requires approval_channel=pr_review — candidate ${candidateId} is ${candidate.approval_channel || 'steward'}; a record written into another worktree is only ratified by its PR reaching origin/main | next: re-approve with \`mission_controller memory-approve ${candidateId} --approval-channel pr_review\`, or promote without --target-root`
      );
    }
  }
  if (candidate.status === 'promoted') {
    if (scopedLearning && !verifyScopedLearningPublication(candidate))
      throw new Error('[LEARNING_PUBLICATION_INVALID] Stored publication proof no longer verifies');
    const storedReview = loadDistillCandidateRecord(candidateId, candidate.scope)?.metadata
      ?.promotion_review;
    return {
      candidate,
      promotedRef: candidate.promoted_ref || '',
      review:
        storedReview && typeof storedReview === 'object'
          ? (storedReview as PromotionReview)
          : defaultPromotionReview(),
    };
  }
  const policyText = candidate.curation
    ? `${candidate.curation.title}\n${candidate.curation.summary}\n${candidate.curation.content}`
    : candidate.summary;
  const policy = evaluateBackgroundReviewText(policyText);
  if (!policy.allowed) {
    const reason = policy.reason || 'Background review policy rejected the candidate.';
    updateMemoryPromotionCandidateStatus({
      candidateId: candidate.candidate_id,
      status: 'rejected',
      ratificationNote: `Background review policy: ${reason}`,
      ...(candidate.scope ? { scope: candidate.scope } : {}),
      ...(input.capability ? { capability: input.capability } : {}),
    });
    throw new Error(
      `[POLICY_VIOLATION] Memory promotion suppressed for ${candidate.candidate_id}: ${reason}`
    );
  }
  if (candidate.ratification_required && candidate.status !== 'approved') {
    // Lane-aware self-ratification: auto/evidence_gated lanes approve without
    // a steward — the status flip IS the audit trail. Sensitive scopes and
    // pr_review candidates keep blocking here.
    const review = reviewMemoryPromotionCandidate(candidateId, candidate.scope)[0];
    const lane = laneApprovesWithoutSteward(candidate, review?.physical_record_count ?? 1);
    if (!lane.approves) {
      throw new Error(
        `Memory promotion candidate ${candidateId} requires ratification before promotion (lane: ${lane.lane}${lane.reason ? `, ${lane.reason}` : ''}).`
      );
    }
    updateMemoryPromotionCandidateStatus({
      candidateId,
      status: 'approved',
      ratificationNote: `lane:${lane.lane}${lane.reason ? ` (${lane.reason})` : ''} — self-ratified by promotion-lanes policy`,
      laneSelfRatification: lane.lane,
      ...(candidate.scope ? { scope: candidate.scope } : {}),
      ...(input.capability ? { capability: input.capability } : {}),
    });
    (candidate as { status: string }).status = 'approved';
  }
  if ((candidate.evidence_refs || []).length === 0) {
    throw new Error(
      `Memory promotion candidate ${candidateId} requires evidence_refs for promotion.`
    );
  }
  assertDeliverablePromotionReady(candidate);

  const review = await inspectPromotionReview(candidate);
  const baseDistillCandidate = buildDistillCandidateFromMemoryCandidate(candidate);
  const distillCandidate = {
    ...baseDistillCandidate,
    metadata: {
      ...baseDistillCandidate.metadata,
      ...(typeof input.supersedes === 'string' && input.supersedes.trim()
        ? { supersedes: input.supersedes.trim() }
        : {}),
      promotion_review: review,
    },
  };
  saveDistillCandidateRecord(distillCandidate);
  let promoted;
  try {
    promoted = savePromotedMemoryRecord(distillCandidate, {
      executionRole: input.executionRole || 'mission_controller',
      ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      ...(candidate.approval_channel ? { approvalChannel: candidate.approval_channel } : {}),
    });
  } catch (err) {
    // The candidate failed the value threshold (e.g. test track, generic title,
    // missing metadata). Mark it rejected rather than promoted so the queue
    // does not silently accumulate fallback-shaped records under
    // knowledge/.../generated/.
    if (err instanceof NotMeaningfulPromotionCandidateError) {
      logger.info(
        `[memory-promotion] Skipped promotion of ${distillCandidate.candidate_id}: ${err.reason}`
      );
      // Distill candidate has no 'rejected' status — use 'archived' to mark
      // that it is no longer in the promotion pipeline.
      updateDistillCandidateRecord(
        distillCandidate.candidate_id,
        {
          status: 'archived',
          promoted_ref: '',
        },
        candidate.scope
      );
      updateMemoryPromotionCandidateStatus({
        candidateId: distillCandidate.candidate_id,
        status: 'rejected',
        ratificationNote: `Promotion suppressed: ${err.reason}`,
        promotedRef: '',
        ...(candidate.scope ? { scope: candidate.scope } : {}),
        ...(input.capability ? { capability: input.capability } : {}),
      });
      const rejected = loadMemoryPromotionCandidate(candidateId, candidate.scope);
      if (!rejected) throw new Error(`Rejected candidate disappeared from queue: ${candidateId}`);
      return { candidate: rejected, promotedRef: '', review };
    }
    throw err;
  }
  const publication = scopedLearning
    ? inspectScopedLearningPublication({ ...candidate, promoted_ref: promoted.logicalPath })
    : undefined;
  if (publication) recordScopedLearningPublicationConsumption(candidate, publication);
  updateDistillCandidateRecord(
    distillCandidate.candidate_id,
    {
      status: 'promoted',
      promoted_ref: promoted.logicalPath,
    },
    candidate.scope
  );
  updateMemoryPromotionCandidateStatus({
    candidateId: distillCandidate.candidate_id,
    status: 'promoted',
    ratificationNote: input.ratificationNote || 'Promoted to governed knowledge.',
    promotedRef: promoted.logicalPath,
    ...(publication ? { learningPublication: publication } : {}),
    ...(candidate.scope ? { scope: candidate.scope } : {}),
    ...(input.capability ? { capability: input.capability } : {}),
  });
  const updated = loadMemoryPromotionCandidate(candidateId, candidate.scope);
  if (!updated) throw new Error(`Promoted candidate disappeared from queue: ${candidateId}`);
  return {
    candidate: updated,
    promotedRef: promoted.logicalPath,
    review,
    ...(promoted.targetRoot ? { targetRoot: promoted.targetRoot } : {}),
  };
}
