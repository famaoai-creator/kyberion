import { randomUUID } from 'node:crypto';
import { withLockSync } from '../foundation/lock-utils.js';
import {
  createKnowledgeDeliverySnapshot,
  knowledgeAttributionScopeKey,
  knowledgeTextSha256,
  validKnowledgeDeliverySnapshot,
  type KnowledgeDeliverySnapshot,
} from './knowledge-delivery-snapshot.js';
import { appendJsonLine, readJsonLines } from '../foundation/json.js';
import { streamJsonLines } from '../storage/jsonl-read.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
/**
 * KP-05: knowledge delivery telemetry + task_result knowledge_feedback
 * aggregation — the return half of the loop KP-01 opened up.
 *
 * `provisionTaskKnowledge` (task-knowledge-provisioning.ts) is the single
 * entry point that resolves + renders knowledge for a task; every call that
 * actually delivers `knowledge_hints` reports it here via
 * `recordKnowledgeDelivery`. When a worker's `task_result` later reports
 * `knowledge_feedback` (mission-orchestration-worker.ts,
 * `obtainTaskResultResponse`), `recordKnowledgeUsageFeedback` folds
 * used/not_used counts into the same per-path aggregate and enqueues
 * `missing_topics` as knowledge-gap candidates on the existing
 * memory-promotion queue (KM-03).
 *
 * Conventions deliberately mirrored from `./feedback-loop.ts`: secure-io
 * only, `pathResolver.shared('runtime/feedback-loop/...')`, read-modify-write
 * JSON for the aggregate (not a database), and an env override for hermetic
 * per-test isolation (same shape as `KYBERION_MEMORY_QUEUE_PATH` in
 * `./memory-promotion-queue.ts`).
 *
 * See docs/developer/improvement-plans-2026-07/
 * TASK_KNOWLEDGE_PROVISIONING_PLAN_2026-07-25.ja.md §KP-05.
 */

import { getRegisteredEnvText } from '../foundation/env.js';
import * as path from 'node:path';
import { nowIso } from '../foundation/time.js';
import { logger } from '../core.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReaddir,
} from '../secure-io.js';
import {
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
} from './memory-promotion-queue.js';
import type { TaskResultKnowledgeFeedback } from '../surface/channel-surface-types.js';
import { assertMemoryScope, type MemoryScopeEnvelope } from './memory-scope.js';
import { physicalScopedPath } from '../storage/physical-namespace.js';
import {
  isSharedConfidentialOwner,
  KNOWLEDGE_CONFIDENTIAL_PREFIX,
} from '../governance/shared-scope-prefixes.js';
import {
  recordKnowledgeProblem,
  recordKnowledgeReuseObservation,
} from './knowledge-verification.js';
import {
  loadKnowledgeUsageAggregateAtPath,
  writeKnowledgeUsageAggregateAtPath,
  type KnowledgeUsageAggregateEntry,
} from './knowledge-usage-aggregate.js';

export type { KnowledgeUsageAggregateEntry } from './knowledge-usage-aggregate.js';

export interface DeliveredKnowledgeRef {
  path: string;
  score?: number;
  title?: string;
  snapshot?: KnowledgeDeliverySnapshot;
  delivery_id?: string;
  scope_context?: MemoryScopeEnvelope;
}

export interface KnowledgeDeliveryRecord {
  delivery_id?: string;
  mission_id: string;
  task_id?: string;
  team_role?: string;
  /**
   * Who received the refs: a dispatch recipient (`agent`, `subagent`,
   * `reviewer`, …), an operator surface (`operator_cli`), an explicit session
   * recall (`cli_session`, `mcp_session`), or prompt-time recall into a direct
   * host session (`host_session`, host-session-recall.ts: mission id
   * `session:<host>-<id>`, task id `<host>-<id>`).
   */
  recipient_kind?: string;
  delivered_at: string;
  refs: DeliveredKnowledgeRef[];
  scope_context?: MemoryScopeEnvelope;
  scope_disposition?: 'canonical' | 'unscoped-legacy';
}

export interface HumanKnowledgeFeedback {
  document_path: string;
  verdict: 'useful' | 'stale' | 'wrong' | 'not_useful';
  reason?: string;
  actor?: string;
  source?: string;
  scope?: MemoryScopeEnvelope;
}

export interface SlackKnowledgeReactionInput {
  reaction: string;
  document_path: string;
  actor?: string;
  channel?: string;
  message_ts?: string;
  tenant_slug?: string;
}

/** Map an inbound Slack reaction to the same governed human-feedback record used by UI/MCP. */
export function recordSlackKnowledgeReaction(
  input: SlackKnowledgeReactionInput
): string | undefined {
  const reaction = input.reaction.trim().toLowerCase();
  const verdict = ['thumbsup', '+1', 'white_check_mark', 'heavy_check_mark'].includes(reaction)
    ? 'useful'
    : ['thumbsdown', '-1', 'x', 'heavy_multiplication_x'].includes(reaction)
      ? 'not_useful'
      : undefined;
  if (!verdict) return undefined;
  const documentPath = input.document_path.trim();
  const isConfidential = documentPath.startsWith('knowledge/confidential/');
  return recordHumanKnowledgeFeedback({
    document_path: documentPath,
    verdict,
    actor: input.actor,
    source: `slack:reaction:${input.channel || 'unknown'}:${input.message_ts || 'unknown'}`,
    ...(input.tenant_slug || isConfidential
      ? {
          scope: {
            tier: isConfidential ? ('confidential' as const) : ('public' as const),
            ...(input.tenant_slug ? { tenant_slug: input.tenant_slug } : {}),
          },
        }
      : {}),
  });
}

export interface KnowledgeGapRecord {
  topic: string;
  source_ref: string;
  recorded_at: string;
  scope?: MemoryScopeEnvelope;
}

export interface KnowledgeFeedbackCap {
  max_usage_entries: number;
  max_usage_bytes: number;
}

const DEFAULT_KNOWLEDGE_FEEDBACK_CAP: KnowledgeFeedbackCap = {
  max_usage_entries: 10_000,
  max_usage_bytes: 10 * 1024 * 1024,
};

/** Prompt-time recall into direct host sessions (host-session-recall.ts). */
export interface HostSessionRecallPolicy {
  enabled: boolean;
  /** Items injected per prompt at most. */
  max_items: number;
  /** Items injected per host session at most; then recall is skipped (`session_cap`). */
  max_per_session: number;
  /** Recall budget from hook start; past it nothing is injected or recorded. */
  deadline_ms: number;
  /**
   * A record is injected only when one matched query term is rare: present in
   * at most this share of the promoted records (at least one record), and in
   * the record's title, tags or gist sentence.
   */
  rare_term_max_df_ratio: number;
}

export const DEFAULT_HOST_SESSION_RECALL_POLICY: HostSessionRecallPolicy = {
  enabled: true,
  max_items: 3,
  max_per_session: 12,
  deadline_ms: 800,
  rare_term_max_df_ratio: 0.03,
};

interface KnowledgeFeedbackPolicyFile {
  version?: string;
  description?: string;
  defaults?: Partial<KnowledgeFeedbackCap>;
  tenant_overrides?: Record<string, Partial<KnowledgeFeedbackCap>>;
  host_session_recall?: Partial<HostSessionRecallPolicy>;
}

