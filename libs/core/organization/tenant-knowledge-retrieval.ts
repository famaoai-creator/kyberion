/**
 * Tenant knowledge retrieval (DA-07): the single choke point where a
 * tenant-scoped knowledge search scope is constructed.
 *
 * DA-05 lands tenant knowledge under `knowledge/confidential/{tenant}/`, but
 * the mission context pack only ever queried the (now retired) distill corpus,
 * so ingested tenant knowledge never
 * reached missions. This module makes it reachable by querying the scoped
 * knowledge index (`buildScopedIndex` / `queryKnowledge`) over a POSITIVELY
 * constructed allowlist of roots — never a blocklist:
 *
 *   1. the tenant's own confidential subtree (`ResolvedTenant.knowledge_root`,
 *      default `knowledge/confidential/{slug}`),
 *   2. `knowledge/confidential/common` — UNLESS the tenant profile declares
 *      `isolation_policy.strict_isolation === true`, in which case only the
 *      tenant's own subtree (and overlay) is in scope.
 *
 * Isolation is enforced here and only here: every scope names exactly one
 * subtree (`customerId` on the index scope), so a document under any OTHER
 * tenant's root is structurally unreachable regardless of how well it would
 * score — there is no "scan all of confidential/ then filter" path.
 *
 * Failure contract (deliberately asymmetric):
 * - fail-OPEN for retrieval: a missing/invalid tenant profile, a missing
 *   knowledge root, or any scan/query error yields `[]` — pack building must
 *   never crash because tenant knowledge is absent.
 * - fail-CLOSED for isolation: the same `[]` outcome means nothing outside
 *   the allowlist is ever returned; there is no degraded wider scan.
 *
 * Determinism: retrieval uses the lexical `queryKnowledge` ranking (with
 * `includeScores`) rather than the embedding-hybrid path, so results are
 * reproducible in hermetic tests and independent of which embedding backend
 * happens to be installed. Unifying this with the hybrid ranker is the KM-02
 * Task 4 residual, tracked there — not silently decided here.
 */

import * as path from 'node:path';
import { currentExecutionScope } from '../foundation/execution-scope.js';
import { resolveScopedLearningRetrieval } from '../knowledge/scoped-learning-retrieval.js';
import * as pathResolver from '../path-resolver.js';
import {
  buildScopedIndex,
  queryKnowledge,
  type KnowledgeHint,
  type KnowledgeScope,
} from '../knowledge/knowledge-index.js';
import { resolveTenant, type TenantRegistryPathOptions } from './tenant-registry.js';
import { logger } from '../core.js';
import type { ScopeContext } from '../scope-context.js';
import { recordKnowledgeGap } from '../knowledge/knowledge-feedback-loop.js';
import { isPromotedKnowledgePath } from '../knowledge/promoted-knowledge-retrieval.js';

const TENANT_CONFIDENTIAL_PREFIX = 'knowledge/confidential/';
const EXCERPT_MAX_CHARS = 400;

/** One tenant-scoped retrieval hit, repo-relative and pack-hint shaped. */
export interface TenantKnowledgeHit {
  /** Repo-relative path (e.g. `knowledge/confidential/tenant-masked-a/x.md`). */
  path: string;
  title: string;
  excerpt: string;
  source_sha256?: string;
  learning_publication?: import('../knowledge/scoped-learning-publication.js').ScopedLearningPublicationIdentity;
  tags: string[];
  /** Lexical relevance score from `queryKnowledge` (0..1 band). */
  score: number;
  /** The tenant this hit was retrieved for (provenance, not a filter). */
  tenant_slug: string;
}

export interface TenantKnowledgeScopeSet {
  tenantSlug: string;
  /** True when the profile declares isolation_policy.strict_isolation === true. */
  strictIsolation: boolean;
  /** Positively constructed scopes — each names exactly one subtree. */
  scopes: KnowledgeScope[];
}

