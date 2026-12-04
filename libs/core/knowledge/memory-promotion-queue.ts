import { withLockSync } from '../foundation/lock-utils.js';
import { appendJsonLine, readJsonLines } from '../foundation/json.js';
import type { ValidateFunction } from 'ajv';
import { getRegisteredEnvBool, getRegisteredEnvText, isVitestProcess } from '../foundation/env.js';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { compileSchema } from '../foundation/ajv.js';
import { nowIso } from '../foundation/time.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
  safeStat,
  safeWriteFile,
} from '../secure-io.js';
import { assessMissionMemoryCandidate } from '../mission/mission-assessment.js';
import { normalizeMemoryFact } from './memory-notebook.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from './memory-scope.js';
import { credentialBindingReadiness } from '../foundation/credential-binding.js';
import { scopeContextKey } from '../scope-context.js';
import { auditChain } from '../governance/audit-chain.js';
import { runtimeStatePath } from '../foundation/runtime-state-roots.js';
import {
  verifyScopedLearningApprovalRef,
  assertScopedLearningReviewUnchanged,
} from './scoped-learning-approval-verifier.js';
import {
  approvedLearningPayloadDigest,
  assertScopedLearningScope,
  isScopedLearningCandidate,
  type ScopedLearningApproval,
  type ScopedLearningPublicationIdentity,
} from './scoped-learning-domain.js';
import { assertMemoryWriteCapability } from './memory-capability-token.js';
import { resolvePromotionLane, type PromotionLane } from './promotion-lanes.js';
import type { HumanDecidedBy } from '../mission/mission-types.js';
import { sha256Hex } from '../foundation/hash.js';
import { detectAgentExecutionContext } from '../agent/agent-execution-context.js';
import { normalizeApprovalPrincipalId } from '../governance/approval-principal-id.js';
import { createLogger } from '../logger.js';
import {
  verifyLearningHumanApprovalRef,
  type LearningHumanApproval,
} from './learning-human-approval-verifier.js';

const logger = createLogger('memory-promotion-queue');

export type MemoryCandidateSourceType =
  'mission' | 'task_session' | 'artifact' | 'incident' | 'authored';
export type MemoryCandidateKind =
  'sop' | 'template' | 'heuristic' | 'risk_rule' | 'clarification_prompt' | 'archive_advisory';
/**
 * D8: what a captured learning is. `MemoryCandidate` is the one candidate
 * type for every learning (mission distill, organization learning, process
 * improvement, execution feedback, heuristics, hints); `kind` says which, and
 * `proposed_memory_kind` stays the knowledge format it would be promoted to.
 */
export type MemoryLearningKind =
  | 'lesson'
  | 'heuristic'
  | 'process_improvement'
  | 'hint'
  | 'execution_feedback'
  | 'organization_learning'
  | 'advisory'
  | 'asset_promotion';
export const MEMORY_LEARNING_KINDS: readonly MemoryLearningKind[] = [
  'lesson',
  'heuristic',
  'process_improvement',
  'hint',
  'execution_feedback',
  'organization_learning',
  'advisory',
  'asset_promotion',
];
export type { PromotionLane } from './promotion-lanes.js';
/** D7: sensitivity tier is single-sourced from the scope envelope (MemoryScopeEnvelope['tier']). */
export type MemoryCandidateTier = MemoryScopeEnvelope['tier'];
export type MemoryCandidateStatus = 'queued' | 'approved' | 'rejected' | 'promoted';
/**
 * D7: knowledge ownership is distinct from sensitivity_tier and has no scope-envelope
 * axis, so this queue-side declaration remains the canonical vocabulary (consumers
 * reference MemoryCandidate['knowledge_domain'] rather than re-declaring it).
 */
export type MemoryKnowledgeDomain = 'product' | 'organization' | 'personal' | 'unclassified';
/**
 * D7: tagged evidence reference. Persisted queue rows keep the legacy canonical
 * string form (`artifact:<id>` | knowledge path); use parse/formatMemoryEvidenceRef
 * to convert. memory-candidate.schema.json accepts both forms.
 */
export type MemoryEvidenceRef =
  { kind: 'artifact_id'; artifact_id: string } | { kind: 'knowledge_path'; knowledge_path: string };
/** Input form accepted wherever evidence refs are supplied (legacy strings preserved verbatim). */
export type MemoryEvidenceRefInput = string | MemoryEvidenceRef;
/**
 * D7: brokered promotion grant. The scope envelope stays authoritative for the
 * source tenant (see getMemoryPromotionSourceTenant); the grant records the
 * redaction decision and approver for the audit trail.
 */
export interface MemoryPromotionGrant {
  source_tenant_slug: string;
  target_tier: MemoryCandidateTier;
  redacted: boolean;
  approved_by?: string;
  approved_at?: string;
}
/**
 * KL-04: who ratifies an approved candidate. `steward` (default) ratifies at
 * approval time; `pr_review` defers ratification to the merge of the PR that
 * carries the promoted record, confirmed at mission finish against origin/main.
 */
export type MemoryApprovalChannel = 'steward' | 'pr_review';
export const MEMORY_APPROVAL_CHANNELS: readonly MemoryApprovalChannel[] = ['steward', 'pr_review'];

/**
 * The transferable-lesson record emitted by mission distillation
 * (harness2 experience contract: cue/lesson/evidence/confidence). Present on a
 * candidate only when the distiller produced a complete evidence-backed lesson.
 */
export interface MemoryDistillExperience {
  cue: string;
  lesson: string;
  evidence: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface MemoryCandidate {
  candidate_id: string;
  /**
   * D8: what this learning is. Written at capture; legacy rows are migrated
   * on load (`migrateLegacyMemoryCandidate`), so every row the queue returns
   * carries it.
   */
  kind?: MemoryLearningKind;
  /** D8: the promotion lane resolved at capture (same guarantee as `kind`). */
  lane?: PromotionLane;
  source_type: MemoryCandidateSourceType;
  source_ref: string;
  /** Knowledge ownership, distinct from sensitivity_tier. Legacy records omit this and retain organization routing. */
  knowledge_domain?: MemoryKnowledgeDomain;
  proposed_memory_kind: MemoryCandidateKind;
  summary: string;
  /** Human-curated durable knowledge payload; mission candidates cannot be approved without it. */
  curation?: { title: string; summary: string; content: string; evidence_refs: string[] };
  evidence_refs: string[];
  sensitivity_tier: MemoryCandidateTier;
  ratification_required: boolean;
  status: MemoryCandidateStatus;
  queued_at: string;
  content_hash?: string;
  occurrences?: number;
  last_seen?: string;
  ratified_at?: string;
  /** KL-04: origin/main commit that contained the promoted record (pr_review channel). */
  ratified_commit?: string;
  /** KL-04: ref the ratification was checked against, e.g. `origin/main`. */
  ratification_target?: string;
  /** KL-04: ratification channel chosen at approval; absent means `steward`. */
  approval_channel?: MemoryApprovalChannel;
  ratification_note?: string;
  /** FD-10 wave 1b: the human member who approved/rejected this candidate. */
  decided_by?: HumanDecidedBy;
  /**
   * Separation of duties: the runtime agent that captured this candidate.
   * Absent on legacy rows and when no agent identity was resolvable (an
   * interactive operator); such rows keep the pre-existing approval behavior.
   */
  proposed_by?: MemoryCandidateProposer;
  /**
   * The runtime actor that moved the candidate to `approved`
   * (`agent:<id>` / NHI id, or `policy:promotion-lane:<lane>` for a lane
   * self-ratification). Absent when no agent identity was resolvable.
   */
  approved_by_actor?: string;
  /**
   * Authenticated human approval (`--approval-ref`) of a candidate that is not
   * an exact-scope organization SOP; binds the exact approved content.
   */
  human_approval?: LearningHumanApproval;
  promoted_ref?: string;
  learning_approval?: ScopedLearningApproval;
  learning_publication?: ScopedLearningPublicationIdentity;
  /** Hash-chain audit entry created when this candidate was first enqueued. */
  audit_ref?: string;
  /** Scope envelope retained with the candidate; absent only for legacy records. */
  scope?: MemoryScopeEnvelope;
  /** Required when a tenant-scoped candidate is promoted to a broader tier. */
  promotion?: MemoryPromotionGrant;
  /** Harness2 contract: the evidence-backed transferable lesson, when distillation produced one. */
  distill_experience?: MemoryDistillExperience;
  /** True when distillation ran but declined to emit a lesson (no reusable contrast). */
  distill_experience_declined?: boolean;
  /**
   * D8: the decision-owning record a candidate stands for, when a facade other
   * than the generic promotion workflow decides it (organization learning via
   * `pnpm organization learning transition`, process improvement via
   * `pnpm mission improvements`). The queue row is the single
   * source of truth; `origin` keeps the facade's own fields so it can project
   * the row back into its view. Such rows are never promoted by
   * `promoteMemoryCandidateToKnowledge` — one promotion path per learning.
   */
  origin?: MemoryCandidateOrigin;
}

/** Who captured a learning candidate; checked against the approver at approval. */
export interface MemoryCandidateProposer {
  /** Strongest agent principal from `detectAgentExecutionContext` (e.g. `agent:<id>`, an NHI id). */
  actor_id: string;
  /**
   * Every agent principal the proposing process carried (present when more
   * than one); an approver matching any of them is the proposer.
   */
  actor_ids?: string[];
  /** Mission whose execution produced the candidate, when known. */
  mission_id?: string;
}

export type MemoryCandidateOriginKind =
  | 'organization_learning'
  | 'process_improvement'
  /** HA-01 skill / pipeline / memory-consolidation patch proposal (`pnpm background-review`). */
  | 'background_review'
  /** Execution-feedback improvement proposal (`pnpm kyberion improvements`). */
  | 'execution_feedback'
  /** Reuse plan from learning intake (`pnpm kyberion learning prepare`). */
  | 'learning_intake'
  /** Review-only procedure distilled from a service recording (Concierge). */
  | 'service_procedure'
  /** Reuse proposal from a promoted project mission seed (Concierge). */
  | 'mission_seed'
  | 'ontology_revision';
export interface MemoryCandidateOrigin {
  record_kind: MemoryCandidateOriginKind;
  /** The facade's own id (learning_id / proposal_id). */
  record_id: string;
  title?: string;
  /** Facade-specific fields that have no MemoryCandidate column. */
  attributes?: Record<string, unknown>;
  /** Set when the row was imported from the facade's legacy store. */
  migrated_from?: string;
  /** The command that decides this row, e.g. `pnpm background-review`. */
  decided_via?: string;
}

const SCHEMA_PATH = pathResolver.rootResolve(
  'knowledge/product/schemas/memory-candidate.schema.json'
);
const TENANT_RUNTIME_ROOT = runtimeStatePath('memory.tenantRoot').physicalPath;

export function isPublicMemoryEvidencePath(ref: string): boolean {
  const normalized = String(ref || '')
    .trim()
    .replace(/\\/g, '/');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    return false;
  }
  const canonical = path.posix.normalize(normalized);
  return (
    canonical.startsWith('knowledge/public/') || canonical.startsWith('active/missions/public/')
  );
}

