import type { StorageDataTier } from '../storage-layout.js';
import { STANCES_DIR } from '../authn/stance-resolver.js';
import * as path from 'node:path';
import { getRegisteredEnvText } from '../foundation/env.js';
import { parseSafeJsonEntriesInput, parseSafeJsonObjectValue } from '../foundation/safe-json.js';
import { readTextFile } from '../foundation/text.js';
import { nowIso } from '../foundation/time.js';
import { createLogger } from '../logger.js';
import * as pathResolver from '../path-resolver.js';
import { hintPartitionDir, legacyHintsDir } from './hint-store.js';
import { sharedReviewRejectionGuidance } from './review-rejection-lessons.js';
import {
  safeExistsSync,
  safeReaddir,
  safeMkdir,
  safeStat,
  safeLstat,
  safeUnlinkSync,
  assertSafeRepositoryPath,
} from '../secure-io.js';
import {
  getEmbeddingBackend,
  cosineSimilarity,
  reciprocalRankFusion,
} from '../reasoning/embedding-backend.js';
import {
  knowledgeMetadataScore,
  loadKnowledgeRankingWeights,
  type KnowledgeRankingMetadata,
  type KnowledgeRankingWeights,
} from './ranking-signals.js';
import { loadKnowledgeUsageAggregateAtPath } from './knowledge-usage-aggregate.js';
import {
  loadKnowledgeIndexCacheAtPath,
  writeKnowledgeIndexCacheAtPath,
  type KnowledgeIndexCache,
  type KnowledgeIndexCacheEntry,
} from './knowledge-index-cache.js';
import {
  loadKnowledgeIndexUsageAtPath,
  writeKnowledgeIndexUsageAtPath,
} from './knowledge-index-usage.js';
import { physicalScopedPath } from '../storage/physical-namespace.js';
import type { ScopeContext } from '../scope-context.js';
import { currentScope, scopeContextKey } from '../scope-context.js';
import { segmentWords } from '../foundation/locale-normalize.js';
import {
  createMemoryEligibilityResolver,
  resolveMemoryEligibility,
  selectIndependentMemory,
} from './memory-provenance.js';
import { sha256Hex } from '../foundation/hash.js';

import {
  assertKnowledgeCardConceptLinks,
  readKnowledgeCardConceptLinks,
} from './card-concept-links.js';
import type { ConceptRef } from './domain-ontology.js';

/**
 * Reactive Knowledge Index v3.0
 *
 * v3 changes over v2:
 * - KnowledgeScope: declare which tiers/domains/tags to index per intent
 * - buildScopedIndex(): scope-keyed disk cache + multi-tier scanning
 *   (public / confidential / personal + customer overlay)
 * - Per-index embedCache (Map on KnowledgeHintIndex) — no module-level sharing
 * - buildKnowledgeIndex() remains as a backward-compat alias for public-only scope
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export interface KnowledgeHint {
  topic: string;
  hint: string;
  source: string;
  /** Exact source bytes read to derive this hint (including cached/chunked hints). */
  source_sha256?: string;
  learning_candidate_id?: string;
  confidence: number;
  review_rejection?: {
    mission_id: string;
    organization_id?: string;
    project_id?: string;
    detail: string;
  };
  tags?: string[];
  tier?: StorageDataTier | 'product';
  customerId?: string;
  /**
   * DA-07: lexical relevance score for the active query. Populated only when
   * the caller opts in via `KnowledgeQueryOptions.includeScores` — existing
   * callers see byte-identical result objects.
   */
  score?: number;
  /**
   * KM-02 body-chunk provenance. Internal chunk entries carry
   * `source = "<doc>#chunkN"` plus parentSource/chunkIndex; aggregated query
   * results are rewritten back to the resolvable document path and expose
   * the winning chunk via matchedChunkIndex. All fields additive.
   */
  parentSource?: string;
  chunkIndex?: number;
  matchedChunkIndex?: number;
  /** Which embedding backend ranked this result (degraded-mode visibility). */
  embeddingBackend?: string;
  /** Shared ranking metadata sourced from markdown frontmatter or taxonomy defaults. */
  last_updated?: string;
  doc_authority?: string;
  scope?: string;
  /** Explicit useful-feedback yield, when already available on a hint. */
  usage_yield?: number;
}

export interface KnowledgeQueryOptions {
  actuator?: string;
  op?: string;
  maxResults?: number;
  /** Scope used by the shared metadata ranker; defaults to global. */
  scope?: string;
  /** Canonical containment scope used by the proximity signal. */
  scopeContext?: ScopeContext;
  /**
   * DA-07: when true, `queryKnowledge` attaches the lexical relevance score
   * to each returned hint (`KnowledgeHint.score`) so callers can merge these
   * results deterministically with other corpora. Opt-in only: omitted keeps
   * the historical result shape untouched.
   */
  includeScores?: boolean;
  /**
   * One memory-eligibility resolver reused across many `queryKnowledge` calls
   * against an unchanged corpus (batch measurement), so provenance state and
   * file hashes are read once instead of once per query. Omitted = a fresh
   * resolver per query, as before.
   */
  eligibilityResolver?: ReturnType<typeof createMemoryEligibilityResolver>;
}

const logger = createLogger('knowledge-index');
const cardSubjects = new WeakMap<
  KnowledgeHint,
  {
    about: readonly ConceptRef[];
    file: string;
    knowledgeBase: string;
    tier: KnowledgeHint['tier'];
    source: string;
    hash: string;
  }
>();
const cardIndexScopeKeys = new WeakMap<
  KnowledgeHintIndex,
  { key: string; members: WeakSet<KnowledgeHint> }
>();
const USAGE_YIELD_CACHE_TTL_MS = 15_000;
const usageYieldCache = new Map<string, { expiresAt: number; values: Map<string, number> }>();

function usageAggregatePath(scope?: ScopeContext): string {
  const resolver = pathResolver as typeof pathResolver & {
    pathResolver?: typeof pathResolver;
  };
  let nestedResolver: typeof pathResolver | undefined;
  try {
    nestedResolver = resolver.pathResolver;
  } catch {
    nestedResolver = undefined;
  }
  let shared: ((subPath?: string) => string) | undefined;
  try {
    const candidate = resolver.shared;
    if (typeof candidate === 'function') shared = candidate.bind(resolver);
  } catch {
    shared = undefined;
  }
  if (!shared) shared = nestedResolver?.shared?.bind(nestedResolver);
  if (!shared) return '';
  const configured = getRegisteredEnvText('KYBERION_KNOWLEDGE_USAGE_PATH')?.trim();
  let base: string;
  if (configured) {
    if (path.isAbsolute(configured)) {
      base = configured;
    } else {
      let rootResolve: ((relativePath: string) => string) | undefined;
      try {
        const candidate = resolver.rootResolve;
        if (typeof candidate === 'function') rootResolve = candidate.bind(resolver);
      } catch {
        rootResolve = undefined;
      }
      base = rootResolve ? rootResolve(configured) : shared(configured);
    }
  } else {
    base = shared('runtime/feedback-loop/knowledge-usage/usage.json');
  }
  try {
    if (!scope?.tenant_slug) {
      return assertSafeRepositoryPath(base, { allowMissingLeaf: true });
    }
    const scopeKind = scope.session_id
      ? 'session'
      : scope.task_id
        ? 'task'
        : scope.mission_id
          ? 'mission'
          : scope.project_id
            ? 'project'
            : scope.organization_id
              ? 'organization'
              : 'tenant';
    const relative = base.replace(/^.*?(?=active\/shared\/runtime)/, '');
    const feedbackRoot = 'active/shared/runtime/feedback-loop';
    const scopedScope = { ...scope, scope_kind: scopeKind } as const;
    const relativeBase = relative.replace(/^\/+/, '');
    const scoped =
      relativeBase === feedbackRoot || relativeBase.startsWith(`${feedbackRoot}/`)
        ? path.posix.join(
            physicalScopedPath(feedbackRoot, scopedScope),
            ...relativeBase
              .slice(feedbackRoot.length)
              .replace(/^\/+/, '')
              .split('/')
              .filter(Boolean)
          )
        : physicalScopedPath(relativeBase, scopedScope);
    let rootResolve: ((relativePath: string) => string) | undefined;
    try {
      const candidate = resolver.rootResolve;
      if (typeof candidate === 'function') rootResolve = candidate.bind(resolver);
    } catch {
      rootResolve = undefined;
    }
    const resolved = rootResolve
      ? rootResolve(scoped)
      : nestedResolver?.rootDir?.()
        ? path.join(nestedResolver.rootDir!(), scoped)
        : scoped;
    return assertSafeRepositoryPath(resolved, { allowMissingLeaf: true });
  } catch {
    // Usage feedback is optional. An invalid external override must not widen
    // the read surface or make knowledge ranking unavailable.
    return '';
  }
}