export interface QueryTenantKnowledgeInput {
  tenantSlug: string;
  /** Optional full containment scope; tenantSlug remains the compatibility input. */
  scope?: ScopeContext;
  /** Free-text topic — same string the distill corpus is queried with. */
  topic: string;
  /** Maximum hits returned across all scopes. */
  limit: number;
  /**
   * Test seam: repo root containing the fixture `knowledge/`
   * and tenant profile directories. Defaults to the real repo root.
   */
  rootDir?: string;
  /** Test seam: env for tenant profile directory resolution. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * Narrowing only: scan just the tenant's own promoted lanes
   * (`<tenant root>/evolution/`), never `confidential/common`, and return only
   * promoted records. It can never add a root the default scan lacks.
   */
  promotedOnly?: boolean;
  /**
   * Receives the document-level records the scan admitted (same path checks
   * as the hits), before ranking. An observer: it cannot change the scan.
   */
  onCorpus?: (documents: readonly TenantKnowledgeCorpusDocument[]) => void;
}

/** One scanned tenant record as the index holds it (for term statistics). */
export interface TenantKnowledgeCorpusDocument {
  path: string;
  title: string;
  tags: string[];
  excerpt: string;
}

const warnedTenants = new Set<string>();

function warnOncePerTenant(slug: string, message: string): void {
  if (warnedTenants.has(slug)) return;
  warnedTenants.add(slug);
  logger.warn(message);
}

/** Test-only: clear the warn-once log so fixtures can assert warnings. */
export function _resetTenantKnowledgeWarningsForTests(): void {
  warnedTenants.clear();
}

/** Linear-time trailing-slash trim (a `/\/+$/` regex is quadratic on long slash runs). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/**
 * Build the positive allowlist of index scopes for one tenant. Returns null
 * (fail-open for retrieval, fail-closed for isolation — nothing gets scanned)
 * when the tenant cannot be resolved to a registered profile, or when its
 * declared knowledge root does not live under `knowledge/confidential/`.
 */
export function buildTenantKnowledgeScopeSet(
  tenantSlug: string,
  options: TenantRegistryPathOptions & { scope?: ScopeContext; promotedOnly?: boolean } = {}
): TenantKnowledgeScopeSet | null {
  let resolved;
  try {
    resolved = resolveTenant(tenantSlug, options);
  } catch (error) {
    warnOncePerTenant(
      tenantSlug,
      `[DA-07] tenant '${tenantSlug}' not resolvable; skipping tenant knowledge retrieval (fail-open): ${
        (error as Error)?.message || String(error)
      }`
    );
    return null;
  }

  const knowledgeRoot = trimTrailingSlashes(resolved.knowledge_root.replace(/\\/g, '/'));
  if (!knowledgeRoot.startsWith(TENANT_CONFIDENTIAL_PREFIX)) {
    // A root outside knowledge/confidential/ has no single-subtree scope in
    // the index; refusing to scan is the fail-closed choice.
    warnOncePerTenant(
      tenantSlug,
      `[DA-07] tenant '${tenantSlug}' knowledge_root '${knowledgeRoot}' is outside knowledge/confidential/; skipping tenant knowledge retrieval`
    );
    return null;
  }
  const tenantSubdir = knowledgeRoot.slice(TENANT_CONFIDENTIAL_PREFIX.length);
  const strictIsolation = resolved.profile.isolation_policy?.strict_isolation === true;

  const scopeContext: ScopeContext = options.scope || {
    tier: 'confidential',
    tenant_slug: tenantSlug,
  };
  const scopedTenantContext =
    scopeContext.tenant_slug === tenantSlug
      ? scopeContext
      : { ...scopeContext, tenant_slug: tenantSlug };
  const ownScope: KnowledgeScope = {
    tiers: ['confidential'],
    customerId: tenantSubdir,
    // Promoted records live under `<tenant root>/evolution/` (promoted-memory.ts).
    ...(options.promotedOnly ? { domains: ['evolution'] } : {}),
    ...(options.scope ? { scopeContext: scopedTenantContext } : {}),
  };
  if (strictIsolation || options.promotedOnly) {
    // Keep the public shape of the legacy scope descriptor stable while the
    // index receives an explicit, non-widening common-prefix decision.
    Object.defineProperty(ownScope, 'includeCommon', {
      value: false,
      enumerable: false,
      configurable: true,
    });
  }
  const scopes: KnowledgeScope[] = [
    // The tenant's own confidential subtree — customerId restricts the
    // confidential scanner to exactly this subdirectory.
    ownScope,
  ];
  if (!strictIsolation && !options.promotedOnly) {
    scopes.push({ tiers: ['confidential'], customerId: 'common' });
  }

  return { tenantSlug, strictIsolation, scopes };
}