// Tests namespace the queue via KYBERION_MEMORY_QUEUE_PATH so parallel suites
// never clobber their real queue file (resolved lazily per call). In
// production, tenant-scoped candidates are physically isolated under the
// tenant runtime namespace; legacy/unscoped candidates remain in the global
// queue until the migration steward adopts them.
function resolveQueuePath(scope?: MemoryScopeEnvelope): string {
  const override = getRegisteredEnvText('KYBERION_MEMORY_QUEUE_PATH')?.trim();
  const canonical = scope ? assertMemoryScope(scope) : undefined;
  // A personal owner queue is never redirected by the test/global override.
  const candidate = pathResolver.rootResolve(
    canonical?.tier === 'personal'
      ? runtimeStatePath('memory.promotionQueue', canonical).physicalPath
      : override || runtimeStatePath('memory.promotionQueue', canonical).physicalPath
  );
  return assertSafeRepositoryPath(candidate, { allowMissingLeaf: true });
}

function queuePathsForAllScopes(): string[] {
  if (getRegisteredEnvText('KYBERION_MEMORY_QUEUE_PATH')?.trim()) return [resolveQueuePath()];
  const paths = [resolveQueuePath()];
  let tenantRoot: string;
  try {
    tenantRoot = assertSafeRepositoryPath(pathResolver.rootResolve(TENANT_RUNTIME_ROOT), {
      allowMissingLeaf: true,
    });
  } catch {
    return paths;
  }
  if (!safeExistsSync(tenantRoot) || !safeStat(tenantRoot).isDirectory()) return paths;
  for (const tenantSlug of safeReaddir(tenantRoot)) {
    try {
      const tenantDir = assertSafeRepositoryPath(path.join(tenantRoot, tenantSlug), {
        allowMissingLeaf: true,
      });
      if (!safeStat(tenantDir).isDirectory()) continue;
      const candidatePath = assertSafeRepositoryPath(
        pathResolver.rootResolve(
          runtimeStatePath('memory.promotionQueue', { tenant_slug: tenantSlug }).physicalPath
        ),
        { allowMissingLeaf: true }
      );
      if (safeExistsSync(candidatePath)) paths.push(candidatePath);
    } catch {
      // An unsafe tenant shard must not poison the global queue scan.
    }
  }
  return paths;
}

let validateFn: ValidateFunction | null = null;

function ensureValidator(): ValidateFunction {
  if (validateFn) return validateFn;
  validateFn = compileSchema(SCHEMA_PATH);
  return validateFn;
}

function normalizeEvidenceRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) =>
      typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object'
          ? formatMemoryEvidenceRef(item as MemoryEvidenceRef)
          : String(item || '').trim()
    )
    .filter(Boolean);
}

/**
 * D7: parse any evidence-ref input into its tagged form. Legacy strings:
 * `artifact:<id>` → artifact_id, anything else → knowledge_path.
 */
export function parseMemoryEvidenceRef(ref: MemoryEvidenceRefInput): MemoryEvidenceRef {
  if (typeof ref === 'object' && ref !== null) {
    if (ref.kind === 'artifact_id' && String(ref.artifact_id || '').trim()) {
      return { kind: 'artifact_id', artifact_id: String(ref.artifact_id).trim() };
    }
    if (ref.kind === 'knowledge_path' && String(ref.knowledge_path || '').trim()) {
      return { kind: 'knowledge_path', knowledge_path: String(ref.knowledge_path).trim() };
    }
    throw new Error(
      '[MEMORY_EVIDENCE_REF_INVALID] tagged evidence ref needs artifact_id or knowledge_path.'
    );
  }
  const text = String(ref || '').trim();
  if (!text) {
    throw new Error('[MEMORY_EVIDENCE_REF_INVALID] evidence ref must not be empty.');
  }
  if (text.startsWith('artifact:')) {
    const artifactId = text.slice('artifact:'.length).trim();
    if (!artifactId) {
      throw new Error('[MEMORY_EVIDENCE_REF_INVALID] artifact evidence ref needs an id.');
    }
    return { kind: 'artifact_id', artifact_id: artifactId };
  }
  return { kind: 'knowledge_path', knowledge_path: text };
}

/** D7: canonical persisted string form of an evidence ref (legacy strings pass through trimmed). */
export function formatMemoryEvidenceRef(ref: MemoryEvidenceRefInput): string {
  if (typeof ref === 'string') return String(ref || '').trim();
  const parsed = parseMemoryEvidenceRef(ref);
  return parsed.kind === 'artifact_id' ? `artifact:${parsed.artifact_id}` : parsed.knowledge_path;
}

/**
 * D7: envelope-first source tenant. The scope envelope is the single source of
 * truth; legacy candidates without an envelope may use the promotion grant.
 * Read-only helper — validation paths still require the explicit grant fields.
 */
export function getMemoryPromotionSourceTenant(
  candidate: Pick<MemoryCandidate, 'scope' | 'promotion'>
): string | null {
  const scoped = String(candidate.scope?.tenant_slug || '').trim();
  if (scoped) return scoped;
  return String(candidate.promotion?.source_tenant_slug || '').trim() || null;
}

/** Minimal candidate shape for outcome linkage (also satisfiable by distill-candidate rows). */
export interface OutcomeLinkedCandidate {
  candidate_id: string;
  source_ref?: string;
  evidence_refs: Array<string | MemoryEvidenceRef>;
}