function loadUsageYieldValues(scope?: ScopeContext): Map<string, number> {
  const values = new Map<string, number>();
  const filePath = usageAggregatePath(scope);
  if (!filePath || !safeExistsSync(filePath)) return values;
  try {
    const entries = loadKnowledgeUsageAggregateAtPath(filePath);
    for (const entry of entries) {
      const row = entry;
      const used = row.used_count;
      const notUsed = row.not_used_count;
      if (used + notUsed > 0) values.set(row.document_path, used / (used + notUsed));
    }
  } catch {
    // Ranking is fail-open when the optional feedback aggregate is absent/corrupt.
  }
  return values;
}

function usageYieldFor(source: string, scope?: ScopeContext): number | undefined {
  const cacheKey = `${getRegisteredEnvText('KYBERION_KNOWLEDGE_USAGE_PATH') || 'default'}:${JSON.stringify(scope || {})}`;
  const now = Date.now();
  let cached = usageYieldCache.get(cacheKey);
  if (!cached || cached.expiresAt <= now) {
    const values = new Map<string, number>();
    for (const [documentPath, yieldValue] of loadUsageYieldValues(scope)) {
      values.set(documentPath, yieldValue);
    }
    cached = { expiresAt: now + USAGE_YIELD_CACHE_TTL_MS, values };
    usageYieldCache.set(cacheKey, cached);
  }
  const parent = source.split('#chunk', 1)[0] || source;
  return cached.values.get(source) ?? cached.values.get(parent);
}

function metadataScore(
  hint: KnowledgeHint,
  options: KnowledgeQueryOptions,
  weights?: KnowledgeRankingWeights,
  nowMs?: number
): number {
  const usageYield =
    hint.usage_yield ?? usageYieldFor(hint.parentSource || hint.source, options.scopeContext);
  return knowledgeMetadataScore(
    {
      ...hint,
      source: hint.source,
      ...(usageYield === undefined ? {} : { usage_yield: usageYield }),
    },
    options.scope,
    weights ?? loadKnowledgeRankingWeights(options.scopeContext),
    nowMs ?? Date.now(),
    options.scopeContext
  );
}

/**
 * Declares the knowledge space a pipeline/intent is allowed to access.
 *
 * The scope hash becomes the disk-cache key:
 *   active/shared/cache/ki-{scopeHash}.json
 *
 * Same scope across missions → shared cached vectors.
 * Different tiers/customer → different file → isolation guaranteed.
 */
export interface KnowledgeScope {
  /**
   * Which tiers to scan. Order is irrelevant; results are merged. A tenant's
   * customer records live in its confidential subtree (S3), so there is no
   * separate customer tier.
   */
  tiers: Array<StorageDataTier | 'product'>;
  /**
   * Restrict 'confidential' scanning to one customer subdirectory.
   * Also activates customer/ overlay for 'personal' tier.
   * If omitted with tier='confidential', all subdirs are scanned.
   */
  customerId?: string;
  /**
   * Limit to these Tier-1 domain subdirectories under each tier root.
   * Defaults to TIER1_SUBDIRS (all).
   */
  domains?: string[];
  /**
   * Pre-filter: only index documents whose tags overlap this set.
   * Reduces embedding corpus for focused intents.
   */
  filterTags?: string[];
  /**
   * Embedding model name — included in the cache key so that switching
   * models automatically invalidates cached vectors.
   */
  embeddingModel?: string;
  /** Canonical containment scope for confidential and personal reads. */
  scopeContext?: ScopeContext;
  /** Explicit authority for system-wide confidential/personal indexing. */
  systemAuthority?: boolean;
  /** Whether the shared confidential/common prefix is in scope. */
  includeCommon?: boolean;
}

export const DEFAULT_SCOPE: KnowledgeScope = { tiers: ['public'] };

// ─── Index class ─────────────────────────────────────────────────────────────

export class KnowledgeHintIndex {
  readonly hints: KnowledgeHint[];
  readonly builtAt: string;
  readonly scope?: KnowledgeScope;
  /** Per-instance embedding cache. Isolated per scope — no cross-tier leakage. */
  readonly embedCache: Map<string, Float32Array>;

  constructor(hints: KnowledgeHint[], scope?: KnowledgeScope) {
    this.hints = hints;
    this.builtAt = nowIso();
    this.scope = scope;
    this.embedCache = new Map();
  }
}

// ─── Module-level cache (legacy — kept for clearKnowledgeEmbedCache compat) ──
const _embedCache = new Map<string, Float32Array>();

// Bound each provider payload by both item count and UTF-8 text size. This is
// a local resource budget, not a claim about any provider's published limit.
const EMBEDDING_BATCH_MAX_ITEMS = 32;
const EMBEDDING_BATCH_MAX_BYTES = 512 * 1024;

async function embedBounded(
  backend: ReturnType<typeof getEmbeddingBackend> & {},
  texts: string[]
): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const text of texts) {
    const size = Buffer.byteLength(text, 'utf8');
    if (size > EMBEDDING_BATCH_MAX_BYTES) {
      throw new Error('Embedding input exceeds the local per-request byte budget');
    }
    if (
      batch.length > 0 &&
      (batch.length >= EMBEDDING_BATCH_MAX_ITEMS || bytes + size > EMBEDDING_BATCH_MAX_BYTES)
    ) {
      vectors.push(...(await backend.embedBatch(batch)));
      batch = [];
      bytes = 0;
    }
    batch.push(text);
    bytes += size;
  }
  if (batch.length > 0) vectors.push(...(await backend.embedBatch(batch)));
  if (vectors.length !== texts.length)
    throw new Error('Embedding backend returned an invalid vector count');
  return vectors;
}

export function clearKnowledgeEmbedCache(): void {
  _embedCache.clear();
}

// ─── Disk-cache helpers ───────────────────────────────────────────────────────

type DiskCacheEntry = KnowledgeIndexCacheEntry;
type DiskCache = KnowledgeIndexCache;

export function computeScopeHash(scope: KnowledgeScope, modelName?: string): string {
  const key = JSON.stringify({
    tiers: [...scope.tiers].sort(),
    customerId: scope.customerId ?? null,
    domains: scope.domains ? [...scope.domains].sort() : null,
    filterTags: scope.filterTags ? [...scope.filterTags].sort() : null,
    model: scope.embeddingModel ?? modelName ?? 'default',
    scopeContext: scope.scopeContext ?? null,
    systemAuthority: scope.systemAuthority === true,
    includeCommon: scope.includeCommon !== false,
  });
  return sha256Hex(key).slice(0, 16);
}

function computeTextHash(text: string): string {
  return sha256Hex(text).slice(0, 12);
}

function cacheDir(): string {
  const override = getRegisteredEnvText('KYBERION_KI_CACHE_DIR')?.trim();
  const root = path.dirname(pathResolver.knowledge());
  const fallback = path.join(root, 'active', 'shared', 'cache');
  if (!override) return assertSafeRepositoryPath(fallback, { allowMissingLeaf: true });
  try {
    const candidate = path.isAbsolute(override) ? override : pathResolver.rootResolve(override);
    return assertSafeRepositoryPath(candidate, { allowMissingLeaf: true });
  } catch {
    // Cache is an optional optimization. Never write to an ungoverned
    // override; use the canonical repository cache instead.
    return assertSafeRepositoryPath(fallback, { allowMissingLeaf: true });
  }
}