function feedbackPolicyPath(): string {
  const override = getRegisteredEnvText('KYBERION_KNOWLEDGE_FEEDBACK_POLICY_PATH')?.trim();
  const canonical = pathResolver.knowledge('product/governance/knowledge-feedback-policy.json');
  if (!override) return canonical;
  try {
    return assertSafeRepositoryPath(pathResolver.rootResolve(override), {
      allowMissingLeaf: true,
    });
  } catch (error) {
    logger.warn(`[KP-05] ignoring unsafe knowledge feedback policy override: ${String(error)}`);
    return canonical;
  }
}

const knowledgeFeedbackPolicyCatalog = defineCatalog<KnowledgeFeedbackPolicyFile>({
  id: 'knowledge-feedback-policy',
  path: feedbackPolicyPath,
  schema: pathResolver.knowledge('product/schemas/knowledge-feedback-policy.schema.json'),
});

export function loadKnowledgeFeedbackCap(scope?: MemoryScopeEnvelope): KnowledgeFeedbackCap {
  const filePath = feedbackPolicyPath();
  if (!safeExistsSync(filePath)) return { ...DEFAULT_KNOWLEDGE_FEEDBACK_CAP };
  const parsed = knowledgeFeedbackPolicyCatalog.load();
  const override = scope?.tenant_slug ? parsed.tenant_overrides?.[scope.tenant_slug] : undefined;
  const values = {
    ...DEFAULT_KNOWLEDGE_FEEDBACK_CAP,
    ...(parsed.defaults || {}),
    ...(override || {}),
  };
  return {
    max_usage_entries:
      typeof values.max_usage_entries === 'number' && values.max_usage_entries > 0
        ? Math.floor(values.max_usage_entries)
        : DEFAULT_KNOWLEDGE_FEEDBACK_CAP.max_usage_entries,
    max_usage_bytes:
      typeof values.max_usage_bytes === 'number' && values.max_usage_bytes > 0
        ? Math.floor(values.max_usage_bytes)
        : DEFAULT_KNOWLEDGE_FEEDBACK_CAP.max_usage_bytes,
  };
}

/**
 * Host-session recall settings, defaults filled in. Fail-closed to disabled
 * when the policy file exists but cannot be read: recall is optional.
 */
export function loadHostSessionRecallPolicy(): HostSessionRecallPolicy {
  const defaults = DEFAULT_HOST_SESSION_RECALL_POLICY;
  let block: Partial<HostSessionRecallPolicy> | undefined;
  try {
    if (!safeExistsSync(feedbackPolicyPath())) return { ...defaults };
    block = knowledgeFeedbackPolicyCatalog.load().host_session_recall;
  } catch {
    return { ...defaults, enabled: false };
  }
  const positive = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    enabled: typeof block?.enabled === 'boolean' ? block.enabled : defaults.enabled,
    max_items: positive(block?.max_items, defaults.max_items),
    max_per_session: positive(block?.max_per_session, defaults.max_per_session),
    deadline_ms: positive(block?.deadline_ms, defaults.deadline_ms),
    rare_term_max_df_ratio:
      typeof block?.rare_term_max_df_ratio === 'number' &&
      block.rare_term_max_df_ratio > 0 &&
      block.rare_term_max_df_ratio <= 1
        ? block.rare_term_max_df_ratio
        : defaults.rare_term_max_df_ratio,
  };
}

function scopedRuntimePath(base: string, scope?: MemoryScopeEnvelope, personalSuffix = ''): string {
  if (scope?.tier === 'personal') {
    const canonical = assertMemoryScope(scope);
    if (!canonical.owner_nhi)
      throw new Error(
        '[KNOWLEDGE_FEEDBACK_OWNER_REQUIRED] Personal feedback requires explicit owner_nhi'
      );
    // Runtime overrides and tenant context must never move private feedback to a shared floor.
    return assertSafeRepositoryPath(
      pathResolver.rootResolve(
        path.posix.join(
          'active/personal/owners',
          knowledgeTextSha256(canonical.owner_nhi),
          'feedback-loop',
          knowledgeTextSha256(JSON.stringify(canonical)),
          personalSuffix
        )
      ),
      { allowMissingLeaf: true }
    );
  }
  if (!scope?.tenant_slug) return base;
  const eventScope = {
    ...scope,
    scope_kind: scope.session_id
      ? 'session'
      : scope.task_id
        ? 'task'
        : scope.mission_id
          ? 'mission'
          : scope.project_id
            ? 'project'
            : scope.organization_id
              ? 'organization'
              : 'tenant',
  } as const;
  const rootDir = pathResolver.rootDir();
  const relativeBase = path.relative(rootDir, base).replaceAll('\\', '/');
  const feedbackRoot = 'active/shared/runtime/feedback-loop';
  if (relativeBase === feedbackRoot || relativeBase.startsWith(feedbackRoot + '/')) {
    const suffix = relativeBase.slice(feedbackRoot.length).replace(/^\/+/, '');
    return assertSafeRepositoryPath(
      pathResolver.rootResolve(
        path.posix.join(
          physicalScopedPath(feedbackRoot, eventScope),
          ...(suffix ? suffix.split('/') : [])
        )
      ),
      { allowMissingLeaf: true }
    );
  }
  // Invalid scoped paths fail closed, never retry against the unscoped base.
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(physicalScopedPath(relativeBase, eventScope)),
    { allowMissingLeaf: true }
  );
}

function safeRuntimeOverride(override: string | undefined, fallback: string): string {
  if (override) {
    try {
      return assertSafeRepositoryPath(pathResolver.rootResolve(override), {
        allowMissingLeaf: true,
      });
    } catch (error) {
      logger.warn(`[KP-05] ignoring unsafe runtime path override: ${String(error)}`);
    }
  }
  return assertSafeRepositoryPath(fallback, { allowMissingLeaf: true });
}

function deliveryLogDir(scope?: MemoryScopeEnvelope): string {
  const override = getRegisteredEnvText('KYBERION_KNOWLEDGE_DELIVERY_DIR')?.trim();
  const base = safeRuntimeOverride(
    override,
    pathResolver.shared('runtime/feedback-loop/knowledge-delivery')
  );
  return scopedRuntimePath(base, scope, 'knowledge-delivery');
}

function usageAggregatePath(scope?: MemoryScopeEnvelope): string {
  const override = getRegisteredEnvText('KYBERION_KNOWLEDGE_USAGE_PATH')?.trim();
  const base = safeRuntimeOverride(
    override,
    pathResolver.shared('runtime/feedback-loop/knowledge-usage/usage.json')
  );
  if (scope?.tier === 'personal')
    return scopedRuntimePath(base, scope, 'knowledge-usage/usage.json');
  if (!scope?.tenant_slug) return base;
  // The aggregate is a tenant-level ranking signal (weight proposals, curation
  // and usage_yield all read it per tenant). Writers sit at mission or task
  // scope, so partitioning by the full chain left every reader looking at a
  // file no writer touched. The JSONL delivery log keeps the full chain.
  const tenantScope: MemoryScopeEnvelope = { tier: scope.tier, tenant_slug: scope.tenant_slug };
  const directory = scopedRuntimePath(path.dirname(base), tenantScope);
  return assertSafeRepositoryPath(path.join(directory, path.basename(base)), {
    allowMissingLeaf: true,
  });
}