function normalizeOutcomeToken(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * D7: exact outcome-id equivalence for a candidate. Unlike substring matching
 * (work-design.ts resolveWorkDesign reusableRefs filter), this matches only:
 * candidate_id equality, source_ref equality (`mission:<id>` / `task_session:<id>`
 * prefixes included), or an evidence ref equal to the outcome id.
 * Summary text is deliberately never consulted.
 */
export function memoryCandidateMatchesOutcomeId(
  candidate: OutcomeLinkedCandidate,
  outcomeId: string
): boolean {
  const target = normalizeOutcomeToken(outcomeId);
  if (!target) return false;
  if (normalizeOutcomeToken(candidate.candidate_id) === target) return true;
  const sourceRef = normalizeOutcomeToken(candidate.source_ref);
  if (
    sourceRef === target ||
    sourceRef === `mission:${target}` ||
    sourceRef === `task_session:${target}`
  ) {
    return true;
  }
  return (candidate.evidence_refs || []).some((ref) => {
    try {
      const formatted = formatMemoryEvidenceRef(ref);
      return (
        formatted === target ||
        formatted === `artifact:${target}` ||
        formatted === `mission:${target}`
      );
    } catch {
      return false;
    }
  });
}

/** D7: filter candidates to those exactly linked to any of the given outcome ids. */
export function filterMemoryCandidatesByOutcomeIds<T extends OutcomeLinkedCandidate>(
  candidates: T[],
  outcomeIds: Array<string | undefined | null>
): T[] {
  const targets = new Set(
    (outcomeIds || []).map((id) => normalizeOutcomeToken(id)).filter(Boolean)
  );
  if (targets.size === 0) return [];
  return (candidates || []).filter((candidate) =>
    [...targets].some((id) => memoryCandidateMatchesOutcomeId(candidate, id))
  );
}

/**
 * D7: queue-side outcome lookup. Returns queued candidates exactly linked to the
 * outcome id (see memoryCandidateMatchesOutcomeId). work-design.ts uses memoryCandidateMatchesOutcomeId for exact reusable-ref
 * linkage; this helper provides the same rule for queue-side lookup.
 */
export function findMemoryPromotionCandidatesByOutcomeId(
  outcomeId: string,
  scope?: MemoryScopeEnvelope
): MemoryCandidate[] {
  return filterMemoryCandidatesByOutcomeIds(listMemoryPromotionCandidates(scope), [outcomeId]);
}

function normalizeContent(value: string): string {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function computeContentHash(candidate: Pick<MemoryCandidate, 'summary'>): string {
  return sha256Hex(normalizeContent(candidate.summary));
}

function resolveContentHash(candidate: Pick<MemoryCandidate, 'summary' | 'content_hash'>): string {
  return String(candidate.content_hash || '').trim() || computeContentHash(candidate);
}

function resolveScopeKey(scope?: MemoryScopeEnvelope): string {
  if (!scope) return 'legacy';
  const normalized = assertMemoryScope(scope, scope.tier);
  return JSON.stringify({
    context: scopeContextKey(normalized),
    owner_nhi: normalized.owner_nhi || null,
    allowed_audience: normalized.allowed_audience || [],
    promotion_policy: normalized.promotion_policy || null,
  });
}

/** Stable identity used when comparing or updating physical queue records. */
export function memoryPromotionScopeKey(scope?: MemoryScopeEnvelope): string {
  return resolveScopeKey(scope);
}

/** Opaque cross-surface identity; never use candidate_id alone to select a scoped row. */
export function memoryPromotionCandidateKey(
  candidate: Pick<MemoryCandidate, 'candidate_id' | 'scope'>
): string {
  return sha256Hex(
    JSON.stringify([candidate.candidate_id, memoryPromotionScopeKey(candidate.scope)])
  );
}

function normalizeOccurrenceCount(value: unknown): number {
  const count = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(1, count);
}

/**
 * W3: opt-in run-scoped capability check for governed memory writes.
 *
 * When `KYBERION_MEMORY_CAPABILITY_REQUIRED` is set, every durable queue
 * mutation (enqueue, status transition) must carry a valid
 * `MemoryCapabilityToken` granting 'write' on the write's partition; a
 * missing or invalid token fails closed with `[MEMORY_CAPABILITY_DENIED]`
 * before any bytes commit. The flag unset is today's behavior — the token
 * is never consulted. Callers thread the token explicitly
 * (`capability` option); the secret defaults to the audit-chain key.
 */
export interface MemoryWriteCapability {
  /** Capability token (as issued by `issueMemoryCapabilityToken`). */
  token: unknown;
  /**
   * TEST-ONLY injected HMAC secret — honored only under `isVitestProcess()`;
   * production verification always resolves the audit-chain key. A caller
   * must never be able to supply the verification key or the clock, or it
   * could self-sign tokens and replay expired ones.
   */
  secret?: string;
  /** TEST-ONLY verification instant; honored only under `isVitestProcess()`. */
  now?: Date | number | string;
}

/** Whether the capability gate is armed for memory writes. */
export function memoryWriteCapabilityRequired(): boolean {
  return getRegisteredEnvBool('KYBERION_MEMORY_CAPABILITY_REQUIRED') === true;
}

/**
 * Partition a queue write binds to: the tenant partition for a scoped
 * confidential candidate (`confidential/<tenant>`), else the candidate's
 * tier partition (`tier:<tier>`) — the same partition vocabulary
 * `issueMemoryCapabilityToken` normalizes.
 */
export function memoryWritePartition(
  candidate: Pick<MemoryCandidate, 'scope' | 'sensitivity_tier'>
): string {
  const scope = candidate.scope;
  const tenant = scope?.tier === 'confidential' ? String(scope.tenant_slug || '').trim() : '';
  if (tenant) return `confidential/${tenant}`;
  // Personal queues are physically partitioned by owner_nhi — a capability
  // must bind that owner partition, not the whole personal tier, or one
  // owner's token would write into every owner's queue.
  const owner = scope?.tier === 'personal' ? String(scope.owner_nhi || '').trim() : '';
  return owner ? `personal/${owner}` : `tier:${candidate.sensitivity_tier}`;
}

export function assertQueueWriteCapability(
  capability: MemoryWriteCapability | undefined,
  candidate: Pick<MemoryCandidate, 'scope' | 'sensitivity_tier'>
): void {
  if (!memoryWriteCapabilityRequired()) return;
  // The verification key and clock come from trusted configuration — caller
  // overrides are honored only in tests, never in production requests.
  const testOverride = isVitestProcess() ? capability : undefined;
  assertMemoryWriteCapability(capability?.token, memoryWritePartition(candidate), {
    ...(testOverride?.secret !== undefined ? { secret: testOverride.secret } : {}),
    ...(testOverride?.now !== undefined ? { now: testOverride.now } : {}),
  });
}

function assertPublicTierReferencesSafe(candidate: MemoryCandidate): void {
  // `sensitivity_tier` is the candidate's destination tier.  The envelope is
  // the source scope and must be validated against its own tier so a
  // confidential tenant cannot be made to look public merely by requesting a
  // public promotion.
  if (candidate.scope) assertMemoryScope(candidate.scope, candidate.scope.tier);
  if (candidate.knowledge_domain === 'product') {
    if (candidate.sensitivity_tier !== 'public' || candidate.scope) {
      throw new Error('Product knowledge requires a public, unscoped candidate.');
    }
    if (candidate.evidence_refs.some((ref) => !isPublicMemoryEvidencePath(ref))) {
      throw new Error(
        'Product knowledge requires evidence paths under knowledge/public or active/missions/public.'
      );
    }
  }
  if (candidate.sensitivity_tier !== 'public') return;
  if (candidate.scope?.tenant_slug) {
    const promotion = candidate.promotion;
    if (
      !promotion ||
      promotion.target_tier !== 'public' ||
      promotion.source_tenant_slug !== candidate.scope.tenant_slug ||
      promotion.redacted !== true ||
      !promotion.approved_by
    ) {
      throw new Error(
        'Tenant-scoped public memory requires a brokered, redacted promotion with an approver.'
      );
    }
  }
  const hasRestrictedRef = candidate.evidence_refs.some((ref) =>
    /(^|\/)(knowledge\/)?(confidential|personal)(\/|$)/iu.test(ref)
  );
  if (hasRestrictedRef) {
    throw new Error(
      'Public-tier memory promotion cannot include confidential/personal evidence references.'
    );
  }
}

/**
 * R02: fail closed when a credential-bound tenant execution drops the
 * candidate's scope. Inside `withTaskCredentialBinding` every non-public
 * candidate must carry the same tenant scope — otherwise the row lands on the
 * shared legacy queue floor, where other tenants' viewers can see it
 * (tenant omission / cross-tenant leak). Public (product-knowledge) candidates
 * stay unscoped by design and are unaffected. Operator runs without a binding
 * keep the legacy behaviour.
 */
function assertBoundTenantScopePresent(candidate: MemoryCandidate): void {
  const readiness = credentialBindingReadiness();
  const boundTenant = readiness.status === 'bound' ? readiness.identity.tenantSlug : undefined;
  if (!boundTenant || candidate.sensitivity_tier === 'public') return;
  if (candidate.scope?.tenant_slug !== boundTenant) {
    throw new Error(
      `[MEMORY_SCOPE_DENIED] A ${candidate.sensitivity_tier} memory candidate must carry tenant scope '${boundTenant}' during credential-bound execution`
    );
  }
}

function ensureQueueDir(queuePath: string): void {
  const dir = assertSafeRepositoryPath(path.dirname(queuePath), { allowMissingLeaf: true });
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
}

function readQueueRows(queuePath: string): MemoryCandidate[] {
  const safePath = assertSafeRepositoryPath(queuePath, { allowMissingLeaf: true });
  if (!safeExistsSync(safePath)) return [];
  if (!safeLstat(safePath).isFile()) {
    throw new Error(`[MEMORY_PROMOTION] queue must be a regular file: ${safePath}`);
  }
  return readJsonLines<MemoryCandidate>(safePath).map(migrateLegacyMemoryCandidate);
}

/**
 * D8: the learning kind a row implies when its producer did not write one —
 * from the producer's own source-ref / id convention first, then from the
 * proposed knowledge format. Used for legacy rows and producers that omit it.
 */
export function defaultMemoryLearningKind(
  candidate: Pick<MemoryCandidate, 'proposed_memory_kind'> &
    Partial<Pick<MemoryCandidate, 'source_ref' | 'candidate_id'>>
): MemoryLearningKind {
  const sourceRef = String(candidate.source_ref || '');
  const candidateId = String(candidate.candidate_id || '');
  if (sourceRef.startsWith('tier_promotion:')) return 'asset_promotion';
  if (sourceRef.startsWith('curation:')) return 'advisory';
  if (sourceRef.startsWith('heuristic:')) return 'heuristic';
  if (sourceRef.startsWith('deal:') || sourceRef.startsWith('doctrine:'))
    return 'organization_learning';
  if (candidateId.startsWith('MEM-FB-')) return 'execution_feedback';
  switch (candidate.proposed_memory_kind) {
    case 'heuristic':
      return 'heuristic';
    case 'clarification_prompt':
      return 'hint';
    case 'archive_advisory':
      return 'advisory';
    default:
      return 'lesson';
  }
}

/**
 * D8: the lane a candidate travels, resolved once at capture. The more
 * restrictive of the destination tier and the source scope's tier decides,
 * so a tenant-scoped row never lands on a cheaper lane than steward.
 */
export function resolveMemoryCandidateLane(
  candidate: Pick<
    MemoryCandidate,
    'proposed_memory_kind' | 'sensitivity_tier' | 'scope' | 'summary' | 'source_ref'
  >
): PromotionLane {
  const sourceTier = candidate.scope?.tier;
  const tier = sourceTier && sourceTier !== 'public' ? sourceTier : candidate.sensitivity_tier;
  return resolvePromotionLane({
    proposed_memory_kind: candidate.proposed_memory_kind,
    tier,
    summary: candidate.summary,
    source_ref: candidate.source_ref,
  });
}

/**
 * D8 load-time migration: rows written before kind/lane existed gain them on
 * read, so legacy readers keep working and the next rewrite persists them.
 * Scope is never inferred here — an unscoped legacy row stays unscoped.
 */
export function migrateLegacyMemoryCandidate(row: MemoryCandidate): MemoryCandidate {
  if (row.kind && row.lane) return row;
  return {
    ...row,
    kind: row.kind ?? defaultMemoryLearningKind(row),
    lane: row.lane ?? resolveMemoryCandidateLane(row),
  };
}

/**
 * D8: tier and entity scope are written at capture and never inferred at
 * promotion or ingest. A non-public candidate must carry its scope envelope —
 * tenant for confidential (enforced by `assertMemoryScope`), owner_nhi for
 * personal. Public candidates have no disclosure boundary to declare (product
 * knowledge is unscoped by contract, see `assertPublicTierReferencesSafe`);
 * `asset_promotion` approval tokens are the one non-public exception.
 */
export function assertMemoryCandidateCaptureScope(
  candidate: Pick<
    MemoryCandidate,
    'sensitivity_tier' | 'scope' | 'candidate_id' | 'kind' | 'source_ref'
  >
): void {
  const scope = candidate.scope;
  if (!scope) {
    if (candidate.sensitivity_tier === 'public') return;
    // Ingest tier-promotion approvals name the shared landing root
    // (`knowledge/confidential/common`) in source_ref; they are approval
    // tokens, not learnings, and have no tenant to carry.
    if (
      candidate.kind === 'asset_promotion' &&
      String(candidate.source_ref || '').startsWith('tier_promotion:knowledge/confidential/common:')
    )
      return;
    throw new Error(
      `[MEMORY_SCOPE_REQUIRED] ${candidate.sensitivity_tier} memory candidate '${candidate.candidate_id}' has no scope — tier and entity scope must be written at capture, never inferred later | next: pass scope (tenant_slug for confidential, owner_nhi for personal) from the producer`
    );
  }
  if (scope.tier === 'personal' && !String(scope.owner_nhi || '').trim()) {
    throw new Error(
      `[MEMORY_SCOPE_REQUIRED] personal memory candidate '${candidate.candidate_id}' needs an explicit owner_nhi in its scope`
    );
  }
}

/**
 * Every agent principal the running process carries, strongest first:
 * `detectAgentExecutionContext().principals` (Kyberion runtime
 * `KYBERION_AGENT_ID` / `KYBERION_NHI_ID`, then provider-harness markers and
 * `AI_AGENT`). Empty for a process with no agent signal (an interactive
 * operator), which records no proposer and is never refused as one.
 * Environment markers are a hint, not authentication: an agent that clears
 * them all is not detected. Comparing every principal means setting one more
 * marker (e.g. a different `KYBERION_AGENT_ID`) never separates an approver
 * from the proposer.
 */
export function resolveLearningRuntimeActorIds(): string[] {
  try {
    return detectAgentExecutionContext()
      .principals.map((id) => id.trim())
      .filter(Boolean);
  } catch (error) {
    // Harness markers come from the reasoning-provider registry; a root
    // without it (fixture roots, partial installs) must not block capture or
    // approval. Fall back to the Kyberion runtime identity alone.
    logger.debug(
      `learning actor: provider registry unavailable — using runtime identity only | evidence: ${error instanceof Error ? error.message : String(error)}`
    );
    const agentId = getRegisteredEnvText('KYBERION_AGENT_ID')?.trim();
    const nhiId = getRegisteredEnvText('KYBERION_NHI_ID')?.trim();
    return [
      ...(agentId ? [agentId.includes(':') ? agentId : `agent:${agentId}`] : []),
      ...(nhiId ? [nhiId] : []),
    ];
  }
}

/**
 * The proposer record for a candidate built by the running process. Every
 * path that builds a candidate itself (mission distill writes its candidate
 * literal into an outbox) must use this, or the self-approval check has
 * nothing to compare against.
 */
export function runtimeLearningProposer(missionId?: string): MemoryCandidateProposer | undefined {
  const ids = resolveLearningRuntimeActorIds();
  if (ids.length === 0) return undefined;
  return {
    actor_id: ids[0]!,
    ...(ids.length > 1 ? { actor_ids: ids } : {}),
    ...(missionId ? { mission_id: missionId } : {}),
  };
}

/** The strongest runtime agent principal, or undefined (see {@link resolveLearningRuntimeActorIds}). */
export function resolveLearningRuntimeActorId(): string | undefined {
  return resolveLearningRuntimeActorIds()[0];
}

/** How a human approves a candidate its running agent may not approve. */
export const LEARNING_SELF_APPROVAL_NEXT =
  'ask a different agent, or have a human approve it: memory-approve <ID> --request-approval ' +
  '(same curation), a human decides with `pnpm kyberion approvals --approve <request-id>` on an authenticated surface, ' +
  'then memory-approve <ID> --approval-ref terminal:<request-id>. --decided-by is a label and does not bypass this check';

/**
 * Separation of duties for learning approval: an actor that proposed a
 * candidate may not approve it, neither as the running process (any of its
 * principals) nor named as the deciding human. Legacy rows without
 * `proposed_by` are not checked.
 */
export function assertLearningNotSelfApproved(
  candidate: Pick<MemoryCandidate, 'candidate_id' | 'proposed_by'>,
  approver: { runtimeActorIds?: string[]; decidedBy?: HumanDecidedBy }
): void {
  const proposerIds = new Set(
    [candidate.proposed_by?.actor_id, ...(candidate.proposed_by?.actor_ids ?? [])]
      .map(normalizeApprovalPrincipalId)
      .filter(Boolean)
  );
  if (proposerIds.size === 0) return;
  const matches = [
    ...(approver.runtimeActorIds ?? []).map((id) => ({ label: 'approving runtime actor', id })),
    { label: 'decided_by', id: approver.decidedBy?.id },
  ].filter((entry) => proposerIds.has(normalizeApprovalPrincipalId(entry.id)));
  if (matches.length === 0) return;
  throw new Error(
    `[LEARNING_SELF_APPROVAL] candidate '${candidate.candidate_id}' cannot be approved by the actor that proposed it — ` +
      'a learning must be ratified by someone other than its proposer ' +
      `| next: ${LEARNING_SELF_APPROVAL_NEXT.replaceAll('<ID>', candidate.candidate_id)} ` +
      `| evidence: proposed_by=${candidate.proposed_by?.actor_id}, ${matches.map((entry) => `${entry.label}=${entry.id}`).join(', ')}`
  );
}

export function createMemoryPromotionCandidate(input: {
  candidateId?: string;
  /** D8: learning kind; defaults from proposedMemoryKind when omitted. */
  kind?: MemoryLearningKind;
  sourceType: MemoryCandidateSourceType;
  sourceRef: string;
  knowledgeDomain?: MemoryKnowledgeDomain;
  proposedMemoryKind: MemoryCandidateKind;
  summary: string;
  evidenceRefs: Array<string | MemoryEvidenceRef>;
  sensitivityTier: MemoryCandidateTier;
  ratificationRequired?: boolean;
  status?: MemoryCandidateStatus;
  queuedAt?: string;
  scope?: MemoryScopeEnvelope;
  promotion?: MemoryCandidate['promotion'];
  distillExperience?: MemoryDistillExperience;
  distillExperienceDeclined?: boolean;
  /**
   * Proposer override. Omitted: the current runtime actor (if any) is
   * recorded. `null`: record none (imports/migrations of pre-existing records,
   * whose original proposer is unknown).
   */
  proposedBy?: MemoryCandidateProposer | null;
  /** Mission recorded on the defaulted proposer. */
  proposerMissionId?: string;
}): MemoryCandidate {
  const now = input.queuedAt || nowIso();
  const proposedBy: MemoryCandidateProposer | undefined =
    input.proposedBy === null
      ? undefined
      : (input.proposedBy ?? runtimeLearningProposer(input.proposerMissionId));
  const summary = normalizeMemoryFact(String(input.summary || ''), Date.parse(now) || Date.now());
  const scope = input.scope ? assertMemoryScope(input.scope, input.scope.tier) : undefined;
  const sourceRef = String(input.sourceRef || '').trim();
  const candidateId =
    input.candidateId ||
    `MEM-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
  return {
    candidate_id: candidateId,
    kind:
      input.kind ??
      defaultMemoryLearningKind({
        proposed_memory_kind: input.proposedMemoryKind,
        source_ref: sourceRef,
        candidate_id: candidateId,
      }),
    lane: resolveMemoryCandidateLane({
      proposed_memory_kind: input.proposedMemoryKind,
      sensitivity_tier: input.sensitivityTier,
      ...(scope ? { scope } : {}),
      summary,
      source_ref: sourceRef,
    }),
    source_type: input.sourceType,
    source_ref: sourceRef,
    ...(input.knowledgeDomain ? { knowledge_domain: input.knowledgeDomain } : {}),
    proposed_memory_kind: input.proposedMemoryKind,
    summary,
    evidence_refs: normalizeEvidenceRefs(input.evidenceRefs),
    sensitivity_tier: input.sensitivityTier,
    ratification_required:
      typeof input.ratificationRequired === 'boolean'
        ? input.ratificationRequired
        : input.sensitivityTier !== 'personal',
    status: input.status || 'queued',
    queued_at: now,
    content_hash: computeContentHash({ summary }),
    occurrences: 1,
    last_seen: now,
    ...(scope ? { scope } : {}),
    ...(input.promotion ? { promotion: input.promotion } : {}),
    ...(proposedBy ? { proposed_by: proposedBy } : {}),
    ...(input.distillExperience ? { distill_experience: input.distillExperience } : {}),
    ...(input.distillExperienceDeclined !== undefined || input.distillExperience
      ? {
          // An experience-bearing row is never 'declined' (schema-enforced for
          // direct enqueues); normalize here so factory callers get it right.
          distill_experience_declined: input.distillExperience
            ? false
            : input.distillExperienceDeclined,
        }
      : {}),
  };
}

export function validateMemoryPromotionCandidate(value: unknown): {
  valid: boolean;
  errors: string[];
} {
  const validate = ensureValidator();
  const valid = validate(value);
  const errors = (validate.errors || []).map(
    (error) => `${error.instancePath || '/'} ${error.message || 'schema violation'}`
  );
  return { valid: Boolean(valid), errors };
}

export function enqueueMemoryPromotionCandidate(
  candidate: MemoryCandidate,
  options?: { capability?: MemoryWriteCapability }
): string {
  return withLockSync('memory-promotion-queue-mutations', () =>
    enqueueMemoryPromotionCandidateUnlocked(candidate, options)
  );
}
function enqueueMemoryPromotionCandidateUnlocked(
  candidate: MemoryCandidate,
  options?: { capability?: MemoryWriteCapability }
): string {
  if ((candidate.evidence_refs || []).length === 0) {
    throw new Error('Memory promotion candidate requires at least one evidence_ref.');
  }
  const normalizedCandidate: MemoryCandidate = migrateLegacyMemoryCandidate({
    ...candidate,
    summary: normalizeMemoryFact(candidate.summary, Date.parse(candidate.queued_at) || Date.now()),
  });
  assertPublicTierReferencesSafe(normalizedCandidate);
  assertBoundTenantScopePresent(normalizedCandidate);
  // D8: registration is where scope is enforced — never at promotion/ingest.
  assertMemoryCandidateCaptureScope(normalizedCandidate);
  // W3: capability gate — asserted once here so both the merge-rewrite and
  // the append commits below are covered; a no-op unless the env flag is on.
  assertQueueWriteCapability(options?.capability, normalizedCandidate);
  const validation = validateMemoryPromotionCandidate(normalizedCandidate);
  if (!validation.valid) {
    throw new Error(`Invalid memory promotion candidate: ${validation.errors.join('; ')}`);
  }
  const queuePath = resolveQueuePath(normalizedCandidate.scope);
  ensureQueueDir(queuePath);
  const rows = listMemoryPromotionCandidates(normalizedCandidate.scope);
  const contentHash = resolveContentHash(normalizedCandidate);
  const normalizedSourceRef = String(normalizedCandidate.source_ref || '').trim();
  const normalizedScopeKey = resolveScopeKey(normalizedCandidate.scope);
  const now = normalizedCandidate.last_seen || normalizedCandidate.queued_at || nowIso();
  const contentMatchIndex = rows.findIndex(
    (row) =>
      String(row.source_ref || '').trim() === normalizedSourceRef &&
      resolveContentHash(row) === contentHash &&
      resolveScopeKey(row.scope) === normalizedScopeKey
  );
  // Identity fallback (R6): distill and finish queue the same logical
  // candidate (same candidate_id + scope) with different summaries, so the
  // content-hash match above never fires and the review layer reports
  // duplicate_records. Merge on identity too — the read-side groupKey is
  // already candidate_id + scopeKey, so write and read now agree.
  const normalizedCandidateId = String(normalizedCandidate.candidate_id || '').trim();
  const identityMatchIndex =
    contentMatchIndex >= 0 || normalizedCandidateId === ''
      ? contentMatchIndex
      : rows.findIndex(
          (row) =>
            String(row.candidate_id || '').trim() === normalizedCandidateId &&
            String(row.source_ref || '').trim() === normalizedSourceRef &&
            row.sensitivity_tier === normalizedCandidate.sensitivity_tier &&
            resolveScopeKey(row.scope) === normalizedScopeKey
        );
  const existingIndex = contentMatchIndex >= 0 ? contentMatchIndex : identityMatchIndex;
  const identityMatched = existingIndex >= 0 && contentMatchIndex < 0;
  if (existingIndex >= 0) {
    const current = rows[existingIndex] as MemoryCandidate;
    const nextOccurrences = normalizeOccurrenceCount(current.occurrences) + 1;
    const mergedEvidenceRefs = Array.from(
      new Set(
        [...current.evidence_refs, ...normalizedCandidate.evidence_refs]
          .map((item) => String(item || '').trim())
          .filter(Boolean)
      )
    );
    const next: MemoryCandidate = {
      ...current,
      evidence_refs: mergedEvidenceRefs,
      source_type: current.source_type,
      source_ref: current.source_ref,
      proposed_memory_kind: current.proposed_memory_kind,
      ...(current.knowledge_domain || normalizedCandidate.knowledge_domain
        ? { knowledge_domain: current.knowledge_domain || normalizedCandidate.knowledge_domain }
        : {}),
      summary: current.summary,
      sensitivity_tier: current.sensitivity_tier,
      ratification_required: current.ratification_required,
      status: current.status,
      queued_at: current.queued_at || normalizedCandidate.queued_at,
      // The retained summary keeps its own hash: adopting the incoming hash
      // alongside the old summary would leave the row internally inconsistent
      // (content lookups and audits compare hash against the stored summary).
      content_hash: identityMatched ? computeContentHash(current) : contentHash,
      occurrences: nextOccurrences,
      last_seen: now,
      ...(current.scope ? { scope: current.scope } : {}),
      ...(current.promotion ? { promotion: current.promotion } : {}),
      // The first recorded proposer wins; a legacy row adopts the incoming one.
      ...(current.proposed_by || normalizedCandidate.proposed_by
        ? { proposed_by: current.proposed_by || normalizedCandidate.proposed_by }
        : {}),
      // Adopt the incoming distill-experience fields when the retained row
      // lacks them: distill and finish enqueue the same logical candidate, so
      // whichever write carries the lesson must not be dropped by the merge.
      // A row holding an experience is never "declined" — a stale declined flag
      // from an earlier empty write must not outlive the lesson itself.
      // When neither row carries an experience, declined resolves
      // current-first (current ?? incoming): an earlier declined=false masks a
      // later declined=true. Current-wins is the merge policy here; the real
      // ordering (distill writes the flag, finish re-enqueues without it) is
      // consistent with it.
      ...(current.distill_experience || normalizedCandidate.distill_experience
        ? {
            distill_experience:
              current.distill_experience || normalizedCandidate.distill_experience,
            distill_experience_declined: false,
          }
        : current.distill_experience_declined !== undefined ||
            normalizedCandidate.distill_experience_declined !== undefined
          ? {
              distill_experience_declined:
                current.distill_experience_declined ??
                normalizedCandidate.distill_experience_declined,
            }
          : {}),
    };
    if (
      current.learning_approval &&
      approvedLearningPayloadDigest(next) !== current.learning_approval.payload_digest
    )
      throw new Error(
        '[LEARNING_APPROVAL_IMMUTABLE] Re-enqueue cannot change approved evidence or content'
      );
    assertScopedLearningReviewUnchanged(current, next);
    assertPublicTierReferencesSafe(next);
    assertBoundTenantScopePresent(next);
    const updatedValidation = validateMemoryPromotionCandidate(next);
    if (!updatedValidation.valid) {
      throw new Error(
        `Invalid memory promotion candidate update: ${updatedValidation.errors.join('; ')}`
      );
    }
    // W3: capability gate on the retained row — content matching ignores
    // sensitivity_tier, so the incoming candidate's partition (asserted
    // above) may differ from the partition of the row this merge mutates.
    assertQueueWriteCapability(options?.capability, current);
    rows[existingIndex] = next;
    safeWriteFile(queuePath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    return queuePath;
  }
  assertScopedLearningReviewUnchanged(normalizedCandidate, normalizedCandidate);
  const nextCandidate: MemoryCandidate = {
    ...normalizedCandidate,
    content_hash: contentHash,
    occurrences: normalizeOccurrenceCount(candidate.occurrences),
    last_seen: now,
  };
  if (!nextCandidate.audit_ref && getRegisteredEnvText('NODE_ENV') !== 'test') {
    try {
      const audit = auditChain.record({
        agentId: getRegisteredEnvText('KYBERION_AGENT_ID') || 'knowledge-promotion-queue',
        action: 'knowledge_promotion_candidate',
        operation: 'enqueue',
        result: 'completed',
        tenantSlug: getMemoryPromotionSourceTenant(nextCandidate) || undefined,
        correlationId: nextCandidate.candidate_id,
        metadata: {
          candidate_id: nextCandidate.candidate_id,
          // Source references may be private artifact filenames. Keep correlation,
          // but never copy owner-private paths into shared audit/SIEM metadata.
          ...(nextCandidate.scope?.tier === 'personal'
            ? {}
            : { source_ref: nextCandidate.source_ref }),
          sensitivity_tier: nextCandidate.sensitivity_tier,
        },
      });
      nextCandidate.audit_ref = `audit:${audit.id}`;
    } catch {
      // Queue durability remains available during first-run/offline setup;
      // the validation sweep reports the missing continuity link.
    }
  }
  const nextValidation = validateMemoryPromotionCandidate(nextCandidate);
  if (!nextValidation.valid) {
    throw new Error(`Invalid memory promotion candidate: ${nextValidation.errors.join('; ')}`);
  }
  appendJsonLine(queuePath, nextCandidate);
  return queuePath;
}

export function listMemoryPromotionCandidates(scope?: MemoryScopeEnvelope): MemoryCandidate[] {
  return (scope ? [resolveQueuePath(scope)] : queuePathsForAllScopes())
    .filter((queuePath, index, all) => all.indexOf(queuePath) === index)
    .flatMap((queuePath) => readQueueRows(queuePath));
}

/** Queued-but-unreviewed count for backlog surfacing (finish/status lines). */
export function countQueuedMemoryPromotionCandidates(scope?: MemoryScopeEnvelope): number {
  return listMemoryPromotionCandidates(scope).filter((candidate) => candidate.status === 'queued')
    .length;
}

export function loadMemoryPromotionCandidate(
  candidateId: string,
  scope?: MemoryScopeEnvelope
): MemoryCandidate | null {
  const normalized = String(candidateId || '').trim();
  if (!normalized) return null;
  return (
    listMemoryPromotionCandidates(scope).find(
      (row) =>
        row.candidate_id === normalized &&
        (!scope || resolveScopeKey(row.scope) === resolveScopeKey(scope))
    ) || null
  );
}

export function updateMemoryPromotionCandidateStatus(
  input: Parameters<typeof updateMemoryPromotionCandidateStatusUnlocked>[0]
): MemoryCandidate | null {
  return withMemoryCandidateMutationLock(input.candidateId, () =>
    updateMemoryPromotionCandidateStatusUnlocked(
      input,
      verifyScopedLearningApprovalRef,
      verifyLearningHumanApprovalRef
    )
  );
}

export function reviseQueuedMemoryProposal(input: {
  candidateId: string;
  scope: MemoryScopeEnvelope;
  archive?: boolean;
  recordKind: MemoryCandidateOriginKind;
  originAttributes: Record<string, unknown>;
}): MemoryCandidate | null {
  return withMemoryCandidateMutationLock(input.candidateId, () =>
    updateMemoryPromotionCandidateStatusUnlocked({
      candidateId: input.candidateId,
      scope: input.scope,
      expectedStatus: 'queued',
      status: input.archive ? 'rejected' : 'queued',
      originAttributes: input.originAttributes,
      expectedUnlinkedOrigin: input.recordKind,
    })
  );
}

function withMemoryCandidateMutationLock<T>(candidateId: string, run: () => T): T {
  return withLockSync('scoped-learning-publication:' + sha256Hex(candidateId), () =>
    withLockSync('memory-promotion-queue-mutations', run)
  );
}
function updateMemoryPromotionCandidateStatusUnlocked(
  input: {
    candidateId: string;
    status: MemoryCandidateStatus;
    /** Reject stale decisions while holding the same mutex as the queue write. */
    expectedStatus?: MemoryCandidateStatus;
    /** Compare-and-set token for scoped curation; checked while holding the queue mutex. */
    expectedPayloadDigest?: string;
    knowledgeDomain?: MemoryKnowledgeDomain;
    ratificationNote?: string;
    promotedRef?: string;
    learningPublication?: ScopedLearningPublicationIdentity;
    learningApprovalRef?: string;
    scope?: MemoryScopeEnvelope;
    /** Replace candidate scope during an explicit ownership/domain classification. */
    scopeUpdate?: MemoryScopeEnvelope;
    /** Update every physical duplicate in the selected scope. */
    allMatching?: boolean;
    /** FD-10 wave 1b: the human member who made this approve/reject decision. */
    decidedBy?: HumanDecidedBy;
    curation?: Omit<NonNullable<MemoryCandidate['curation']>, 'evidence_refs'> & {
      evidence_refs: MemoryEvidenceRefInput[];
    };
    /** KL-04: ratification channel recorded on approval. */
    approvalChannel?: MemoryApprovalChannel;
    /** KL-04: merge ratification observed at mission finish (pr_review channel). */
    ratification?: { ratifiedAt: string; ratifiedCommit: string; ratificationTarget: string };
    /** W3: capability token asserted (only when required) before the write commits. */
    capability?: MemoryWriteCapability;
    /**
     * D8: facade-owned rows only — shallow-merged into `origin.attributes`
     * (the facade's own decision fields). Rejected for rows without `origin`.
     */
    originAttributes?: Record<string, unknown>;
    expectedUnlinkedOrigin?: MemoryCandidateOriginKind;
    /**
     * Promotion-lane self-ratification (`memory-promotion-workflow`): the
     * lane policy, not an actor, approves, so the proposer check does not
     * apply. The lane id is recorded as `approved_by_actor`.
     */
    laneSelfRatification?: string;
  },
  verifyApproval?: typeof verifyScopedLearningApprovalRef,
  // Injected like verifyApproval: only the public approve entry carries the
  // member-registry read the verifier needs, so internal revisions (execution
  // feedback, generation schedule) never reach that role assumption.
  verifyHumanApproval?: typeof verifyLearningHumanApprovalRef
): MemoryCandidate | null {
  if (
    input.approvalChannel !== undefined &&
    !MEMORY_APPROVAL_CHANNELS.includes(input.approvalChannel)
  ) {
    throw new Error(
      `Unknown approval channel '${String(input.approvalChannel)}'; expected one of: ${MEMORY_APPROVAL_CHANNELS.join(', ')}.`
    );
  }
  const requestedScopeKey = input.scope ? resolveScopeKey(input.scope) : undefined;
  const candidateQueuePath = input.scope ? resolveQueuePath(input.scope) : undefined;
  const candidatePaths = candidateQueuePath ? [candidateQueuePath] : queuePathsForAllScopes();
  const matchingQueuePaths = candidatePaths.filter((candidatePath) => {
    const rows = readQueueRows(candidatePath);
    return rows.some(
      (row) =>
        row.candidate_id === input.candidateId &&
        (!requestedScopeKey || resolveScopeKey(row.scope) === requestedScopeKey)
    );
  });
  if (!input.allMatching && !candidateQueuePath && matchingQueuePaths.length > 1) {
    throw new Error(
      `[MEMORY_PROMOTION_AMBIGUOUS] candidate '${input.candidateId}' exists in multiple scope queues; provide scope`
    );
  }
  if (input.allMatching && !requestedScopeKey) {
    const matched = matchingQueuePaths.flatMap((queuePath) =>
      readQueueRows(queuePath).filter((row) => row.candidate_id === input.candidateId)
    );
    const scopeKeys = new Set(matched.map((row) => resolveScopeKey(row.scope)));
    if (scopeKeys.size > 1) {
      throw new Error(
        `[MEMORY_PROMOTION_AMBIGUOUS] candidate '${input.candidateId}' exists in multiple scopes; provide scope`
      );
    }
  }
  if (matchingQueuePaths.length === 0) return null;

  let firstUpdated: MemoryCandidate | null = null;
  const ratifiedAt = nowIso();
  // Two-phase authorize-then-commit: mutations are staged in memory first so
  // capability checks can cover every changed row across every queue file
  // before any byte commits. An allMatching write spanning partitions can
  // therefore never partially apply.
  const pendingWrites: Array<{ queuePath: string; rows: MemoryCandidate[] }> = [];
  const changedPairs: Array<{ current: MemoryCandidate; next: MemoryCandidate }> = [];
  for (const queuePath of matchingQueuePaths) {
    const rows = readQueueRows(queuePath);
    let changed = false;
    for (let index = 0; index < rows.length; index += 1) {
      const current = rows[index] as MemoryCandidate;
      if (
        current.candidate_id !== input.candidateId ||
        (requestedScopeKey && resolveScopeKey(current.scope) !== requestedScopeKey)
      ) {
        continue;
      }
      if (input.expectedUnlinkedOrigin) {
        const origin = current.origin;
        const metadata = origin?.attributes?.metadata;
        if (
          origin?.record_kind !== input.expectedUnlinkedOrigin ||
          (metadata && typeof metadata === 'object' && 'learning_link' in metadata)
        )
          return null;
      }
      if (input.expectedStatus !== undefined && input.expectedStatus !== current.status)
        throw new Error(
          '[MEMORY_PROMOTION_STALE_STATUS] Candidate state changed; reload before deciding'
        );
      if (
        isScopedLearningCandidate(current) &&
        current.status === 'rejected' &&
        input.status !== 'rejected'
      )
        throw new Error('[LEARNING_REJECTED] Rejected scoped learning requires a new candidate');
      if (
        isScopedLearningCandidate(current) &&
        ((current.status === 'promoted' && input.status !== 'promoted') ||
          (current.status === 'approved' &&
            (input.status === 'queued' || input.status === 'rejected')))
      )
        throw new Error('[LEARNING_APPROVAL_IMMUTABLE] Scoped publication status cannot regress');
      if (
        input.expectedPayloadDigest !== undefined &&
        input.expectedPayloadDigest !== approvedLearningPayloadDigest(current)
      )
        throw new Error('[LEARNING_STALE_PAYLOAD] Candidate changed; reload before editing');
      const requestedDomain = input.knowledgeDomain || current.knowledge_domain;
      // D7: tagged curation refs are normalized to the canonical string form before
      // the subset check; plain strings are compared verbatim (legacy behavior).
      const normalizedCurationRefs = input.curation
        ? input.curation.evidence_refs.map((ref) =>
            typeof ref === 'string' ? ref : formatMemoryEvidenceRef(ref)
          )
        : undefined;
      if (input.curation && normalizedCurationRefs) {
        const originalRefs = new Set(current.evidence_refs);
        if (
          normalizedCurationRefs.length === 0 ||
          normalizedCurationRefs.some((ref) => !originalRefs.has(ref))
        ) {
          throw new Error(
            'Curated evidence refs must be selected from the candidate original evidence refs.'
          );
        }
      }
      if (input.status === 'approved') {
        if (
          current.source_type === 'mission' &&
          (!requestedDomain || requestedDomain === 'unclassified')
        ) {
          throw new Error(
            'Mission memory candidates require an explicit knowledge domain before approval.'
          );
        }
        if (
          requestedDomain === 'product' &&
          (current.sensitivity_tier !== 'public' || current.scope)
        ) {
          throw new Error('Product knowledge approval requires a public, unscoped candidate.');
        }
        if (
          (input.approvalChannel || current.approval_channel) === 'pr_review' &&
          requestedDomain !== 'product'
        ) {
          throw new Error(
            'PR-review approval (approval_channel=pr_review) is only available for product knowledge; use the steward channel for organization/personal knowledge.'
          );
        }
        const effectiveScope = input.scopeUpdate || current.scope;
        if (
          requestedDomain === 'personal' &&
          (current.sensitivity_tier !== 'personal' || !effectiveScope?.owner_nhi?.trim())
        ) {
          throw new Error(
            'Personal knowledge approval requires personal tier and an explicit owner_nhi.'
          );
        }
      }
      // A pr_review candidate is ratified by the PR merge, not by approval or
      // promotion; its ratified_at is only written from input.ratification.
      const approvalChannel = input.approvalChannel || current.approval_channel;
      const deferRatification = approvalChannel === 'pr_review';
      if (input.originAttributes && !current.origin)
        throw new Error(
          `[MEMORY_ORIGIN_REQUIRED] candidate '${input.candidateId}' has no origin; origin attributes belong to facade-owned rows only`
        );
      const next: MemoryCandidate = {
        ...current,
        ...(input.originAttributes && current.origin
          ? {
              origin: {
                ...current.origin,
                attributes: { ...(current.origin.attributes || {}), ...input.originAttributes },
              },
            }
          : {}),
        status: input.status,
        ...(input.curation && normalizedCurationRefs
          ? {
              curation: {
                title: input.curation.title,
                summary: input.curation.summary,
                content: input.curation.content,
                evidence_refs: normalizedCurationRefs,
              },
            }
          : {}),
        ...(input.knowledgeDomain ? { knowledge_domain: input.knowledgeDomain } : {}),
        ...(input.scopeUpdate
          ? { scope: assertMemoryScope(input.scopeUpdate, input.scopeUpdate.tier) }
          : {}),
        ...(input.approvalChannel ? { approval_channel: input.approvalChannel } : {}),
        ...(input.ratification
          ? {
              ratified_at: input.ratification.ratifiedAt,
              ratified_commit: input.ratification.ratifiedCommit,
              ratification_target: input.ratification.ratificationTarget,
            }
          : (input.status === 'approved' || input.status === 'promoted') && !deferRatification
            ? { ratified_at: ratifiedAt }
            : {}),
        ...(input.ratificationNote ? { ratification_note: input.ratificationNote.trim() } : {}),
        ...(input.promotedRef ? { promoted_ref: input.promotedRef.trim() } : {}),
        ...(input.decidedBy ? { decided_by: input.decidedBy } : {}),
      };
      // Owner assignment/reassignment is a migration, not an in-place review update.
      // Never put owner-scoped content into an existing shared or another owner's queue.
      if (
        (current.scope?.tier === 'personal' || next.scope?.tier === 'personal') &&
        (current.scope?.tier !== next.scope?.tier ||
          current.scope?.owner_nhi !== next.scope?.owner_nhi ||
          resolveQueuePath(next.scope) !== queuePath)
      )
        throw new Error(
          '[MEMORY_SCOPE_MIGRATION_REQUIRED] Personal scope cannot change its queue partition'
        );
      if (input.status === 'approved' && isScopedLearningCandidate(next)) {
        const payloadDigest = approvedLearningPayloadDigest(next);
        if (current.learning_approval && current.learning_approval.payload_digest !== payloadDigest)
          throw new Error('[LEARNING_APPROVAL_IMMUTABLE] Revised content requires a new candidate');
        if (!current.learning_approval) {
          if (!verifyApproval || !input.learningApprovalRef || approvalChannel === 'pr_review')
            throw new Error(
              '[LEARNING_APPROVAL_REQUIRED] Canonical authenticated human approval reference is required'
            );
          next.learning_approval = verifyApproval(next, input.learningApprovalRef);
          next.decided_by = next.learning_approval.decided_by;
          next.ratified_at = next.learning_approval.approved_at;
        }
      }
      if (input.status === 'approved' && current.status !== 'approved') {
        // Single choke point for every approve path (CLI, organization and
        // process-improvement facades). The running process is not the
        // decider when a policy lane self-ratifies, when an authenticated
        // human approval was verified just above, or on the pr_review
        // channel (the PR reviewer ratifies at merge) — decided_by is still
        // checked whenever it is present.
        // Any other candidate approved with --approval-ref carries an
        // authenticated human decision of this exact content: that human,
        // not the running process, is the approver.
        if (input.learningApprovalRef && !isScopedLearningCandidate(next)) {
          if (!verifyHumanApproval)
            throw new Error(
              '[LEARNING_APPROVAL_REQUIRED] human approval refs are verified only through updateMemoryPromotionCandidateStatus'
            );
          next.human_approval = verifyHumanApproval(next, input.learningApprovalRef);
          next.decided_by = next.human_approval.decided_by;
          next.ratified_at = next.human_approval.approved_at;
        } else delete next.human_approval;
        const runtimeActorIds = resolveLearningRuntimeActorIds();
        const verifiedHumanApproval = Boolean(
          (next.learning_approval && !current.learning_approval) || next.human_approval
        );
        const decidedBy = verifiedHumanApproval ? next.decided_by : input.decidedBy;
        if (!input.laneSelfRatification)
          assertLearningNotSelfApproved(current, {
            ...(verifiedHumanApproval || approvalChannel === 'pr_review'
              ? {}
              : { runtimeActorIds }),
            ...(decidedBy ? { decidedBy } : {}),
          });
        const approvedByActor = input.laneSelfRatification
          ? `policy:promotion-lane:${input.laneSelfRatification}`
          : verifiedHumanApproval
            ? next.decided_by?.id
            : runtimeActorIds[0];
        if (approvedByActor) next.approved_by_actor = approvedByActor;
        else delete next.approved_by_actor;
      }
      if (
        current.learning_approval &&
        approvedLearningPayloadDigest(next) !== current.learning_approval.payload_digest
      )
        throw new Error('[LEARNING_APPROVAL_IMMUTABLE] Approved content and scope cannot change');
      if (input.status === 'promoted' && isScopedLearningCandidate(next)) {
        if (current.status !== 'approved' && current.status !== 'promoted')
          throw new Error(
            '[LEARNING_PUBLICATION_REQUIRED] Only approved candidates can be promoted'
          );
        if (!verifyApproval || !input.learningPublication || !next.learning_approval)
          throw new Error(
            '[LEARNING_PUBLICATION_REQUIRED] Scoped promotion requires exact publication evidence'
          );
        // A status label must never turn an expired unused approval into historical consent.
        verifyApproval({ ...next, status: 'approved' }, next.learning_approval.approval_ref);
      }
      if (input.learningPublication) {
        if (
          !next.learning_approval ||
          input.learningPublication.approved_payload_digest !==
            next.learning_approval.payload_digest ||
          input.status !== 'promoted'
        )
          throw new Error('[LEARNING_PUBLICATION_INVALID] Publication must match the approval');
        next.learning_publication = input.learningPublication;
      }
      assertScopedLearningReviewUnchanged(current, next);
      assertPublicTierReferencesSafe(next);
      if (next.status === 'approved' && next.source_type === 'mission' && !next.curation) {
        throw new Error(
          'Mission memory candidates require a curated title, summary, content, and evidence refs before approval.'
        );
      }
      const validation = validateMemoryPromotionCandidate(next);
      if (!validation.valid) {
        throw new Error(
          `Invalid memory promotion candidate update: ${validation.errors.join('; ')}`
        );
      }
      rows[index] = next;
      firstUpdated ||= next;
      changedPairs.push({ current, next });
      changed = true;
      if (!input.allMatching) break;
    }
    if (changed) pendingWrites.push({ queuePath, rows });
  }
  if (pendingWrites.length > 0) {
    // W3: capability gate — authorize every committed row on BOTH its current
    // and its resulting partition, across ALL queue files, before any write.
    // Covering `current` prevents a scopeUpdate from mutating a partition the
    // token does not grant; covering `next` covers the destination. Doing it
    // before the writes means a denial can never leave a partially applied
    // multi-file update behind.
    for (const { current, next } of changedPairs) {
      assertQueueWriteCapability(input.capability, current);
      assertQueueWriteCapability(input.capability, next);
    }
    for (const { queuePath, rows } of pendingWrites) {
      ensureQueueDir(queuePath);
      safeWriteFile(queuePath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    }
  }
  return firstUpdated;
}

/**
 * Synchronous review seam. All request writers enter the same publication → queue
 * critical section as status writers. The callback must not call queue mutators.
 * Curation is durable before opening a canonical approval, so a lost response is
 * recoverable from candidate identity without a second pending-reference store.
 */
export function withScopedLearningCandidateReview<T>(
  input: {
    candidateId: string;
    scope: MemoryScopeEnvelope;
    expectedPayloadDigest?: string;
    expectedCandidate?: MemoryCandidate;
    curation?: NonNullable<MemoryCandidate['curation']>;
  },
  open: (candidate: MemoryCandidate) => T
): T {
  const scope = assertScopedLearningScope(input.scope);
  return withLockSync('scoped-learning-publication:' + sha256Hex(input.candidateId), () =>
    withLockSync('memory-promotion-queue-mutations', () => {
      const rows = listMemoryPromotionCandidates(scope).filter(
        (row) =>
          row.candidate_id === input.candidateId &&
          memoryPromotionScopeKey(row.scope) === memoryPromotionScopeKey(scope)
      );
      if (rows.length !== 1)
        throw new Error('[LEARNING_CANDIDATE_CONFLICT] Expected exactly one scoped candidate');
      let candidate = rows[0]!;
      const digest = approvedLearningPayloadDigest(candidate);
      if (input.expectedPayloadDigest !== undefined && input.expectedPayloadDigest !== digest)
        throw new Error('[LEARNING_STALE_PAYLOAD] Candidate changed; reload before editing');
      if (
        input.expectedCandidate &&
        approvedLearningPayloadDigest({
          ...input.expectedCandidate,
          curation: candidate.curation,
        }) !== digest
      )
        throw new Error(
          '[LEARNING_STALE_PAYLOAD] Detached candidate differs from durable candidate'
        );
      if (input.curation && JSON.stringify(input.curation) !== JSON.stringify(candidate.curation)) {
        if (
          input.expectedCandidate &&
          candidate.curation &&
          input.expectedPayloadDigest === undefined
        )
          throw new Error(
            '[LEARNING_STALE_PAYLOAD] Existing curation must be changed with compare-and-set'
          );
        if (candidate.status !== 'queued')
          throw new Error('[LEARNING_APPROVAL_IMMUTABLE] Only a queued draft can be curated');
        candidate = updateMemoryPromotionCandidateStatusUnlocked({
          candidateId: input.candidateId,
          scope,
          status: 'queued',
          expectedPayloadDigest: digest,
          curation: input.curation,
        })!;
      }
      const validation = validateMemoryPromotionCandidate(candidate);
      if (!validation.valid)
        throw new Error('[LEARNING_CURATION_INVALID] ' + validation.errors.join('; '));
      if (
        candidate.curation &&
        (candidate.curation.evidence_refs.length === 0 ||
          candidate.curation.evidence_refs.some((ref) => !candidate.evidence_refs.includes(ref)))
      )
        throw new Error('[LEARNING_CURATION_INVALID] Curation must select original evidence refs');
      assertScopedLearningReviewUnchanged(candidate, candidate);
      return open(candidate);
    })
  );
}

export function queueMissionMemoryPromotionCandidate(input: {
  missionId: string;
  missionType?: string;
  tier: MemoryCandidateTier;
  summary: string;
  evidenceRefs: Array<string | MemoryEvidenceRef>;
  scope?: MemoryScopeEnvelope;
  candidateId?: string;
}): MemoryCandidate {
  const assessment = assessMissionMemoryCandidate({
    missionId: input.missionId,
    missionType: input.missionType,
    summary: input.summary,
    evidenceCount: Array.isArray(input.evidenceRefs) ? input.evidenceRefs.length : 0,
    tier: input.tier,
  });
  if (!assessment.eligible) {
    throw new Error(`Mission memory candidate not eligible: ${assessment.reason}`);
  }
  const candidate = createMemoryPromotionCandidate({
    sourceType: 'mission',
    sourceRef: `mission:${input.missionId}`,
    proposedMemoryKind: assessment.proposedKind,
    summary: input.summary,
    evidenceRefs: input.evidenceRefs,
    sensitivityTier: input.tier,
    proposerMissionId: input.missionId,
    ...(input.candidateId ? { candidateId: input.candidateId } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
  });
  enqueueMemoryPromotionCandidate(candidate);
  return candidate;
}

export function memoryPromotionQueuePath(scope?: MemoryScopeEnvelope): string {
  return resolveQueuePath(scope);
}