function cacheFilePath(scopeHash: string): string {
  return path.join(cacheDir(), `ki-${scopeHash}.json`);
}

// ─── Cache budget (KM-02 Task 1.2: LRU eviction) ─────────────────────────────
//
// ki-*.json files accumulate as scopes and embedding models change (every
// model switch mints a new scope hash and orphans the old file). A sidecar
// usage map records last-use per scope so eviction tracks reads, not just
// writes; files without a usage entry fall back to mtime.

const USAGE_FILE = 'ki-usage.json';
const DEFAULT_CACHE_BUDGET_MB = 200;
const KI_FILE_PATTERN = /^ki-[0-9a-f]{16}\.json$/;

function usageFilePath(): string {
  return path.join(cacheDir(), USAGE_FILE);
}

function loadUsageMap(): Record<string, string> {
  try {
    return loadKnowledgeIndexUsageAtPath(usageFilePath());
  } catch {
    /* corrupt usage map: rebuild from scratch */
    return {};
  }
}

function touchScopeUsage(scopeHash: string): void {
  try {
    const usage = loadUsageMap();
    usage[scopeHash] = nowIso();
    const dir = cacheDir();
    if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
    writeKnowledgeIndexUsageAtPath(usageFilePath(), usage);
  } catch {
    /* usage tracking is best-effort; eviction falls back to mtime */
  }
}

function resolveCacheBudgetBytes(): number {
  const raw = Number(getRegisteredEnvText('KYBERION_KI_CACHE_MAX_MB') || '');
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CACHE_BUDGET_MB;
  return mb * 1024 * 1024;
}

/**
 * Delete least-recently-used ki-*.json cache files until the cache directory
 * fits the budget (KYBERION_KI_CACHE_MAX_MB, default 200MB). Exported for
 * tests and operational use.
 */
export function enforceKnowledgeCacheBudget(): void {
  try {
    const dir = cacheDir();
    if (!safeExistsSync(dir)) return;
    const files = (safeReaddir(dir) as string[]).filter((f) => KI_FILE_PATTERN.test(f));
    const usage = loadUsageMap();
    const stats = files.map((f) => {
      const full = path.join(dir, f);
      const st = safeStat(full);
      const scopeHash = f.slice(3, 19);
      const lastUsed = usage[scopeHash] ? Date.parse(usage[scopeHash]) : st.mtimeMs;
      return { full, scopeHash, size: st.size, lastUsed };
    });
    let total = stats.reduce((sum, s) => sum + s.size, 0);
    const budget = resolveCacheBudgetBytes();
    if (total <= budget) return;

    stats.sort((a, b) => a.lastUsed - b.lastUsed);
    const evictedScopes: string[] = [];
    for (const s of stats) {
      if (total <= budget) break;
      safeUnlinkSync(s.full);
      total -= s.size;
      evictedScopes.push(s.scopeHash);
    }
    if (evictedScopes.length > 0) {
      for (const scope of evictedScopes) delete usage[scope];
      writeKnowledgeIndexUsageAtPath(usageFilePath(), usage);
    }
  } catch {
    /* eviction is best-effort; an oversized cache is not fatal */
  }
}

function loadDiskCache(scopeHash: string): Map<string, { textHash: string; vector: Float32Array }> {
  const result = new Map<string, { textHash: string; vector: Float32Array }>();
  const filePath = cacheFilePath(scopeHash);
  const cache = loadKnowledgeIndexCacheAtPath(filePath);
  if (!cache) return result;
  for (const entry of cache.entries) {
    result.set(entry.source, {
      textHash: entry.textHash,
      vector: new Float32Array(entry.vector),
    });
  }
  touchScopeUsage(scopeHash);
  return result;
}

function saveDiskCache(scopeHash: string, modelName: string, entries: DiskCacheEntry[]): void {
  const filePath = cacheFilePath(scopeHash);
  try {
    const dir = path.dirname(filePath);
    if (!safeExistsSync(dir)) safeMkdir(dir, { recursive: true });
    const cache: DiskCache = {
      scopeHash,
      model: modelName,
      builtAt: nowIso(),
      entries,
    };
    writeKnowledgeIndexCacheAtPath(filePath, cache);
    touchScopeUsage(scopeHash);
    enforceKnowledgeCacheBudget();
  } catch {
    // Cache write failure is non-fatal
  }
}

// ─── Tier-1 subdirectories (public default) ───────────────────────────────────

const TIER1_SUBDIRS = [
  'procedures',
  'architecture',
  'design-patterns',
  'external-wisdom',
  'nonfunctional',
  'organization',
];

// ─── Scope-aware index builder ────────────────────────────────────────────────

/**
 * Build an in-memory knowledge index for the given scope.
 *
 * 1. Scans the declared tier directories for hints (fast, always runs).
 * 2. Loads matching vectors from the scope-keyed disk cache.
 * 3. If an EmbeddingBackend is available, eagerly embeds uncached hints
 *    and writes the updated cache back to disk.
 *
 * Isolation: each (tiers × customerId × domains × model) combination maps to
 * a distinct cache file, so confidential vectors never share storage with
 * public-only indexes.
 */
export async function buildScopedIndex(
  scope: KnowledgeScope = DEFAULT_SCOPE,
  rootDir?: string,
  options: { hydrateEmbeddings?: boolean; linkedCardsOnly?: boolean } = {}
): Promise<KnowledgeHintIndex> {
  const knowledgeBase = rootDir || pathResolver.knowledge();
  const hints: KnowledgeHint[] = [];
  const scopeContext =
    scope.scopeContext ||
    (scope.customerId && scope.customerId !== 'common'
      ? currentScope({ tenant_slug: scope.customerId, tier: 'confidential' })
      : undefined);
  const effectiveScope = scopeContext
    ? {
        ...scope,
        scopeContext,
        ...(scope.includeCommon === false ? { includeCommon: false } : {}),
      }
    : scope;

  const domains = effectiveScope.domains ?? TIER1_SUBDIRS;

  for (const tier of effectiveScope.tiers) {
    switch (tier) {
      case 'public':
        _scanPublicTier(knowledgeBase, domains, hints, options.linkedCardsOnly);
        break;
      case 'product':
        _scanProductTier(knowledgeBase, domains, hints, options.linkedCardsOnly);
        break;
      case 'confidential':
        _scanConfidentialTier(
          knowledgeBase,
          domains,
          effectiveScope.customerId === 'common'
            ? 'common'
            : effectiveScope.scopeContext?.tenant_slug || effectiveScope.customerId,
          hints,
          effectiveScope.systemAuthority === true,
          effectiveScope.customerId === 'common' ? undefined : effectiveScope.scopeContext,
          effectiveScope.includeCommon !== false,
          options.linkedCardsOnly
        );
        break;
      case 'personal':
        _scanPersonalTier(
          knowledgeBase,
          domains,
          effectiveScope.scopeContext?.tenant_slug || effectiveScope.customerId,
          hints,
          effectiveScope.systemAuthority === true,
          options.linkedCardsOnly
        );
        break;
    }
  }

  // Apply tag pre-filter after scanning (cheaper than per-file filter)
  const filteredHints = effectiveScope.filterTags?.length
    ? hints.filter((h) => h.tags?.some((t) => effectiveScope.filterTags!.includes(t)))
    : hints;

  const index = new KnowledgeHintIndex(filteredHints, effectiveScope);
  if (scopeContext) {
    try {
      cardIndexScopeKeys.set(index, {
        key: scopeContextKey(scopeContext),
        members: new WeakSet(filteredHints),
      });
    } catch {
      // A legacy scope may still support lexical reads, but cannot bind a direct lookup.
    }
  }

  // Lexical retrieval validates publication before any optional model use.
  if (!options.linkedCardsOnly && options.hydrateEmbeddings !== false)
    await _hydrateEmbedCache(index, effectiveScope);

  return index;
}