/** Rewrite an index-internal source (relative to knowledge/) to a repo-relative path. */
export function normalizeTenantKnowledgeSourcePath(source: string): string | null {
  const normalized = source.replace(/\\/g, '/');
  const sourcePath = normalized.split('#chunk', 1)[0];
  const canonical = path.posix.normalize(sourcePath);
  if (!canonical || canonical === '.' || canonical === '..' || path.posix.isAbsolute(canonical)) {
    return null;
  }
  // Customer-overlay and repository-sibling sources are relative to the
  // knowledge root and are represented by exactly one leading `../`.
  if (canonical.startsWith('../')) {
    const repoRelative = canonical.slice(3);
    return repoRelative && repoRelative !== '..' && !repoRelative.startsWith('../')
      ? repoRelative
      : null;
  }
  return `knowledge/${canonical}`;
}

function isTenantKnowledgeHitPathAllowed(
  hint: KnowledgeHint,
  hitPath: string,
  tenantSlug: string
): boolean {
  if (hitPath.startsWith('knowledge/confidential/common/')) {
    return hint.tier === 'confidential' && !hint.customerId;
  }
  return (
    hitPath.startsWith(`knowledge/confidential/${tenantSlug}/`) &&
    hint.tier === 'confidential' &&
    hint.customerId === tenantSlug
  );
}

function toHit(
  hint: KnowledgeHint,
  tenantSlug: string,
  consumerScope?: ScopeContext
): TenantKnowledgeHit | null {
  const hitPath = normalizeTenantKnowledgeSourcePath(hint.source);
  if (!hitPath || !isTenantKnowledgeHitPathAllowed(hint, hitPath, tenantSlug)) return null;
  // A tenant/org reader does not inherit its narrower descendants' knowledge.
  for (const [branch, key] of [
    ['organizations', 'organization_id'],
    ['projects', 'project_id'],
    ['missions', 'mission_id'],
    ['tasks', 'task_id'],
    ['sessions', 'session_id'],
  ] as const) {
    const value = hitPath.match(new RegExp('/' + branch + '/([^/]+)'))?.[1];
    if (value && consumerScope?.[key] !== value) return null;
  }
  const learning = resolveScopedLearningRetrieval({
    documentPath: hitPath,
    sourceSha256: hint.source_sha256,
    candidateId: hint.learning_candidate_id,
    scopeText: hint.scope,
    consumerScope,
  });
  if (learning.governed && !learning.publication) return null;
  const excerpt = hint.hint.trim().replace(/\s+/g, ' ').slice(0, EXCERPT_MAX_CHARS);
  return {
    path: hitPath,
    title: hint.topic,
    excerpt: excerpt || hint.topic,
    ...(hint.source_sha256 ? { source_sha256: hint.source_sha256 } : {}),
    ...(learning.publication ? { learning_publication: learning.publication } : {}),
    tags: hint.tags ?? [],
    score: typeof hint.score === 'number' ? hint.score : 0,
    tenant_slug: tenantSlug,
  };
}

/**
 * Query the tenant's knowledge (own subtree + overlay + common unless strict)
 * for `topic`. Deterministic ordering: score descending, ties broken by
 * repo-relative path (codepoint order); de-duplicated by path. Fail-open:
 * any error yields `[]`.
 */
export type TenantKnowledgeOutcome = {
  status: 'hits' | 'empty' | 'unavailable' | 'rejected';
  reason: 'matched' | 'no_match' | 'invalid_request' | 'scope_unavailable' | 'retrieval_failed';
  hits: TenantKnowledgeHit[];
  partial: boolean;
};

/** Compatibility facade; outcome-aware callers should use the explicit result. */
export async function queryTenantKnowledge(
  input: QueryTenantKnowledgeInput
): Promise<TenantKnowledgeHit[]> {
  return (await queryTenantKnowledgeOutcome(input)).hits;
}