export function knowledgeDeliveryLogDir(scope?: MemoryScopeEnvelope): string {
  return deliveryLogDir(scope);
}

export function knowledgeUsageAggregatePath(scope?: MemoryScopeEnvelope): string {
  return usageAggregatePath(scope);
}

/**
 * Per-host-session recall ledgers (host-session-recall.ts). Inside the
 * feedback-loop partition, so tenant offboarding and retention cover them
 * with the rest of the scope's feedback state.
 */
export function knowledgeSessionLedgerDir(scope?: MemoryScopeEnvelope): string {
  const feedbackDir = getRegisteredEnvText('KYBERION_KNOWLEDGE_FEEDBACK_DIR')?.trim();
  const base = safeRuntimeOverride(feedbackDir, pathResolver.shared('runtime/feedback-loop'));
  if (scope?.tier === 'personal') return scopedRuntimePath(base, scope, 'session-ledger');
  return assertSafeRepositoryPath(path.join(scopedRuntimePath(base, scope), 'session-ledger'), {
    allowMissingLeaf: true,
  });
}

function scopedFeedbackPath(
  kind: 'human' | 'gaps' | 'usage' | 'opened',
  scope?: MemoryScopeEnvelope
): string {
  const feedbackDir = getRegisteredEnvText('KYBERION_KNOWLEDGE_FEEDBACK_DIR')?.trim();
  const base = safeRuntimeOverride(feedbackDir, pathResolver.shared('runtime/feedback-loop'));
  const scopedDirectory = scopedRuntimePath(base, scope);
  return assertSafeRepositoryPath(path.join(scopedDirectory, `knowledge-${kind}.jsonl`), {
    allowMissingLeaf: true,
  });
}

function ensureRegularFeedbackFile(filePath: string): void {
  if (safeExistsSync(filePath) && !safeLstat(filePath).isFile()) {
    throw new Error(
      `[KNOWLEDGE_FEEDBACK_INVALID] feedback log must be a regular file: ${filePath}`
    );
  }
}

export function recordHumanKnowledgeFeedback(input: HumanKnowledgeFeedback): string {
  const documentPath = input.document_path.trim();
  if (!documentPath) throw new Error('[KNOWLEDGE_FEEDBACK_INVALID] document_path is required');
  const logicalPath = documentPath.replaceAll('\\', '/');
  if (logicalPath.startsWith('/') || logicalPath.split('/').includes('..')) {
    throw new Error('[KNOWLEDGE_FEEDBACK_INVALID] document_path must be repository-relative');
  }
  if (logicalPath.startsWith(KNOWLEDGE_CONFIDENTIAL_PREFIX)) {
    const owner = logicalPath.slice(KNOWLEDGE_CONFIDENTIAL_PREFIX.length).split('/')[0];
    if (!input.scope?.tenant_slug) {
      throw new Error(
        '[SCOPE_CONTEXT_INVALID] Confidential knowledge feedback requires a resolved tenant scope'
      );
    }
    if (owner !== input.scope.tenant_slug && !isSharedConfidentialOwner(owner)) {
      throw new Error(
        `[SCOPE_CONTEXT_INVALID] Knowledge feedback path belongs to tenant '${owner}', not '${input.scope.tenant_slug}'`
      );
    }
  }
  const record = {
    document_path: documentPath,
    verdict: input.verdict,
    ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    ...(input.actor?.trim() ? { actor: input.actor.trim() } : {}),
    ...(input.source?.trim() ? { source: input.source.trim() } : {}),
    recorded_at: nowIso(),
    ...(input.scope ? { scope: input.scope } : {}),
  };
  const target = scopedFeedbackPath('human', input.scope);
  const dir = path.dirname(target);
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  ensureRegularFeedbackFile(target);
  appendJsonLine(target, record);
  // The verification ledger has no owner partition. Keep personal reports only
  // in the owner-scoped receipt and aggregate until that sink supports owners.
  if (
    input.scope?.tier !== 'personal' &&
    (input.verdict === 'wrong' || input.verdict === 'stale')
  ) {
    recordKnowledgeProblem({
      documentPath,
      kind: input.verdict,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.scope?.tenant_slug
        ? { scope: { tier: input.scope.tier, tenant_slug: input.scope.tenant_slug } }
        : {}),
      at: record.recorded_at,
    });
  }
  bumpUsageAggregate(
    documentPath,
    input.verdict === 'useful' ? { used_count: 1 } : { not_used_count: 1 },
    record.recorded_at,
    input.scope
  );
  return target;
}

export function recordKnowledgeGap(input: {
  topic: string;
  sourceRef: string;
  scope?: MemoryScopeEnvelope;
  promoteOnCluster?: boolean;
}): string | undefined {
  const topic = input.topic.trim();
  const sourceRef = input.sourceRef.trim();
  if (!topic || !sourceRef) return undefined;
  const record: KnowledgeGapRecord = {
    topic,
    source_ref: sourceRef,
    recorded_at: nowIso(),
    ...(input.scope ? { scope: input.scope } : {}),
  };
  const target = scopedFeedbackPath('gaps', input.scope);
  const dir = path.dirname(target);
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  ensureRegularFeedbackFile(target);
  let priorCount = 0;
  if (safeExistsSync(target)) {
    try {
      priorCount = readJsonLines<KnowledgeGapRecord>(target, { onMalformed: 'skip' }).filter(
        (row) =>
          row.topic === topic &&
          JSON.stringify(row.scope || {}) === JSON.stringify(input.scope || {})
      ).length;
    } catch {
      priorCount = 0;
    }
  }
  appendJsonLine(target, record);
  if (input.promoteOnCluster && priorCount + 1 === 3) {
    try {
      const candidate = createMemoryPromotionCandidate({
        sourceType: 'task_session',
        sourceRef,
        kind: 'hint',
        proposedMemoryKind: 'clarification_prompt',
        summary: `Repeated scoped knowledge gap (3 observations): ${topic}`,
        evidenceRefs: [sourceRef, target],
        sensitivityTier: 'confidential',
        ratificationRequired: true,
        ...(input.scope
          ? {
              scope: {
                // Source scope is not the conservative destination sensitivity tier.
                ...input.scope,
                promotion_policy: 'same_scope' as const,
                provenance_refs: [sourceRef, target],
              },
            }
          : {}),
      });
      enqueueMemoryPromotionCandidate(candidate);
    } catch (error: any) {
      logger.warn(
        `[KP-05] Failed to enqueue clustered knowledge gap: ${error?.message ?? String(error)}`
      );
    }
  }
  return target;
}

function normalizeRefs(refs: DeliveredKnowledgeRef[]): DeliveredKnowledgeRef[] {
  const seen = new Set<string>();
  const normalized: DeliveredKnowledgeRef[] = [];
  for (const ref of refs) {
    const p = String(ref?.path || '').trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    normalized.push({
      path: p,
      ...(typeof ref.score === 'number' ? { score: ref.score } : {}),
      ...(ref.title ? { title: String(ref.title).trim() } : {}),
      ...(validKnowledgeDeliverySnapshot(ref.snapshot)
        ? { snapshot: createKnowledgeDeliverySnapshot({ ...ref.snapshot }) }
        : {}),
    });
  }
  return normalized;
}