/**
 * Backward-compat alias — builds a public-only index (v2 behaviour).
 * Passes rootDir through for test injection.
 */
export async function buildKnowledgeIndex(rootDir?: string): Promise<KnowledgeHintIndex> {
  return buildScopedIndex(DEFAULT_SCOPE, rootDir);
}

// ─── Embedding cache hydration ────────────────────────────────────────────────

async function _hydrateEmbedCache(index: KnowledgeHintIndex, scope: KnowledgeScope): Promise<void> {
  const backend = getEmbeddingBackend();
  // cacheKey names the vector space; a changed embedding function mints a new
  // scope hash so stale vectors are never mixed with fresh query vectors.
  const modelName = backend ? (backend.cacheKey ?? backend.name) : 'none';
  const scopeHash = computeScopeHash(scope, modelName);

  const diskCache = loadDiskCache(scopeHash);

  const toEmbed: KnowledgeHint[] = [];
  const upToDate: DiskCacheEntry[] = [];

  for (const hint of index.hints) {
    const text = _corpusText(hint);
    const textHash = computeTextHash(text);
    const cached = diskCache.get(hint.source);

    if (cached && cached.textHash === textHash) {
      index.embedCache.set(hint.source, cached.vector);
      upToDate.push({ source: hint.source, textHash, vector: Array.from(cached.vector) });
    } else {
      toEmbed.push(hint);
    }
  }

  if (toEmbed.length === 0 || !backend) return;

  try {
    const vectors = await embedBounded(backend, toEmbed.map(_corpusText));
    const newEntries: DiskCacheEntry[] = [];
    toEmbed.forEach((hint, i) => {
      index.embedCache.set(hint.source, vectors[i]);
      newEntries.push({
        source: hint.source,
        textHash: computeTextHash(_corpusText(hint)),
        vector: Array.from(vectors[i]),
      });
    });

    // Persist merged cache (up-to-date + newly embedded)
    saveDiskCache(scopeHash, modelName, [...upToDate, ...newEntries]);
  } catch {
    // Silent — index still usable for lexical search
  }
}

// ─── Tier scanners ────────────────────────────────────────────────────────────

function _scanPublicTier(
  knowledgeBase: string,
  domains: string[],
  hints: KnowledgeHint[],
  linkedCardsOnly = false
): void {
  // Structured JSON hints
  const hintsDir = path.join(knowledgeBase, 'public/procedures/hints');
  if (!linkedCardsOnly && safeExistsSync(hintsDir)) {
    _loadJsonHints(hintsDir, knowledgeBase, 'public', undefined, hints);
  }

  // Markdown hints across Tier-1 domains
  for (const domain of domains) {
    const dir = path.join(knowledgeBase, 'public', domain);
    if (safeExistsSync(dir)) {
      _scanMarkdownHints(dir, knowledgeBase, 'public', undefined, hints, { linkedCardsOnly });
    }
  }
}

function _scanProductTier(
  knowledgeBase: string,
  domains: string[],
  hints: KnowledgeHint[],
  linkedCardsOnly = false
): void {
  const productRoot = path.join(knowledgeBase, 'product');
  if (!safeExistsSync(productRoot)) return;

  // Structured JSON hints under product/hints if present
  const hintsDir = path.join(productRoot, 'hints');
  if (!linkedCardsOnly && safeExistsSync(hintsDir)) {
    _loadJsonHints(hintsDir, knowledgeBase, 'product', undefined, hints);
  }

  // Closes the ④→① arc of the intent loop: hints auto-extracted from execution
  // traces (persisted by runFeedbackLoop → libs/core/knowledge/feedback-loop.ts) are
  // ingested here so trace-derived lessons re-enter resolution / mission context
  // via queryKnowledge. Without this the feedback loop only ever writes, never
  // reads back (the "溜まるだけで参照されない" failure the concept warns of).
  // D8: only the public partition of the hint store is product-level; the
  // pre-partition legacy directory is read for one release.
  for (const feedbackHintsDir of [hintPartitionDir({ tier: 'public' }), legacyHintsDir()]) {
    if (!linkedCardsOnly && safeExistsSync(feedbackHintsDir)) {
      _loadJsonHints(feedbackHintsDir, knowledgeBase, 'product', undefined, hints);
    }
  }

  // Scan declared domains; fall back to full product root when using TIER1_SUBDIRS default
  if (domains !== TIER1_SUBDIRS) {
    for (const domain of domains) {
      const dir = path.join(productRoot, domain);
      if (safeExistsSync(dir)) {
        _scanMarkdownHints(dir, knowledgeBase, 'product', undefined, hints, { linkedCardsOnly });
      }
    }
  } else {
    _scanMarkdownHints(productRoot, knowledgeBase, 'product', undefined, hints, {
      linkedCardsOnly,
    });
  }
}

function _scanConfidentialTier(
  knowledgeBase: string,
  domains: string[],
  customerId: string | undefined,
  hints: KnowledgeHint[],
  systemAuthority = false,
  scopeContext?: ScopeContext,
  includeCommon = true,
  linkedCardsOnly = false
): void {
  const confidentialRoot = path.join(knowledgeBase, 'confidential');
  // Each root is checked on its own: a tenant-bound reader may see its own
  // subtree without being allowed to stat `confidential/` or `common/`, and a
  // root the reader cannot see is outside its scope, so it contributes nothing.
  const isVisibleRoot = (root: string): boolean => {
    try {
      return safeExistsSync(root);
    } catch (error) {
      logger.debug(
        `[knowledge-index] confidential root not visible to this reader, skipped: ${root} (${
          error instanceof Error ? error.message : String(error)
        })`
      );
      return false;
    }
  };

  const scanRoot = (
    root: string,
    tenant: string | undefined,
    options: { excludeDirectories?: ReadonlySet<string> } = {}
  ): void => {
    if (!isVisibleRoot(root)) return;
    if (domains !== TIER1_SUBDIRS) {
      for (const domain of domains) {
        const dir = path.join(root, domain);
        if (safeExistsSync(dir)) {
          _scanMarkdownHints(dir, knowledgeBase, 'confidential', tenant, hints, {
            ...options,
            linkedCardsOnly,
          });
        }
      }
    } else {
      _scanMarkdownHints(root, knowledgeBase, 'confidential', tenant, hints, {
        ...options,
        linkedCardsOnly,
      });
    }
  };

  const isSafeScopePath = (value: string): boolean =>
    value.split(/[\\/]+/u).every((segment) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(segment));

  // `confidential/common` is the only shared confidential prefix.  It is
  // available to a tenant-scoped reader but never grants access to another
  // tenant's subtree.
  if (includeCommon) scanRoot(path.join(confidentialRoot, 'common'), undefined);

  if (scopeContext?.tenant_slug && customerId === scopeContext.tenant_slug) {
    const entitySegments = [
      scopeContext.tenant_slug,
      ...(scopeContext.organization_id ? ['organizations', scopeContext.organization_id] : []),
      ...(scopeContext.project_id ? ['projects', scopeContext.project_id] : []),
      ...(scopeContext.mission_id ? ['missions', scopeContext.mission_id] : []),
      ...(scopeContext.task_id ? ['tasks', scopeContext.task_id] : []),
      ...(scopeContext.session_id ? ['sessions', scopeContext.session_id] : []),
    ];
    if (entitySegments.every((segment) => !segment.includes('/') && !segment.includes('\\'))) {
      const entityBranches = new Set([
        'organizations',
        'projects',
        'missions',
        'tasks',
        'sessions',
      ]);
      if (entitySegments.length === 1) {
        scanRoot(path.join(confidentialRoot, ...entitySegments), scopeContext.tenant_slug, {
          excludeDirectories: entityBranches,
        });
      } else {
        // A mission/task scope inherits tenant-level documents and the exact
        // entity chain, but must not recurse into sibling organizations,
        // projects, or missions. Scan each authorized prefix with the next
        // containment branches excluded, including at the exact leaf.
        scanRoot(path.join(confidentialRoot, scopeContext.tenant_slug), scopeContext.tenant_slug, {
          excludeDirectories: entityBranches,
        });
        for (let end = 2; end < entitySegments.length; end += 2) {
          const prefix = entitySegments.slice(0, end + 1);
          scanRoot(path.join(confidentialRoot, ...prefix), scopeContext.tenant_slug, {
            excludeDirectories: entityBranches,
          });
        }
      }
      return;
    }
  }

  let customerDirs: string[];
  if (customerId) {
    if (!isSafeScopePath(customerId)) return;
    customerDirs = [customerId];
  } else if (systemAuthority) {
    try {
      customerDirs = safeReaddir(confidentialRoot).filter(
        (e) => !e.startsWith('.') && e !== 'common'
      );
    } catch {
      return;
    }
  } else {
    // Never widen a confidential request to every tenant when no positive
    // tenant authority was supplied.
    return;
  }

  for (const cid of customerDirs) {
    const cidRoot = path.join(confidentialRoot, cid);
    if (!isVisibleRoot(cidRoot)) continue;
    // Confidential dirs have customer-specific structures (design/, financials/,
    // browser-workflows/, etc.) that don't follow public's Tier-1 layout.
    scanRoot(cidRoot, cid);
  }
}