export async function queryTenantKnowledgeOutcome(
  input: QueryTenantKnowledgeInput
): Promise<TenantKnowledgeOutcome> {
  const caller = currentExecutionScope();
  if (
    (caller?.tenantBound && caller.tenantSlug !== input.tenantSlug) ||
    (input.scope?.tenant_slug && input.scope.tenant_slug !== input.tenantSlug)
  )
    return { status: 'rejected', reason: 'scope_unavailable', hits: [], partial: false };
  const limit = Math.max(0, Math.floor(input.limit));
  if (!Number.isFinite(limit) || limit === 0 || !input.topic.trim() || !input.tenantSlug.trim())
    return { status: 'rejected', reason: 'invalid_request', hits: [], partial: false };

  try {
    const scopeSet = buildTenantKnowledgeScopeSet(input.tenantSlug, {
      ...(input.rootDir ? { rootDir: input.rootDir } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.promotedOnly ? { promotedOnly: true } : {}),
    });
    if (!scopeSet)
      return { status: 'rejected', reason: 'scope_unavailable', hits: [], partial: false };

    const knowledgeBase = input.rootDir
      ? path.join(input.rootDir, 'knowledge')
      : pathResolver.knowledge();

    const byPath = new Map<string, TenantKnowledgeHit>();
    let failedScopes = 0;
    for (const scope of scopeSet.scopes) {
      // A scope the reader may not see (e.g. a tenant-bound surface without
      // the common-tier grant) contributes nothing; it never fails the
      // tenant's own subtree.
      let index;
      try {
        index = await buildScopedIndex(scope, knowledgeBase, { hydrateEmbeddings: false });
      } catch (error) {
        failedScopes++;
        const message = `[DA-07] tenant knowledge scope ${scope.tiers.join('+')}:${
          scope.customerId ?? '-'
        } skipped for '${input.tenantSlug}' (fail-open): ${(error as Error)?.message || String(error)}`;
        // Losing the tenant's own subtree is a misconfiguration worth a warning;
        // an optional scope (overlay, common) the reader may not see is not.
        if (scope === scopeSet.scopes[0]) warnOncePerTenant(input.tenantSlug, message);
        else logger.debug(message);
        continue;
      }
      if (input.onCorpus) {
        const documents: TenantKnowledgeCorpusDocument[] = [];
        for (const hint of index.hints) {
          if (hint.parentSource) continue;
          const documentPath = normalizeTenantKnowledgeSourcePath(hint.source);
          if (
            !documentPath ||
            !isTenantKnowledgeHitPathAllowed(hint, documentPath, scopeSet.tenantSlug) ||
            (input.promotedOnly && !isPromotedKnowledgePath(documentPath))
          )
            continue;
          documents.push({
            path: documentPath,
            title: hint.topic,
            tags: hint.tags ?? [],
            excerpt: hint.hint.trim().replace(/\s+/g, ' ').slice(0, EXCERPT_MAX_CHARS),
          });
        }
        input.onCorpus(documents);
      }
      const results = queryKnowledge(index, input.topic, {
        maxResults: limit,
        includeScores: true,
        ...(scope.scopeContext ? { scopeContext: scope.scopeContext } : {}),
      });
      for (const hint of results) {
        const hit = toHit(
          hint,
          scopeSet.tenantSlug,
          input.scope || { tier: 'confidential', tenant_slug: input.tenantSlug }
        );
        if (!hit || (input.promotedOnly && !isPromotedKnowledgePath(hit.path))) continue;
        const existing = byPath.get(hit.path);
        if (!existing || hit.score > existing.score) byPath.set(hit.path, hit);
      }
    }

    const hits = Array.from(byPath.values())
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, limit);
    if (
      failedScopes === 0 &&
      input.scope?.mission_id &&
      (hits.length === 0 || (hits[0]?.score ?? 0) < 0.2)
    ) {
      try {
        recordKnowledgeGap({
          topic: input.topic,
          sourceRef: `mission:${input.scope.mission_id}`,
          scope: input.scope,
          promoteOnCluster: true,
        });
      } catch (error) {
        logger.warn(
          `[DA-07] failed to record scoped knowledge gap for '${input.tenantSlug}': ${
            (error as Error)?.message || String(error)
          }`
        );
      }
    }
    return {
      status: hits.length ? 'hits' : failedScopes ? 'unavailable' : 'empty',
      reason: hits.length ? 'matched' : failedScopes ? 'retrieval_failed' : 'no_match',
      hits,
      partial: failedScopes > 0,
    };
  } catch (error) {
    warnOncePerTenant(
      input.tenantSlug,
      `[DA-07] tenant knowledge retrieval failed for '${input.tenantSlug}' (fail-open): ${
        (error as Error)?.message || String(error)
      }`
    );
    return { status: 'unavailable', reason: 'retrieval_failed', hits: [], partial: false };
  }
}