function normalizeTopicList(value: string[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    const trimmed = String(item || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function loadUsageAggregate(scope?: MemoryScopeEnvelope): KnowledgeUsageAggregateEntry[] {
  const filePath = usageAggregatePath(scope);
  try {
    return loadKnowledgeUsageAggregateAtPath(filePath);
  } catch {
    return [];
  }
}

function saveUsageAggregate(
  entries: KnowledgeUsageAggregateEntry[],
  scope?: MemoryScopeEnvelope
): void {
  const filePath = usageAggregatePath(scope);
  writeKnowledgeUsageAggregateAtPath(filePath, entries);
}

/**
 * Read-modify-write one path's counters into the shared usage aggregate.
 * Not exported: `recordKnowledgeDelivery` / `recordKnowledgeUsageFeedback`
 * are the only callers, so every counter mutation stays paired with the
 * event that justified it.
 */
function bumpUsageAggregate(
  documentPath: string,
  delta: UsageDelta,
  at: string,
  scope?: MemoryScopeEnvelope
): void {
  bumpUsageAggregateBatch([documentPath], delta, at, scope);
}

/** The same delta for several paths: one lock, one read and at most one rewrite. */
function bumpUsageAggregateBatch(
  documentPaths: readonly string[],
  delta: Parameters<typeof bumpUsageAggregate>[1],
  at: string,
  scope?: MemoryScopeEnvelope,
  lockTimeoutMs?: number
): void {
  if (documentPaths.length === 0) return;
  withUsageAggregateLock(
    scope,
    () => {
      const entries = loadKnowledgeUsageAggregateAtPath(usageAggregatePath(scope));
      let changed = false;
      for (const documentPath of documentPaths) {
        if (applyBoundedUsageDelta(entries, documentPath, delta, at, scope)) changed = true;
      }
      if (changed) saveUsageAggregate(entries, scope);
    },
    lockTimeoutMs
  );
}

function applyBoundedUsageDelta(
  entries: KnowledgeUsageAggregateEntry[],
  documentPath: string,
  delta: Parameters<typeof applyUsageDelta>[2],
  at: string,
  scope?: MemoryScopeEnvelope
): boolean {
  const index = entries.findIndex((entry) => entry.document_path === documentPath);
  const previous = entries[index];
  applyUsageDelta(entries, documentPath, delta, at, scope);
  if (withinUsageAggregateCap(entries, scope)) return true;
  if (previous) entries[index] = previous;
  else entries.pop();
  logger.warn('[KP-05] usage aggregate capacity reached — next: review feedback policy capacity');
  return false;
}

/**
 * Counter deltas. Every counter here is paired with the event writer that
 * justifies it: delivered ← `recordKnowledgeDelivery`, used / not_used ←
 * the usage receipts, opened ← `recordKnowledgeOpened`.
 */
type UsageDelta = Partial<
  Pick<
    KnowledgeUsageAggregateEntry,
    'delivered_count' | 'used_count' | 'not_used_count' | 'opened_count'
  >
>;

function applyUsageDelta(
  entries: KnowledgeUsageAggregateEntry[],
  documentPath: string,
  delta: UsageDelta,
  at: string,
  scope?: MemoryScopeEnvelope
): KnowledgeUsageAggregateEntry {
  // Advisory tenant-level ranking only. Exact attribution belongs to scoped receipts.
  const aggregateScope = scope?.tenant_slug
    ? { tier: scope.tier, tenant_slug: scope.tenant_slug }
    : scope
      ? { tier: scope.tier }
      : undefined;
  const index = entries.findIndex((entry) => entry.document_path === documentPath);
  if (index >= 0) {
    const current = entries[index];
    entries[index] = {
      ...current,
      ...(scope ? { scope_context_key: knowledgeAttributionScopeKey(aggregateScope) } : {}),
      delivered_count: current.delivered_count + (delta.delivered_count || 0),
      used_count: current.used_count + (delta.used_count || 0),
      not_used_count: current.not_used_count + (delta.not_used_count || 0),
      occurrences: current.occurrences + 1,
      last_seen: current.last_seen > at ? current.last_seen : at,
      ...(delta.delivered_count && (!current.last_delivered_at || at > current.last_delivered_at)
        ? { last_delivered_at: at }
        : {}),
      ...(delta.used_count && (!current.last_used_at || at > current.last_used_at)
        ? { last_used_at: at }
        : {}),
      ...(delta.opened_count
        ? {
            opened_count: (current.opened_count ?? 0) + delta.opened_count,
            ...(!current.last_opened_at || at > current.last_opened_at
              ? { last_opened_at: at }
              : {}),
          }
        : {}),
    };
  } else {
    entries.push({
      document_path: documentPath,
      ...(scope ? { scope_context_key: knowledgeAttributionScopeKey(aggregateScope) } : {}),
      delivered_count: delta.delivered_count || 0,
      used_count: delta.used_count || 0,
      not_used_count: delta.not_used_count || 0,
      occurrences: 1,
      last_seen: at,
      ...(delta.delivered_count ? { last_delivered_at: at } : {}),
      ...(delta.used_count ? { last_used_at: at } : {}),
      ...(delta.opened_count ? { opened_count: delta.opened_count, last_opened_at: at } : {}),
    });
  }
  return entries[index < 0 ? entries.length - 1 : index]!;
}

function withinUsageAggregateCap(
  entries: KnowledgeUsageAggregateEntry[],
  scope?: MemoryScopeEnvelope
): boolean {
  const cap = loadKnowledgeFeedbackCap(scope);
  return (
    entries.length <= cap.max_usage_entries &&
    Buffer.byteLength(JSON.stringify(entries, null, 2), 'utf8') <= cap.max_usage_bytes
  );
}

function withUsageAggregateLock<T>(
  scope: MemoryScopeEnvelope | undefined,
  run: () => T,
  timeoutMs?: number
): T {
  const aggregatePath = usageAggregatePath(scope);
  const resource = scope?.tier === 'personal' ? knowledgeTextSha256(aggregatePath) : aggregatePath;
  return timeoutMs === undefined
    ? withLockSync('knowledge-usage:' + resource, run)
    : withLockSync('knowledge-usage:' + resource, run, Math.max(0, Math.floor(timeoutMs)));
}

/**
 * Record that `provisionTaskKnowledge` delivered `refs` to a task. No-op
 * (returns undefined) when there is nothing to record — most tasks resolve
 * without knowledge hints and should not grow the delivery log.
 *
 * KP-05 acceptance 1 (done): `mission-orchestration-worker.ts` now opens a
 * `mission_task_dispatch` TraceContext span around every task dispatch
 * (single-shot via `dispatchPlannedMissionTaskCore`, goal-driven via
 * `dispatchGoalDrivenMissionTask`) and attaches this call's returned
 * `deliveredKnowledgeRefs` to it via `attachDeliveredKnowledgeRefs`
 * (`TraceContext.addKnowledgeRef` for paths + a `knowledge_delivered` event
 * carrying per-ref scores, since the trace schema's `knowledgeRefs` field is
 * `string[]`-only). The span is persisted through the same `persistTrace`
 * JSONL store actuator/pipeline traces use (`src/trace.ts`). The delivery
 * log below remains the durable, queryable record independent of trace
 * retention/rotation.
 */
export function recordKnowledgeDelivery(input: {
  missionId: string;
  taskId?: string;
  teamRole?: string;
  recipientKind?: string;
  refs: DeliveredKnowledgeRef[];
  scope?: MemoryScopeEnvelope;
  /**
   * Longest wait for the usage-aggregate lock (default: the lock's own).
   * Deadline-bound callers pass their remaining budget.
   */
  aggregateLockTimeoutMs?: number;
}):
  | {
      deliveryRecordPath: string;
      refs: DeliveredKnowledgeRef[];
      /** False when the receipt row was written but the derived counters were not. */
      derivedUpdated: boolean;
    }
  | undefined {
  const deliveryId = randomUUID();
  const refs = normalizeRefs(input.refs || []).map((ref) => ({
    ...ref,
    delivery_id: deliveryId,
    ...(input.scope ? { scope_context: { ...input.scope } } : {}),
  }));
  if (refs.length === 0) return undefined;

  const dir = deliveryLogDir(input.scope);
  if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
  const now = nowIso();
  const day = now.slice(0, 10);
  const filePath = path.join(dir, `delivery-${day}.jsonl`);
  const record: KnowledgeDeliveryRecord = {
    delivery_id: deliveryId,
    mission_id: input.missionId,
    ...(input.taskId ? { task_id: input.taskId } : {}),
    ...(input.teamRole ? { team_role: input.teamRole } : {}),
    ...(input.recipientKind ? { recipient_kind: input.recipientKind } : {}),
    delivered_at: now,
    refs,
    ...(input.scope
      ? { scope_context: input.scope, scope_disposition: 'canonical' as const }
      : { scope_disposition: 'unscoped-legacy' as const }),
  };

  try {
    ensureRegularFeedbackFile(filePath);
    appendJsonLine(filePath, record);
  } catch (error: any) {
    // Delivery telemetry must never block task dispatch (fail-open, same
    // contract as the rest of the feedback loop — see runFeedbackLoop).
    logger.warn(`[KP-05] Failed to record knowledge delivery: ${error?.message ?? String(error)}`);
    return undefined;
  }

  // The receipt row is the durable fact; once it exists the delivery is
  // returned, so a caller never re-delivers against an orphan receipt. The
  // reuse observation and usage counters are derived and best-effort.
  let derivedUpdated = true;
  try {
    recordKnowledgeReuseObservation({
      documentSnapshots: refs,
      receiptId: knowledgeTextSha256(deliveryId),
      kind: 'delivered',
      scope: input.scope,
      at: now,
    });
    bumpUsageAggregateBatch(
      refs.map((ref) => ref.path),
      { delivered_count: 1 },
      now,
      input.scope,
      input.aggregateLockTimeoutMs
    );
  } catch (error) {
    derivedUpdated = false;
    logger.warn(
      `[KP-05] delivery receipt recorded but usage counters not updated — ${error instanceof Error ? error.message : String(error)} | next: inspect the usage aggregate and its lock | evidence: ${filePath}`
    );
  }

  return { deliveryRecordPath: filePath, refs, derivedUpdated };
}

/** One `knowledge-opened.jsonl` row: a delivered record was opened by its recipient. */
export interface KnowledgeOpenedRecord {
  mission_id: string;
  task_id: string;
  recipient_kind: string;
  document_path: string;
  snapshot_sha?: string;
  delivery_id?: string;
  opened_at: string;
  scope_context: MemoryScopeEnvelope;
}

/**
 * Record that the recipient of a delivery opened (read) one delivered record:
 * a scoped `knowledge-opened.jsonl` row and, paired with it under the
 * aggregate lock, `opened_count` / `last_opened_at`. Opening is not using: no
 * used counter moves. Once per recipient, task, record and version: the row
 * is the key — counter first, row second, so an existing row was counted and
 * a retry after a failure before the row counts once (`already_recorded`
 * otherwise). Throws on failure; callers on a hook path swallow it.
 */
export function recordKnowledgeOpened(input: {
  missionId: string;
  taskId: string;
  recipientKind: string;
  documentPath: string;
  snapshotSha?: string;
  deliveryId?: string;
  scope: MemoryScopeEnvelope;
  at?: string;
  /** Longest wait for the aggregate lock (hook callers keep it short). */
  lockTimeoutMs?: number;
}): { openedRecordPath: string; at: string; status: 'recorded' | 'already_recorded' } {
  const at = input.at ?? nowIso();
  const target = scopedFeedbackPath('opened', input.scope);
  return withUsageAggregateLock(
    input.scope,
    () => {
      safeMkdir(path.dirname(target), { recursive: true });
      ensureRegularFeedbackFile(target);
      for (const prior of streamJsonLines<KnowledgeOpenedRecord>(target, { onMalformed: 'skip' }))
        if (
          prior?.mission_id === input.missionId &&
          prior.task_id === input.taskId &&
          prior.recipient_kind === input.recipientKind &&
          prior.document_path === input.documentPath &&
          (prior.snapshot_sha ?? '') === (input.snapshotSha ?? '')
        )
          return { openedRecordPath: target, at: prior.opened_at, status: 'already_recorded' };
      const row: KnowledgeOpenedRecord = {
        mission_id: input.missionId,
        task_id: input.taskId,
        recipient_kind: input.recipientKind,
        document_path: input.documentPath,
        ...(input.snapshotSha ? { snapshot_sha: input.snapshotSha } : {}),
        ...(input.deliveryId ? { delivery_id: input.deliveryId } : {}),
        opened_at: at,
        scope_context: { ...input.scope },
      };
      const entries = loadKnowledgeUsageAggregateAtPath(usageAggregatePath(input.scope));
      if (applyBoundedUsageDelta(entries, input.documentPath, { opened_count: 1 }, at, input.scope))
        saveUsageAggregate(entries, input.scope);
      appendJsonLine(target, row);
      return { openedRecordPath: target, at, status: 'recorded' };
    },
    input.lockTimeoutMs
  );
}

/** Resolve only receipts persisted for this exact dispatch scope and task. */
function deliveredRefsForFeedback(input: {
  missionId: string;
  taskId?: string;
  scope?: MemoryScopeEnvelope;
  deliveredRefs?: DeliveredKnowledgeRef[];
  recipientKind?: string;
  /** Receipts of these recipient kinds are skipped (they are confirmed elsewhere). */
  excludeRecipientKinds?: readonly string[];
}): DeliveredKnowledgeRef[] {
  const dir = deliveryLogDir(input.scope);
  if (!safeExistsSync(dir)) return [];
  const refs: DeliveredKnowledgeRef[] = [];
  for (const name of safeReaddir(dir).filter((name) =>
    /^delivery-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)
  )) {
    const file = path.join(dir, name);
    ensureRegularFeedbackFile(file);
    for (const record of streamJsonLines<KnowledgeDeliveryRecord>(file, { onMalformed: 'skip' })) {
      if (
        record.mission_id !== input.missionId ||
        record.task_id !== input.taskId ||
        (input.recipientKind && record.recipient_kind !== input.recipientKind) ||
        (record.recipient_kind !== undefined &&
          input.excludeRecipientKinds?.includes(record.recipient_kind)) ||
        knowledgeAttributionScopeKey(record.scope_context) !==
          knowledgeAttributionScopeKey(input.scope)
      )
        continue;
      for (const ref of record.refs || []) {
        if (!record.delivery_id || ref.delivery_id !== record.delivery_id) continue;
        if (
          input.deliveredRefs &&
          !input.deliveredRefs.some(
            (expected) =>
              expected.delivery_id === ref.delivery_id &&
              expected.path === ref.path &&
              expected.snapshot?.sha256 === ref.snapshot?.sha256 &&
              knowledgeAttributionScopeKey(expected.scope_context) ===
                knowledgeAttributionScopeKey(input.scope)
          )
        )
          continue;
        refs.push(ref);
      }
    }
  }
  return refs;
}

/**
 * Read-only: the refs delivered to `missionId` / `taskId` under exactly this
 * scope (and recipient kind, when given). Callers check a writer's
 * preconditions with it before they spend a one-time confirmation.
 */
export function findDeliveredKnowledgeRefs(input: {
  missionId: string;
  taskId?: string;
  scope?: MemoryScopeEnvelope;
  recipientKind?: string;
}): DeliveredKnowledgeRef[] {
  return deliveredRefsForFeedback(input);
}

/**
 * Fold a task_result's `knowledge_feedback` into the usage aggregate and
 * enqueue `missing_topics` as knowledge-gap promotion candidates. Called
 * once per received task_result that actually carries the (optional) field
 * — absent/empty feedback is a no-op.
 */
export function recordKnowledgeUsageFeedback(
  input: Parameters<typeof recordKnowledgeUsageFeedbackUnlocked>[0]
): ReturnType<typeof recordKnowledgeUsageFeedbackUnlocked> {
  try {
    return withUsageAggregateLock(input.scope, () => recordKnowledgeUsageFeedbackUnlocked(input));
  } catch (error) {
    logger.warn(
      '[KP-05] usage receipt not recorded — ' +
        String(error) +
        ' | next: inspect feedback storage and lock contention'
    );
    return { usageUpdated: false, promotionCandidateIds: [] };
  }
}

function recordKnowledgeUsageFeedbackUnlocked(input: {
  missionId: string;
  taskId?: string;
  feedback: TaskResultKnowledgeFeedback | undefined;
  scope?: MemoryScopeEnvelope;
  deliveredRefs?: DeliveredKnowledgeRef[];
  resultId?: string;
  outcome?: 'worker_report_complete' | 'incomplete';
  /**
   * Deliveries of these recipient kinds are not this report's to settle:
   * `host_session` lessons are confirmed by a person inside `kyberion done`.
   */
  excludeRecipientKinds?: readonly string[];
}): {
  usageUpdated: boolean;
  promotionCandidateIds: string[];
  usedRefs?: DeliveredKnowledgeRef[];
  receiptId?: string;
} {
  const feedback = input.feedback;
  if (!feedback) return { usageUpdated: false, promotionCandidateIds: [] };

  let delivered: DeliveredKnowledgeRef[];
  try {
    const refs = deliveredRefsForFeedback(input);
    delivered = refs.filter(
      (ref, index) =>
        refs.findIndex((other) => other.path === ref.path) === index &&
        !refs.some(
          (other) => other.path === ref.path && other.snapshot?.sha256 !== ref.snapshot?.sha256
        )
    );
  } catch {
    delivered = [];
  }
  const allowedPaths = new Set(delivered.map((ref) => ref.path));
  const used = normalizeTopicList(feedback.used).filter((path) => allowedPaths.has(path));
  const notUsed = normalizeTopicList(feedback.not_used).filter(
    (path) => allowedPaths.has(path) && !used.includes(path)
  );
  const usedRefs = delivered.filter((ref) => used.includes(ref.path));
  const receiptId = input.resultId
    ? knowledgeTextSha256(
        JSON.stringify([
          input.missionId,
          input.taskId,
          knowledgeAttributionScopeKey(input.scope),
          input.resultId,
          input.outcome || 'incomplete',
          delivered.map((ref) => [ref.delivery_id, ref.path, ref.snapshot?.sha256]),
        ])
      )
    : undefined;
  const usageLog = scopedFeedbackPath('usage', input.scope);
  if (
    receiptId &&
    readJsonLines<{ receipt_id?: string }>(usageLog, { onMalformed: 'skip' }).some(
      (record) => record.receipt_id === receiptId
    )
  ) {
    return { usageUpdated: false, promotionCandidateIds: [], usedRefs, receiptId };
  }
  const missingTopics = normalizeTopicList(feedback.missing_topics);
  const now = nowIso();

  let usageUpdated = false;
  let receiptRecorded = false;
  try {
    safeMkdir(path.dirname(usageLog), { recursive: true });
    ensureRegularFeedbackFile(usageLog);
    appendJsonLine(usageLog, {
      receipt_id: receiptId,
      mission_id: input.missionId,
      task_id: input.taskId,
      scope_context: input.scope,
      recorded_at: now,
      evidence: 'worker_report',
      outcome: input.outcome || 'incomplete',
      used: usedRefs,
      not_used: delivered.filter((ref) => notUsed.includes(ref.path)),
      rejected_paths: [
        ...normalizeTopicList(feedback.used),
        ...normalizeTopicList(feedback.not_used),
      ].filter((path) => !allowedPaths.has(path)),
      missing_topics: missingTopics,
    });
    receiptRecorded = true;
    if (receiptId)
      recordKnowledgeReuseObservation({
        documentSnapshots: usedRefs,
        receiptId,
        kind: input.outcome || 'incomplete',
        scope: input.scope,
        at: now,
      });
    if (used.length || notUsed.length) {
      const entries = loadKnowledgeUsageAggregateAtPath(usageAggregatePath(input.scope));
      const usedChanges = used.map((documentPath) =>
        applyBoundedUsageDelta(entries, documentPath, { used_count: 1 }, now, input.scope)
      );
      const unusedChanges = notUsed.map((documentPath) =>
        applyBoundedUsageDelta(entries, documentPath, { not_used_count: 1 }, now, input.scope)
      );
      if ([...usedChanges, ...unusedChanges].some(Boolean)) {
        saveUsageAggregate(entries, input.scope);
        usageUpdated = true;
      }
    }
  } catch (error: any) {
    logger.warn(
      `[KP-05] Failed to record knowledge usage feedback: ${error?.message ?? String(error)}`
    );
  }

  const promotionCandidateIds: string[] = [];
  const sourceRef = input.taskId
    ? `mission:${input.missionId}:task:${input.taskId}`
    : `mission:${input.missionId}`;
  for (const topic of missingTopics) {
    try {
      recordKnowledgeGap({ topic, sourceRef, scope: input.scope });
      const candidate = createMemoryPromotionCandidate({
        sourceType: 'task_session',
        sourceRef,
        // Closest existing kind (memory-candidate.schema.json enum) for "a
        // document/topic that was needed but not found" — a prompt to
        // clarify/author knowledge, not yet a validated SOP/heuristic.
        kind: 'hint',
        proposedMemoryKind: 'clarification_prompt',
        summary: `Knowledge gap reported by ${sourceRef}: ${topic}`,
        evidenceRefs: [sourceRef],
        sensitivityTier: 'confidential',
        ratificationRequired: true,
        ...(input.scope
          ? {
              scope: {
                // Preserve the observed source; sensitivityTier describes the destination.
                ...input.scope,
                promotion_policy: 'same_scope' as const,
                provenance_refs: [sourceRef],
              },
            }
          : {}),
      });
      enqueueMemoryPromotionCandidate(candidate);
      promotionCandidateIds.push(candidate.candidate_id);
    } catch (error: any) {
      logger.warn(
        `[KP-05] Failed to enqueue knowledge-gap candidate for "${topic}": ${error?.message ?? String(error)}`
      );
    }
  }

  return {
    usageUpdated,
    promotionCandidateIds,
    usedRefs: receiptRecorded ? usedRefs : [],
    ...(receiptRecorded && receiptId ? { receiptId } : {}),
  };
}

export interface ExplicitKnowledgeUseResult {
  reference: string;
  status:
    'recorded' | 'already_recorded' | 'not_delivered' | 'version_required' | 'retryable_error';
  versions?: string[];
  /**
   * `true` on `recorded` / `already_recorded` when the receipt carries a
   * person's confirmation (`confirmed_by`) — exactly when
   * `confirmed_used_count` counts it; absent otherwise.
   */
  confirmed?: true;
}

/**
 * The person who confirmed a use or non-use (never an agent's self-report):
 * `host_permission_prompt` — they tapped Allow in the host's own dialog for
 * this exact statement; `terminal` — they ran the command themselves, outside
 * an agent session.
 */
export interface KnowledgeUseConfirmation {
  member_id: string;
  method: 'host_permission_prompt' | 'terminal';
}

interface ExplicitUseReceipt {
  receipt_id: string;
  recorded_at: string;
  evidence: 'explicit_use' | 'operator_report';
  mission_id: string;
  reported_task_id: string;
  scope_context: MemoryScopeEnvelope;
  delivery?: { recipientKind: string; taskId?: string };
  used: DeliveredKnowledgeRef[];
  confirmed_by?: KnowledgeUseConfirmation;
}

interface UsageProjectionEvent {
  receipt_id: string;
  document_path: string;
  recorded_at: string;
}

/** Explicit use is an attestation bound to a task and a scoped delivery. */
export function recordExplicitKnowledgeUse(input: {
  missionId: string;
  reportTaskId: string;
  scope: MemoryScopeEnvelope;
  delivery: { recipientKind: string; taskId?: string };
  references: string[];
  /** Set when a person confirmed the use; also counted in `confirmed_used_count`. */
  confirmedBy?: KnowledgeUseConfirmation;
}): ExplicitKnowledgeUseResult[] {
  const references = [...new Set(input.references)];
  try {
    return withUsageAggregateLock(input.scope, () => {
      const delivered = deliveredRefsForFeedback({
        missionId: input.missionId,
        scope: input.scope,
        ...input.delivery,
      });
      const deliveriesByPath = new Map<string, Map<string, DeliveredKnowledgeRef>>();
      for (const ref of delivered) {
        const versions = deliveriesByPath.get(ref.path) ?? new Map<string, DeliveredKnowledgeRef>();
        versions.set(ref.snapshot?.sha256 ?? '', ref);
        deliveriesByPath.set(ref.path, versions);
      }
      const log = scopedFeedbackPath('usage', input.scope);
      ensureRegularFeedbackFile(log);
      const scopeKey = knowledgeAttributionScopeKey(input.scope);
      const historical: ExplicitUseReceipt[] = [];
      for (const row of streamJsonLines<ExplicitUseReceipt>(log, { onMalformed: 'skip' })) {
        if (
          (row?.evidence === 'explicit_use' || row?.evidence === 'operator_report') &&
          row.mission_id === input.missionId &&
          row.reported_task_id === input.reportTaskId &&
          knowledgeAttributionScopeKey(row.scope_context) === scopeKey
        )
          historical.push(row);
      }
      for (const row of historical) {
        if (
          row.evidence !== 'explicit_use' ||
          row.delivery?.recipientKind !== input.delivery.recipientKind ||
          row.delivery?.taskId !== input.delivery.taskId
        )
          continue;
        for (const ref of row.used ?? []) {
          const versions =
            deliveriesByPath.get(ref.path) ?? new Map<string, DeliveredKnowledgeRef>();
          versions.set(ref.snapshot?.sha256 ?? '', ref);
          deliveriesByPath.set(ref.path, versions);
        }
      }
      const receipts = new Map(historical.map((row) => [row.receipt_id, row] as const));
      const legacy = new Set(
        historical
          .filter((row) => row.evidence === 'operator_report')
          .flatMap((row) => row.used ?? [])
          .map((ref) => JSON.stringify([ref.path, ref.snapshot?.sha256]))
      );
      const aggregatePath = usageAggregatePath(input.scope);
      const journal = `${aggregatePath}.explicit.jsonl`;
      ensureRegularFeedbackFile(journal);
      const selectors = references.map((reference) => {
        const match = /^(.*)@([a-f0-9]{64})$/.exec(reference);
        return { reference, documentPath: match?.[1] ?? reference, version: match?.[2] };
      });
      const selectedPaths = new Set(selectors.map((selector) => selector.documentPath));
      const useReceiptId = (documentPath: string, ref: DeliveredKnowledgeRef) =>
        knowledgeTextSha256(
          JSON.stringify([
            'explicit_use',
            scopeKey,
            input.missionId,
            input.reportTaskId,
            documentPath,
            ref.snapshot?.sha256,
          ])
        );
      const selectedReceiptIds = new Set(
        [...selectedPaths].flatMap((documentPath) =>
          [...(deliveriesByPath.get(documentPath)?.values() ?? [])].map((ref) =>
            useReceiptId(documentPath, ref)
          )
        )
      );
      // Only aggregate fields and an opaque receipt key cross into this partition.
      // The scoped receipt retains the task, delivery and evidence.
      type Projection = { count: number; lastUsedAt: string };
      const projectionByReceipt = new Map<string, Projection>();
      const projectionByPath = new Map<string, Projection>();
      const indexEvent = (event: UsageProjectionEvent): Projection => {
        const previous = projectionByReceipt.get(event.receipt_id);
        if (previous !== undefined) return previous;
        const latest = projectionByPath.get(event.document_path);
        const next = {
          count: (latest?.count ?? 0) + 1,
          lastUsedAt:
            latest && latest.lastUsedAt > event.recorded_at ? latest.lastUsedAt : event.recorded_at,
        };
        projectionByPath.set(event.document_path, next);
        if (selectedReceiptIds.has(event.receipt_id))
          projectionByReceipt.set(event.receipt_id, next);
        return next;
      };
      for (const event of streamJsonLines<UsageProjectionEvent>(journal, { onMalformed: 'skip' })) {
        if (event?.receipt_id && selectedPaths.has(event.document_path) && event.recorded_at)
          indexEvent(event);
      }
      const entries = loadKnowledgeUsageAggregateAtPath(aggregatePath);
      const projectedByPath = new Map(
        entries.map((entry) => [entry.document_path, entry.explicit_used_count ?? 0] as const)
      );
      const pending = new Set<string>();
      const results = selectors.map(
        ({ reference, documentPath, version }): ExplicitKnowledgeUseResult => {
          const versions = deliveriesByPath.get(documentPath);
          if (!versions) return { reference, status: 'not_delivered' };
          if (!version && versions.size > 1) {
            return {
              reference,
              status: 'version_required',
              versions: [...versions.keys()].filter(Boolean),
            };
          }
          const ref = version ? versions.get(version) : versions.values().next().value;
          if (!ref) return { reference, status: 'not_delivered' };
          if (legacy.has(JSON.stringify([documentPath, ref.snapshot?.sha256]))) {
            return { reference, status: 'already_recorded' };
          }
          const receiptId = useReceiptId(documentPath, ref);
          const prior = receipts.get(receiptId);
          // The receipt's own confirmation decides, never the caller's: an
          // earlier unconfirmed receipt stays unconfirmed.
          const confirmed = prior ? !!prior.confirmed_by : !!input.confirmedBy;
          const mark = confirmed ? ({ confirmed: true } as const) : {};
          if (pending.has(receiptId)) return { reference, status: 'recorded', ...mark };
          const projected = projectedByPath.get(documentPath) ?? 0;
          let projection = projectionByReceipt.get(receiptId);
          if (projection && projection.count <= projected) {
            return { reference, status: 'already_recorded', ...mark };
          }
          const recordedAt = prior?.recorded_at ?? nowIso();
          if (!prior) {
            safeMkdir(path.dirname(log), { recursive: true });
            appendJsonLine(
              log,
              {
                receipt_id: receiptId,
                recorded_at: recordedAt,
                mission_id: input.missionId,
                reported_task_id: input.reportTaskId,
                scope_context: input.scope,
                evidence: 'explicit_use',
                delivery: input.delivery,
                used: [ref],
                ...(input.confirmedBy ? { confirmed_by: { ...input.confirmedBy } } : {}),
              },
              { leadingNewline: true }
            );
          }
          if (!projection) {
            const event = {
              receipt_id: receiptId,
              document_path: documentPath,
              recorded_at: recordedAt,
            };
            safeMkdir(path.dirname(journal), { recursive: true });
            appendJsonLine(journal, event, { leadingNewline: true });
            projection = indexEvent(event);
          }
          const index = entries.findIndex((entry) => entry.document_path === documentPath);
          const previous = entries[index];
          const applied = previous?.explicit_used_count ?? 0;
          if (projection.count <= applied) return { reference, status: 'recorded', ...mark };
          const entry = applyUsageDelta(
            entries,
            documentPath,
            { used_count: projection.count - applied },
            projection.lastUsedAt,
            input.scope
          );
          entry.explicit_used_count = projection.count;
          if (confirmed)
            entry.confirmed_used_count =
              (entry.confirmed_used_count ?? 0) + projection.count - applied;
          entry.occurrences += projection.count - applied - 1;
          if (!withinUsageAggregateCap(entries, input.scope)) {
            if (previous) entries[index] = previous;
            else entries.pop();
            return { reference, status: 'retryable_error' };
          }
          pending.add(receiptId);
          return { reference, status: 'recorded', ...mark };
        }
      );
      if (pending.size) {
        try {
          saveUsageAggregate(entries, input.scope);
        } catch (error) {
          logger.warn(
            `[KP-05] explicit use could not be projected — ${String(error)} | next: check feedback storage and retry`
          );
          return results.map((result) =>
            result.status === 'recorded' ? { ...result, status: 'retryable_error' } : result
          );
        }
      }
      return results;
    });
  } catch (error) {
    logger.warn(
      `[KP-05] explicit use could not be projected — ${String(error)} | next: check feedback storage and retry`
    );
    return references.map((reference) => ({ reference, status: 'retryable_error' }));
  }
}

/**
 * A person's confirmation that delivered records were not used: one scoped
 * `explicit_not_used` receipt per record and version, idempotent, and
 * `not_used_count` under the same aggregate lock. Records not delivered to
 * this recipient under this scope are refused (`not_delivered`).
 *
 * Counter first, receipt second, and a retry is keyed on the receipt: when
 * the counter cannot be saved nothing is written and every reference is
 * retryable; a receipt that exists was counted.
 */
export function recordExplicitKnowledgeNotUsed(input: {
  missionId: string;
  reportTaskId: string;
  scope: MemoryScopeEnvelope;
  delivery: { recipientKind: string; taskId?: string };
  /** `path@sha256` of each delivered version. */
  references: string[];
  confirmedBy: KnowledgeUseConfirmation;
}): ExplicitKnowledgeUseResult[] {
  const references = [...new Set(input.references)];
  try {
    return withUsageAggregateLock(input.scope, () => {
      const delivered = deliveredRefsForFeedback({
        missionId: input.missionId,
        scope: input.scope,
        ...input.delivery,
      });
      const scopeKey = knowledgeAttributionScopeKey(input.scope);
      const log = scopedFeedbackPath('usage', input.scope);
      ensureRegularFeedbackFile(log);
      const seen = new Set<string>();
      for (const row of streamJsonLines<{ receipt_id?: string; evidence?: string }>(log, {
        onMalformed: 'skip',
      }))
        if (row?.evidence === 'explicit_not_used' && row.receipt_id) seen.add(row.receipt_id);
      const entries = loadKnowledgeUsageAggregateAtPath(usageAggregatePath(input.scope));
      const rows: Record<string, unknown>[] = [];
      const now = nowIso();
      const results = references.map((reference): ExplicitKnowledgeUseResult => {
        const at = reference.lastIndexOf('@');
        const documentPath = at > 0 ? reference.slice(0, at) : reference;
        const version = at > 0 ? reference.slice(at + 1) : undefined;
        const ref = delivered.find(
          (candidate) =>
            candidate.path === documentPath &&
            (version === undefined || candidate.snapshot?.sha256 === version)
        );
        if (!ref) return { reference, status: 'not_delivered' };
        const receiptId = knowledgeTextSha256(
          JSON.stringify([
            'explicit_not_used',
            scopeKey,
            input.missionId,
            input.reportTaskId,
            documentPath,
            ref.snapshot?.sha256,
          ])
        );
        if (seen.has(receiptId)) return { reference, status: 'already_recorded', confirmed: true };
        if (!applyBoundedUsageDelta(entries, documentPath, { not_used_count: 1 }, now, input.scope))
          return { reference, status: 'retryable_error' };
        rows.push({
          receipt_id: receiptId,
          recorded_at: now,
          mission_id: input.missionId,
          reported_task_id: input.reportTaskId,
          scope_context: input.scope,
          evidence: 'explicit_not_used',
          delivery: input.delivery,
          not_used: [ref],
          confirmed_by: { ...input.confirmedBy },
        });
        seen.add(receiptId);
        return { reference, status: 'recorded', confirmed: true };
      });
      if (rows.length === 0) return results;
      saveUsageAggregate(entries, input.scope);
      safeMkdir(path.dirname(log), { recursive: true });
      for (const row of rows) appendJsonLine(log, row, { leadingNewline: true });
      return results;
    });
  } catch (error) {
    logger.warn(
      `[KP-05] confirmed non-use not recorded — ${String(error)} | next: check feedback storage and retry`
    );
    return references.map((reference) => ({ reference, status: 'retryable_error' }));
  }
}

export function loadKnowledgeUsageAggregate(
  scope?: MemoryScopeEnvelope
): KnowledgeUsageAggregateEntry[] {
  return loadUsageAggregate(scope);
}