function _scanPersonalTier(
  knowledgeBase: string,
  domains: string[],
  customerId: string | undefined,
  hints: KnowledgeHint[],
  systemAuthority = false,
  linkedCardsOnly = false
): void {
  if (!customerId && !systemAuthority) return;
  // Stance overlay: knowledge/personal/stances/{slug}/ takes precedence over knowledge/personal/
  const customerSlug = customerId ?? '';
  const projectRoot = path.dirname(knowledgeBase);

  const roots: Array<{ dir: string; label: string }> = [];
  if (customerSlug) {
    const customerDir = path.join(projectRoot, STANCES_DIR, customerSlug);
    if (safeExistsSync(customerDir)) {
      roots.push({ dir: customerDir, label: customerSlug });
    }
  }
  const personalDir = path.join(knowledgeBase, 'personal');
  if (systemAuthority && safeExistsSync(personalDir)) {
    roots.push({ dir: personalDir, label: 'personal' });
  }

  // Deduplicate: skip a source path that already appeared from a higher-priority root
  const seenSources = new Set<string>();

  for (const { dir } of roots) {
    const tempHints: KnowledgeHint[] = [];
    _scanMarkdownHints(dir, knowledgeBase, 'personal', customerId, tempHints, { linkedCardsOnly });
    for (const hint of tempHints) {
      if (!seenSources.has(hint.source)) {
        seenSources.add(hint.source);
        hints.push(hint);
      }
    }
  }
}

// ─── Low-level scanners ───────────────────────────────────────────────────────

/**
 * Validate a scanner candidate before reading it. `knowledgeBase` is a
 * fixture-injectable knowledge root, so this checks against its containing
 * project root rather than the process repository root. Every existing
 * component is lstat'ed: lexical containment alone would allow a knowledge
 * entry to escape through a symlink.
 */
function isSafeScannerPath(knowledgeBase: string, candidate: string): boolean {
  const projectRoot = path.resolve(path.dirname(knowledgeBase));
  const absolute = path.resolve(candidate);
  const relative = path.relative(projectRoot, absolute).replaceAll('\\', '/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return false;
  }

  // Structural symlink check on every segment, independent of the reader's
  // read grants: a tenant-bound reader may scan its own subtree without being
  // allowed to stat the shared `confidential/` parent. Contents are still read
  // through secure-io, so the read policy still decides what is visible.
  try {
    pathResolver.assertSafeRepositoryPath(absolute, { rootDir: projectRoot });
    return true;
  } catch {
    return false;
  }
}

function scannerSource(knowledgeBase: string, filePath: string): string {
  return path.relative(knowledgeBase, filePath).replaceAll('\\', '/');
}

function parseKnowledgeHint(
  value: unknown
): Omit<KnowledgeHint, 'source' | 'tier' | 'customerId'> | null {
  try {
    const record = parseSafeJsonObjectValue(value, 'knowledge hint');
    const topic = record.topic;
    const hint = record.hint;
    const confidence = record.confidence;
    const tags = record.tags;
    if (typeof topic !== 'string' || topic.trim() === '') return null;
    if (typeof hint !== 'string' || hint.trim() === '') return null;

    const normalizedConfidence =
      confidence === undefined
        ? 0.5
        : typeof confidence === 'number' &&
            Number.isFinite(confidence) &&
            confidence >= 0 &&
            confidence <= 1
          ? confidence
          : null;
    if (normalizedConfidence === null) return null;

    const normalizedTags =
      tags === undefined
        ? undefined
        : Array.isArray(tags) &&
            tags.every((tag): tag is string => typeof tag === 'string' && tag.trim() !== '')
          ? tags
          : null;
    if (normalizedTags === null) return null;

    const optionalString = (key: string): string | undefined => {
      const candidate = record[key];
      if (candidate === undefined) return undefined;
      return typeof candidate === 'string' && candidate.trim() ? candidate : undefined;
    };

    return {
      topic,
      hint,
      confidence: normalizedConfidence,
      ...(normalizedTags === undefined ? {} : { tags: [...normalizedTags] }),
      ...(optionalString('last_updated') ? { last_updated: optionalString('last_updated') } : {}),
      ...(optionalString('doc_authority')
        ? { doc_authority: optionalString('doc_authority') }
        : {}),
      ...(optionalString('scope') ? { scope: optionalString('scope') } : {}),
      ...(typeof record.usage_yield === 'number' && Number.isFinite(record.usage_yield)
        ? { usage_yield: record.usage_yield }
        : {}),
    };
  } catch {
    return null;
  }
}

function _loadJsonHints(
  dir: string,
  knowledgeBase: string,
  tier: NonNullable<KnowledgeHint['tier']>,
  customerId: string | undefined,
  hints: KnowledgeHint[]
): void {
  if (!isSafeScannerPath(knowledgeBase, dir)) return;
  let files: string[];
  try {
    files = safeReaddir(dir);
  } catch {
    return;
  }

  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const filePath = path.join(dir, file);
    if (!isSafeScannerPath(knowledgeBase, filePath)) continue;
    try {
      if (!safeLstat(filePath).isFile()) continue;
    } catch {
      continue;
    }
    try {
      const sourceText = readTextFile(filePath);
      const entries = parseSafeJsonEntriesInput(sourceText, `knowledge hint file ${filePath}`);
      const relSource = scannerSource(knowledgeBase, filePath);
      for (const entry of entries) {
        const parsedHint = parseKnowledgeHint(entry);
        if (parsedHint) {
          const hint = parsedHint.topic.startsWith('human-rejection:')
            ? sharedReviewRejectionGuidance(parsedHint.topic)
            : parsedHint.hint;
          if (!hint) continue;
          hints.push({
            ...parsedHint,
            hint,
            source_sha256: sha256Hex(sourceText),
            source: relSource,
            tier,
            ...(customerId ? { customerId } : {}),
          });
        }
      }
    } catch {
      // Skip malformed files
    }
  }
}

function _scanMarkdownHints(
  dir: string,
  knowledgeBase: string,
  tier: NonNullable<KnowledgeHint['tier']>,
  customerId: string | undefined,
  hints: KnowledgeHint[],
  options: { excludeDirectories?: ReadonlySet<string>; linkedCardsOnly?: boolean } = {},
  atRoot = true
): void {
  if (!isSafeScannerPath(knowledgeBase, dir)) return;
  let entries: string[];
  try {
    entries = safeReaddir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    if (!isSafeScannerPath(knowledgeBase, fullPath)) continue;

    if (entry === 'hints') continue; // Already handled as JSON

    if (entry.endsWith('.md')) {
      try {
        if (!safeLstat(fullPath).isFile()) continue;
        const content = readTextFile(fullPath);
        let about: readonly ConceptRef[] | undefined;
        try {
          about = readKnowledgeCardConceptLinks(content).about;
        } catch {
          // Malformed optional metadata cannot prevent lexical retrieval.
        }
        if (options.linkedCardsOnly && !about?.length) continue;
        const title = _extractMarkdownTitle(content, entry);
        if (title) {
          const relSource = scannerSource(knowledgeBase, fullPath);
          const tags = _extractFrontmatterTags(content);
          const excerpt = _extractFirstParagraph(content);
          const rankingMetadata = _extractRankingMetadata(content, relSource);
          const sourceIdentity = {
            source_sha256: sha256Hex(content),
            ...(_extractFrontmatterValue(content, 'candidate_id')
              ? { learning_candidate_id: _extractFrontmatterValue(content, 'candidate_id') }
              : {}),
          };
          const documentHint: KnowledgeHint = {
            topic: title,
            hint: excerpt ? `${title}. ${excerpt.slice(0, 200)}` : `See ${relSource} for details.`,
            source: relSource,
            confidence: 0.6,
            tags,
            tier,
            ...rankingMetadata,
            ...sourceIdentity,
            ...(customerId ? { customerId } : {}),
          };
          hints.push(documentHint);
          if (about?.length)
            cardSubjects.set(documentHint, {
              about,
              file: fullPath,
              knowledgeBase,
              tier,
              source: relSource,
              hash: sourceIdentity.source_sha256,
            });
          if (options.linkedCardsOnly) continue;
          // KM-02 Task 1: index the document body as chunks so terms that
          // only appear past the first paragraph become searchable.
          const chunks = _chunkMarkdownBody(content);
          chunks.forEach((chunk, index) => {
            hints.push({
              topic: title,
              hint: chunk,
              source: `${relSource}#chunk${index}`,
              parentSource: relSource,
              chunkIndex: index,
              confidence: 0.55,
              tags,
              tier,
              ...rankingMetadata,
              ...sourceIdentity,
              ...(customerId ? { customerId } : {}),
            });
          });
        }
      } catch {
        // Skip unreadable files
      }
    } else if (!entry.startsWith('.') && !entry.includes('.')) {
      // Likely a subdirectory — recurse
      if (atRoot && options.excludeDirectories?.has(entry)) continue;
      if (safeExistsSync(fullPath)) {
        try {
          safeReaddir(fullPath);
          _scanMarkdownHints(fullPath, knowledgeBase, tier, customerId, hints, options, false);
        } catch {
          // Not a directory, skip
        }
      }
    }
  }
}

// ─── Markdown helpers ─────────────────────────────────────────────────────────

function _extractMarkdownTitle(content: string, filename: string): string {
  const fmMatch = content.match(/^---\n[\s\S]*?title:\s*["']?(.+?)["']?\s*\n[\s\S]*?---/m);
  if (fmMatch) return fmMatch[1].trim();
  const h1Match = content.match(/^#\s+(.+)$/m);
  if (h1Match) return h1Match[1].trim();
  return filename.replace(/\.md$/, '').replace(/[-_]/g, ' ');
}

function _extractFrontmatterTags(content: string): string[] | undefined {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/m);
  if (!fmMatch) return undefined;

  const tagsMatch = fmMatch[1].match(/tags:\s*\[([^\]]*)\]/);
  if (tagsMatch) {
    return tagsMatch[1]
      .split(',')
      .map((t) => t.trim().replace(/["']/g, ''))
      .filter(Boolean);
  }
  const listTagsMatch = fmMatch[1].match(/tags:\s*\n((?:\s*-\s*.+\n?)*)/);
  if (listTagsMatch) {
    return listTagsMatch[1]
      .split('\n')
      .map((line) => line.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean);
  }
  return undefined;
}

function _extractFrontmatterValue(content: string, key: string): string | undefined {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/m);
  if (!fmMatch) return undefined;
  const line = fmMatch[1]
    .split('\n')
    .find((candidate) => candidate.trimStart().startsWith(`${key}:`));
  if (!line) return undefined;
  const value = line
    .slice(line.indexOf(':') + 1)
    .trim()
    .replace(/^['"]|['"]$/g, '');
  return value || undefined;
}

function _defaultRankingMetadata(relSource: string, kind?: string): KnowledgeRankingMetadata {
  const normalized = relSource.replace(/\\/g, '/');
  const kindDefaults: Record<string, KnowledgeRankingMetadata> = {
    governance: { doc_authority: 'policy', scope: 'global' },
    standard: { doc_authority: 'standard', scope: 'repository' },
    architecture: { doc_authority: 'reference', scope: 'repository' },
    capability: { doc_authority: 'recipe', scope: 'global' },
    role: { doc_authority: 'advisory', scope: 'global' },
    playbook: { doc_authority: 'recipe', scope: 'mission' },
    incident: { doc_authority: 'reference', scope: 'repository' },
    reference: { doc_authority: 'reference', scope: 'global' },
    evergreen: { doc_authority: 'reference', scope: 'repository' },
  };
  if (kind && kindDefaults[kind]) return kindDefaults[kind];
  if (normalized.includes('product/governance/'))
    return { doc_authority: 'policy', scope: 'global' };
  if (normalized.includes('public/standards/')) {
    return { doc_authority: 'standard', scope: 'repository' };
  }
  if (normalized.includes('product/architecture/')) {
    return { doc_authority: 'reference', scope: 'repository' };
  }
  if (normalized.includes('public/procedures/')) {
    return { doc_authority: 'recipe', scope: 'global' };
  }
  if (normalized.includes('product/roles/')) return { doc_authority: 'advisory', scope: 'global' };
  if (normalized.includes('product/incidents/')) {
    return { doc_authority: 'reference', scope: 'repository' };
  }
  return {};
}

function _extractRankingMetadata(content: string, relSource: string): KnowledgeRankingMetadata {
  const defaults = _defaultRankingMetadata(relSource, _extractFrontmatterValue(content, 'kind'));
  const lastUpdated =
    _extractFrontmatterValue(content, 'last_updated') ??
    _extractFrontmatterValue(content, 'audit_date');
  // A retired doc (doc_status superseded|historical, enforced by the concept-registry gate)
  // keeps its history but drops to the lowest retrieval authority and earns no recency
  // credit — retiring a doc touches its last_updated, which must not make it look fresh —
  // so in metadata ranking the doc that replaced it outranks the stale one it still matches.
  const docStatus = _extractFrontmatterValue(content, 'doc_status');
  const retired = docStatus === 'superseded' || docStatus === 'historical';
  const authority = retired
    ? 'advisory'
    : (_extractFrontmatterValue(content, 'doc_authority') ??
      _extractFrontmatterValue(content, 'authority'));
  const scope = _extractFrontmatterValue(content, 'scope');
  return {
    ...(lastUpdated && !retired ? { last_updated: lastUpdated } : {}),
    ...(authority
      ? { doc_authority: authority }
      : defaults.doc_authority
        ? { doc_authority: defaults.doc_authority }
        : {}),
    ...(scope ? { scope } : defaults.scope ? { scope: defaults.scope } : {}),
  };
}

function _extractFirstParagraph(content: string): string {
  const bodyStart = content.startsWith('---\n') ? content.indexOf('\n---\n', 4) + 5 : 0;
  const body = content.slice(bodyStart).trim();
  for (const block of body.split('\n\n')) {
    const t = block.trim();
    if (t && !t.startsWith('#') && !t.startsWith('---')) return t.replace(/\s+/g, ' ');
  }
  return '';
}

// ─── Body chunking (KM-02 Task 1) ────────────────────────────────────────────

const CHUNK_TARGET_CHARS = 1000;
const CHUNK_OVERLAP_CHARS = 100;
const CHUNK_MIN_BODY_CHARS = 600;
const CHUNK_MAX_PER_DOC = 12;

/**
 * Split a markdown body into ~800–1200 char chunks, preferring heading
 * boundaries, with a small overlap. Short bodies (already covered by the
 * first-paragraph excerpt) produce no chunks.
 */
export function _chunkMarkdownBody(content: string): string[] {
  const bodyStart = content.startsWith('---\n') ? content.indexOf('\n---\n', 4) + 5 : 0;
  const body = content.slice(bodyStart).trim();
  if (body.length < CHUNK_MIN_BODY_CHARS) return [];

  // Prefer heading boundaries; fall back to paragraph packing.
  const sections = body.split(/\n(?=#{1,6}\s)/);
  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) chunks.push(trimmed.replace(/\s+/g, ' '));
    current = '';
  };

  for (const section of sections) {
    for (const paragraph of section.split('\n\n')) {
      const piece = paragraph.trim();
      if (!piece) continue;
      if (current.length > 0 && current.length + piece.length > CHUNK_TARGET_CHARS) {
        const overlap = current.slice(-CHUNK_OVERLAP_CHARS);
        flush();
        current = `${overlap} ${piece}`;
      } else {
        current = current ? `${current}\n\n${piece}` : piece;
      }
      // Hard cap for pathological single paragraphs.
      while (current.length > CHUNK_TARGET_CHARS * 1.5 && chunks.length < CHUNK_MAX_PER_DOC) {
        const head = current.slice(0, CHUNK_TARGET_CHARS);
        const rest = current.slice(CHUNK_TARGET_CHARS - CHUNK_OVERLAP_CHARS);
        current = head;
        flush();
        current = rest;
      }
      if (chunks.length >= CHUNK_MAX_PER_DOC) return chunks.slice(0, CHUNK_MAX_PER_DOC);
    }
  }
  flush();
  return chunks.slice(0, CHUNK_MAX_PER_DOC);
}

// ─── Corpus text helper ───────────────────────────────────────────────────────

function _corpusText(hint: KnowledgeHint): string {
  // Chunk entries embed their full body slice; document entries keep the
  // original compact form so existing cache vectors stay valid.
  const bodyBudget = hint.chunkIndex !== undefined ? 1200 : 300;
  return [hint.topic, ...(hint.tags ?? []), hint.hint.slice(0, bodyBudget)]
    .filter(Boolean)
    .join(' ');
}

// ─── Document-level aggregation (KM-02 Task 1.3) ─────────────────────────────

/**
 * Collapse ranked hints to one entry per document: the best-ranked chunk (or
 * the document entry itself) wins. Chunk winners are rewritten back to the
 * resolvable document path, exposing the position via matchedChunkIndex.
 */
function _aggregateByDocument(ranked: KnowledgeHint[]): KnowledgeHint[] {
  const seen = new Set<string>();
  const out: KnowledgeHint[] = [];
  for (const hint of ranked) {
    const docKey = hint.parentSource ?? hint.source;
    if (seen.has(docKey)) continue;
    seen.add(docKey);
    if (hint.parentSource !== undefined) {
      const { parentSource: _parent, chunkIndex, ...rest } = hint;
      out.push({ ...rest, source: docKey, matchedChunkIndex: chunkIndex });
    } else {
      out.push(hint);
    }
  }
  return out;
}

// ─── Query (lexical) ─────────────────────────────────────────────────────────

function memoryEligibility(
  hint: KnowledgeHint,
  consumerScope?: ScopeContext,
  resolve = resolveMemoryEligibility
) {
  const source = (hint.parentSource || hint.source).split('#chunk', 1)[0];
  const documentPath = source.startsWith('../') ? source.slice(3) : 'knowledge/' + source;
  const tenant =
    documentPath.match(/^knowledge\/confidential\/([^/]+)\//)?.[1] ||
    documentPath.match(/^customer\/([^/]+)\//)?.[1];
  return resolve({
    documentPath,
    sha256: hint.source_sha256,
    scope: documentPath.startsWith('knowledge/personal/')
      ? { tier: 'personal', owner_nhi: consumerScope?.nhi_id || consumerScope?.viewer_principal }
      : tenant && tenant !== 'common'
        ? { tier: 'confidential', tenant_slug: tenant }
        : { tier: 'public' },
    ...(consumerScope ? { consumerScope } : {}),
  });
}
function independentHints(
  ranked: KnowledgeHint[],
  scope?: ScopeContext,
  resolve = resolveMemoryEligibility
): KnowledgeHint[] {
  return selectIndependentMemory(
    ranked,
    (hint) =>
      memoryEligibility(hint, scope, resolve).source_families ||
      (hint.source_sha256 ? ['content:' + hint.source_sha256] : [])
  );
}

const SPACELESS_SCRIPT_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const KANA_ONLY_PATTERN = /^[\p{Script=Hiragana}ー]+$/u;
const HAN_PATTERN = /^\p{Script=Han}+$/u;

/**
 * Query terms for lexical matching. Whitespace-separated words keep their
 * historical form; a word in a spaceless script (Japanese, Chinese) is
 * segmented with the shared `segmentWords` (Intl.Segmenter) instead of
 * staying one sentence-long token that never matches. Kana-only segments
 * (particles, auxiliaries) and one-character non-kanji segments are dropped;
 * a single kanji is meaningful and kept. When segmentation leaves no term
 * (e.g. a kana-only word such as まとめ), the whole word is kept.
 */
export function knowledgeQueryWords(topic: string): string[] {
  const words: string[] = [];
  for (const word of topic.toLowerCase().split(/\s+/)) {
    if (!SPACELESS_SCRIPT_PATTERN.test(word)) {
      if (word.length > 1) words.push(word);
      continue;
    }
    const terms = segmentWords(word).filter(
      (term) => HAN_PATTERN.test(term) || (term.length > 1 && !KANA_ONLY_PATTERN.test(term))
    );
    if (terms.length > 0) words.push(...terms);
    else if (word.length > 1) words.push(word);
  }
  return [...new Set(words)];
}

export function queryKnowledge(
  index: KnowledgeHintIndex,
  topic: string,
  options: KnowledgeQueryOptions = {}
): KnowledgeHint[] {
  const maxResults = options.maxResults ?? 5;
  const queryWords = knowledgeQueryWords(topic);
  const resolve = options.eligibilityResolver ?? createMemoryEligibilityResolver();

  if (queryWords.length === 0) return [];

  const scored: Array<{ hint: KnowledgeHint; score: number }> = [];

  for (const hint of _filteredHints(index, options, resolve)) {
    const searchable = [
      hint.topic.toLowerCase(),
      (hint.tags ?? []).join(' ').toLowerCase(),
      hint.hint.toLowerCase(),
    ].join(' ');

    let matchCount = 0;
    for (const word of queryWords) {
      if (searchable.includes(word)) matchCount++;
    }

    if (matchCount > 0) {
      scored.push({ hint, score: (matchCount / queryWords.length) * hint.confidence });
    }
  }

  // Resolve metadata only for lexical ties, once per hint in this query.
  // Sorting can revisit the same hint many times; loading scoped weights in
  // the comparator repeats governed I/O and can observe inconsistent settings.
  const metadataScores = new Map<KnowledgeHint, number>();
  let metadataWeights: KnowledgeRankingWeights | undefined;
  const nowMs = Date.now();
  const cachedMetadataScore = (hint: KnowledgeHint): number => {
    const cached = metadataScores.get(hint);
    if (cached !== undefined) return cached;
    metadataWeights ??= loadKnowledgeRankingWeights(options.scopeContext);
    const score = metadataScore(hint, options, metadataWeights, nowMs);
    metadataScores.set(hint, score);
    return score;
  };
  scored.sort(
    (a, b) => b.score - a.score || cachedMetadataScore(b.hint) - cachedMetadataScore(a.hint)
  );
  // DA-07: opt-in score exposure. Copies (never mutations) so shared index
  // hint objects and non-opted callers keep the historical shape.
  const ranked = options.includeScores
    ? scored.map((s) => ({ ...s.hint, score: s.score }))
    : scored.map((s) => s.hint);
  return independentHints(_aggregateByDocument(ranked), options.scopeContext, resolve).slice(
    0,
    maxResults
  );
}

/** Direct subject lookup over the same eligible card pool used by lexical retrieval. */
export function queryKnowledgeByConcept(
  index: KnowledgeHintIndex,
  concept: ConceptRef,
  options: KnowledgeQueryOptions & {
    visibleOntology?: NonNullable<
      Parameters<typeof assertKnowledgeCardConceptLinks>[1]
    >['visibleOntology'];
  } = {}
): KnowledgeHint[] {
  const scopeContext = options.scopeContext ?? currentScope();
  const localTenant = scopeContext.tier === 'public' ? undefined : scopeContext.tenant_slug;
  assertKnowledgeCardConceptLinks(
    { about: [concept] },
    {
      tenant: localTenant,
      visibleOntology: options.visibleOntology,
    }
  );
  const resolve = createMemoryEligibilityResolver();
  const indexedScopeKey = cardIndexScopeKeys.get(index);
  const sameIndexedScope = Boolean(indexedScopeKey?.key === scopeContextKey(scopeContext));
  const hits = _filteredHints(index, { ...options, scopeContext }, resolve).filter((hint) => {
    const metadata = cardSubjects.get(hint);
    if (
      !metadata ||
      hint.tier !== metadata.tier ||
      hint.source !== metadata.source ||
      hint.source_sha256 !== metadata.hash
    )
      return false;
    if (
      metadata.tier !== 'public' &&
      metadata.tier !== 'product' &&
      (!sameIndexedScope || !indexedScopeKey?.members.has(hint))
    )
      return false;
    if (
      concept.kind !== 'product' &&
      (hint.tier !== 'confidential' || !hint.source.startsWith('confidential/' + localTenant + '/'))
    )
      return false;
    if (!metadata.about.some((ref) => ref.kind === concept.kind && ref.id === concept.id))
      return false;
    try {
      return (
        isSafeScannerPath(metadata.knowledgeBase, metadata.file) &&
        safeLstat(metadata.file).isFile() &&
        sha256Hex(readTextFile(metadata.file)) === hint.source_sha256
      );
    } catch {
      return false;
    }
  });
  hits.sort((left, right) =>
    left.source < right.source ? -1 : left.source > right.source ? 1 : 0
  );
  return independentHints(_aggregateByDocument(hits), scopeContext, resolve).slice(
    0,
    options.maxResults ?? 5
  );
}

// ─── Query (hybrid — lexical + semantic via RRF) ──────────────────────────────

/**
 * Hybrid knowledge query combining lexical keyword matching with semantic
 * cosine similarity via Reciprocal Rank Fusion.
 *
 * Uses index.embedCache (per-scope, isolated). Falls back to queryKnowledge
 * when no EmbeddingBackend is registered or when embedding fails.
 *
 * buildScopedIndex() pre-populates index.embedCache from the disk cache so
 * that first-query latency is minimal even after process restart.
 */
export async function queryKnowledgeHybrid(
  index: KnowledgeHintIndex,
  topic: string,
  options: KnowledgeQueryOptions = {}
): Promise<KnowledgeHint[]> {
  const maxResults = options.maxResults ?? 5;
  const queryWords = knowledgeQueryWords(topic);

  if (queryWords.length === 0) return [];

  const pool = _filteredHints(index, options, createMemoryEligibilityResolver());

  // ── Lexical ranking ─────────────────────────────────────────────────────
  const lexicalScored: Array<{ hint: KnowledgeHint; score: number }> = [];
  for (const hint of pool) {
    const searchable = [
      hint.topic.toLowerCase(),
      (hint.tags ?? []).join(' ').toLowerCase(),
      hint.hint.toLowerCase(),
    ].join(' ');
    let matchCount = 0;
    for (const word of queryWords) {
      if (searchable.includes(word)) matchCount++;
    }
    if (matchCount > 0) {
      lexicalScored.push({ hint, score: (matchCount / queryWords.length) * hint.confidence });
    }
  }
  lexicalScored.sort((a, b) => b.score - a.score);
  const lexicalRanked = lexicalScored.map((s) => s.hint);

  const metadataRanked = pool
    .map((hint, index) => ({
      hint,
      index,
      score: metadataScore(hint, options),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.hint);

  const backend = getEmbeddingBackend();
  if (!backend) return queryKnowledge(index, topic, options);

  // ── Semantic ranking ────────────────────────────────────────────────────
  let queryVec: Float32Array | null = null;
  try {
    queryVec = await backend.embed(topic);
  } catch {
    return queryKnowledge(index, topic, options);
  }

  // Use the per-index cache (populated by buildScopedIndex / _hydrateEmbedCache)
  const cache = index.embedCache;

  // Embed any hints not yet in the per-index cache
  const unembed = pool.filter((h) => !cache.has(h.source));
  if (unembed.length > 0) {
    try {
      const vectors = await embedBounded(backend, unembed.map(_corpusText));
      unembed.forEach((h, i) => cache.set(h.source, vectors[i]));
    } catch {
      // Remaining hints will score 0 in semantic ranking
    }
  }

  const semanticRanked = pool
    .map((h) => {
      const vec = cache.get(h.source);
      return { hint: h, sim: vec ? cosineSimilarity(queryVec!, vec) : 0 };
    })
    .filter((x) => x.sim > 0)
    .sort((a, b) => b.sim - a.sim)
    .map((x) => x.hint);

  // ── RRF fusion ──────────────────────────────────────────────────────────
  const rankedLists: Array<Array<{ path: string }>> = [
    lexicalRanked.map((h) => ({ ...h, path: h.source })),
    semanticRanked.map((h) => ({ ...h, path: h.source })),
  ];
  if (metadataRanked.length > 0) {
    rankedLists.push(metadataRanked.map((h) => ({ ...h, path: h.source })));
  }
  const rrfScores = reciprocalRankFusion(rankedLists);
  const metadataScores = new Map(pool.map((hint) => [hint.source, metadataScore(hint, options)]));

  const fused = pool
    .filter((h) => rrfScores.has(h.source))
    .sort((a, b) => {
      const scoreA = (rrfScores.get(a.source) ?? 0) + (metadataScores.get(a.source) ?? 0) / 1000;
      const scoreB = (rrfScores.get(b.source) ?? 0) + (metadataScores.get(b.source) ?? 0) / 1000;
      return scoreB - scoreA;
    });

  // Degraded-mode visibility (KM-02 Task 2): callers can tell whether the
  // "semantic" leg was real (mlx) or the hash-bucket approximation.
  const finalResolve = createMemoryEligibilityResolver();
  const results = independentHints(
    _aggregateByDocument(fused).filter(
      (hint) => memoryEligibility(hint, options.scopeContext, finalResolve).eligible
    ),
    options.scopeContext,
    finalResolve
  )
    .slice(0, maxResults)
    .map((h) => ({ ...h, embeddingBackend: backend.name }));

  return results.length > 0 ? results : queryKnowledge(index, topic, options);
}

// ─── Internal helpers ────────────────────────────────────────────────────────

function _filteredHints(
  index: KnowledgeHintIndex,
  options: KnowledgeQueryOptions,
  resolve = resolveMemoryEligibility
): KnowledgeHint[] {
  return index.hints.filter((hint) => {
    if (!memoryEligibility(hint, options.scopeContext, resolve).eligible) return false;
    if (options.actuator && hint.tags) {
      if (!hint.tags.some((t) => t.toLowerCase() === options.actuator!.toLowerCase())) return false;
    }
    if (options.op && hint.tags) {
      if (!hint.tags.some((t) => t.toLowerCase() === options.op!.toLowerCase())) return false;
    }
    return true;
  });
}
