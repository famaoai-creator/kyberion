/**
 * Promoted knowledge retrieval (D8 / MEMORY_LOOP_CLOSURE M1).
 *
 * Promotion (`savePromotedMemoryRecord`) writes reviewed lessons to
 * `knowledge/product/evolution/{wisdom,operations,patterns,templates}/generated/`
 * (product domain) or `knowledge/public/common/<kind>/generated/` (public
 * organization records). This module returns the ones relevant to a topic so
 * later work receives them by relevance, not only when pinned. It replaces the
 * retired `distill_*` injector lane in the mission context pack.
 *
 * Ranking is the knowledge index's own (`buildScopedIndex` + lexical
 * `queryKnowledge`, the same deterministic path tenant retrieval uses); this
 * module only narrows the corpus to promoted records and filters by scope.
 *
 * Disclosure: the scanned roots are constructed positively — product and
 * public tiers only. Tenant-scoped promoted records
 * (`knowledge/confidential/<tenant>/**\/evolution/...`) reach a mission through
 * tenant retrieval, which scans exactly the reader's own tenant subtree.
 * Every hit is additionally admitted with `memoryScopeAllowsRead` against the
 * reader's scope, so a confidential or personal record can never pass here.
 *
 * Fail-open for retrieval (any error yields `[]`), fail-closed for scope.
 */
import * as path from 'node:path';
import { createLogger } from '../logger.js';
import * as pathResolver from '../path-resolver.js';
import type { ScopeContext } from '../scope-context.js';
import {
  KnowledgeHintIndex,
  buildScopedIndex,
  knowledgeQueryWords,
  queryKnowledge,
  type KnowledgeHint,
  type KnowledgeQueryOptions,
} from './knowledge-index.js';
import { createMemoryEligibilityResolver } from './memory-provenance.js';
import { memoryScopeAllowsRead, type MemoryScopeEnvelope } from './memory-scope.js';
import { readTextFile } from '../foundation/text.js';

const KIND_DIRS = '(?:wisdom|operations|patterns|templates)';
const PROMOTED_RECORD_PATTERNS: readonly RegExp[] = [
  // Product domain (savePromotedMemoryRecord, domain=product).
  new RegExp(`^knowledge/product/evolution/${KIND_DIRS}/generated/[^/]+\\.md$`),
  // Unscoped organization records (public / legacy tenantless tiers).
  new RegExp(
    `^knowledge/(?:public|confidential|personal)/common/${KIND_DIRS}/generated/[^/]+\\.md$`
  ),
  // Personal owner records.
  new RegExp(`^knowledge/personal/owners/[^/]+/${KIND_DIRS}/generated/[^/]+\\.md$`),
  // Tenant (and narrower scoped SOP) records.
  new RegExp(`^knowledge/confidential/[^/]+/(?:[^/]+/)*evolution/${KIND_DIRS}/[^/]+\\.md$`),
];

/** True when a repo-relative path is a promoted memory record (any tier). */
export function isPromotedKnowledgePath(documentPath: string): boolean {
  const normalized = documentPath.replace(/\\/g, '/').split('#chunk', 1)[0];
  return PROMOTED_RECORD_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** The tier/tenant a promoted record discloses to, derived from its location. */
export function promotedRecordSourceScope(documentPath: string): MemoryScopeEnvelope {
  const normalized = documentPath.replace(/\\/g, '/');
  if (normalized.startsWith('knowledge/personal/')) return { tier: 'personal' };
  const tenant = normalized.match(/^knowledge\/confidential\/([^/]+)\//)?.[1];
  if (normalized.startsWith('knowledge/confidential/'))
    return tenant && tenant !== 'common'
      ? { tier: 'confidential', tenant_slug: tenant }
      : // Tenantless confidential records have no reader this lane can prove.
        { tier: 'personal' };
  return { tier: 'public' };
}

/** Pack-hint shaped hit; field names match the retired distill entry. */
export interface PromotedKnowledgeEntry {
  /** Repo-relative path, e.g. knowledge/product/evolution/wisdom/generated/x.md */
  path: string;
  title: string;
  excerpt: string;
  tags: string[];
  source_sha256?: string;
  /** Lexical relevance from `queryKnowledge` (0..1 band). */
  score: number;
  /** Record date (frontmatter `last_updated`, else `created_at`), when present. */
  last_updated?: string;
}

export interface FindRelevantPromotedKnowledgeInput {
  topic: string;
  limit?: number;
  /** Drop hits whose lexical score is below this. Defaults to any match. */
  minScore?: number;
  /** Reader scope. Omitted = a public, tenantless reader. */
  scope?: ScopeContext;
  /** Test seam: repo root containing a fixture `knowledge/`. */
  rootDir?: string;
  /**
   * Receives the document-level promoted records the reader may see, from
   * the same index pass the ranking uses (no second scan). Called before
   * ranking; retired records are not filtered here.
   */
  onCorpus?: (documents: readonly PromotedCorpusDocument[]) => void;
}

/** One reader-visible promoted record as the index holds it (title, tags, excerpt). */
export interface PromotedCorpusDocument {
  path: string;
  title: string;
  tags: string[];
  excerpt: string;
}

const EXCERPT_MAX_CHARS = 400;
/**
 * Lowest lexical score a promoted record may have and still be delivered into
 * a mission context pack — the value `loadKnowledgeHintsIfPossible`
 * (mission-context-pack-knowledge.ts) passes — so "reachable" in the reach
 * measurement means "would clear the delivery threshold".
 */
export const PROMOTED_KNOWLEDGE_MIN_SCORE = 0.08;
const logger = createLogger('promoted-knowledge-retrieval');

interface PromotedRecordFrontmatter {
  retired: boolean;
  titled: boolean;
  /** `last_updated`, else `created_at`; empty when neither is present. */
  dated: string;
}

/**
 * Frontmatter facts of a promoted record. A record replaced (`superseded_by`)
 * or withdrawn (`validity`) is retired and not delivered; an unreadable record
 * counts as retired (fail-closed for delivery).
 */
function readPromotedRecordFrontmatter(
  knowledgeBase: string,
  documentPath: string
): PromotedRecordFrontmatter {
  try {
    const text = readTextFile(path.join(knowledgeBase, documentPath.slice('knowledge/'.length)));
    const end = text.startsWith('---\n') ? text.indexOf('\n---', 4) : -1;
    if (end < 0) return { retired: false, titled: false, dated: '' };
    const field = (key: string) =>
      text
        .slice(4, end)
        .match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1]
        ?.trim()
        .replace(/^['"]|['"]$/g, '') ?? '';
    return {
      retired:
        Boolean(field('superseded_by')) || ['revoked', 'corrected'].includes(field('validity')),
      titled: Boolean(field('title')),
      dated: field('last_updated') || field('created_at'),
    };
  } catch {
    return { retired: true, titled: false, dated: '' };
  }
}

function repoRelative(source: string): string | null {
  const canonical = path.posix.normalize(source.replace(/\\/g, '/').split('#chunk', 1)[0]);
  if (!canonical || canonical.startsWith('..') || path.posix.isAbsolute(canonical)) return null;
  return `knowledge/${canonical}`;
}

function knowledgeBaseFor(rootDir: string | undefined): string {
  return rootDir ? path.join(rootDir, 'knowledge') : pathResolver.knowledge();
}

/** The knowledge index narrowed to promoted records (positive product/public roots). */
async function buildPromotedKnowledgeIndex(knowledgeBase: string): Promise<KnowledgeHintIndex> {
  // Positive roots: product/evolution and public/common only.
  const scanned = await buildScopedIndex(
    { tiers: ['product', 'public'], domains: ['evolution', 'common'] },
    knowledgeBase,
    { hydrateEmbeddings: false }
  );
  const promoted = scanned.hints.filter((hint: KnowledgeHint) => {
    const documentPath = repoRelative(hint.parentSource || hint.source);
    return Boolean(documentPath && isPromotedKnowledgePath(documentPath));
  });
  return new KnowledgeHintIndex(promoted, scanned.scope);
}

/**
 * Ranks promoted records for `topic` exactly as delivery does: lexical
 * `queryKnowledge`, reader-scope admission, min score, retired records dropped,
 * then score desc / path asc, at most `limit` (ties at the limit's score are
 * all ranked first, so the cut is the same as sorting everything). Frontmatter
 * is read only for hits that can still make the cut.
 */
function rankPromotedKnowledge(
  index: KnowledgeHintIndex,
  knowledgeBase: string,
  topic: string,
  options: {
    reader: ScopeContext;
    scope?: ScopeContext;
    minScore?: number;
    limit: number;
    recordFacts?: (documentPath: string) => PromotedRecordFrontmatter;
    eligibilityResolver?: KnowledgeQueryOptions['eligibilityResolver'];
  }
): PromotedKnowledgeEntry[] {
  const facts =
    options.recordFacts ?? ((doc: string) => readPromotedRecordFrontmatter(knowledgeBase, doc));
  const ranked = queryKnowledge(index, topic, {
    maxResults: index.hints.length,
    includeScores: true,
    ...(options.scope ? { scopeContext: options.scope } : {}),
    ...(options.eligibilityResolver ? { eligibilityResolver: options.eligibilityResolver } : {}),
  });
  const limit = Math.max(0, Math.floor(options.limit));
  const out: PromotedKnowledgeEntry[] = [];
  // `queryKnowledge` returns score desc: once `limit` entries are kept, only
  // hits tying the lowest kept score can still change the cut.
  let cutScore: number | undefined;
  for (const hint of ranked) {
    if (limit === 0) break;
    const documentPath = repoRelative(hint.source);
    if (!documentPath || !isPromotedKnowledgePath(documentPath)) continue;
    if (!memoryScopeAllowsRead(promotedRecordSourceScope(documentPath), options.reader)) continue;
    const score = typeof hint.score === 'number' ? hint.score : 0;
    if (score < (options.minScore ?? Number.MIN_VALUE)) continue;
    if (cutScore !== undefined && score < cutScore) break;
    const record = facts(documentPath);
    if (record.retired) continue;
    out.push({
      path: documentPath,
      title: hint.topic,
      excerpt: hint.hint.trim().replace(/\s+/g, ' ').slice(0, EXCERPT_MAX_CHARS) || hint.topic,
      tags: hint.tags ?? [],
      ...(hint.source_sha256 ? { source_sha256: hint.source_sha256 } : {}),
      score,
      ...(record.dated ? { last_updated: record.dated } : {}),
    });
    if (out.length === limit) cutScore = score;
  }
  return out
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit);
}

/**
 * Promoted records relevant to `topic`, readable by `scope`, best first
 * (score desc, then path). Fail-open: any error yields `[]`.
 */
export async function findRelevantPromotedKnowledge(
  input: FindRelevantPromotedKnowledgeInput
): Promise<PromotedKnowledgeEntry[]> {
  const limit = Math.max(0, Math.floor(input.limit ?? 5));
  if (!limit || !input.topic.trim()) return [];
  const reader: ScopeContext = input.scope ?? { tier: 'public' };
  try {
    const knowledgeBase = knowledgeBaseFor(input.rootDir);
    const index = await buildPromotedKnowledgeIndex(knowledgeBase);
    if (input.onCorpus) {
      const documents: PromotedCorpusDocument[] = [];
      for (const hint of index.hints) {
        if (hint.parentSource) continue;
        const documentPath = repoRelative(hint.source);
        if (!documentPath || !isPromotedKnowledgePath(documentPath)) continue;
        if (!memoryScopeAllowsRead(promotedRecordSourceScope(documentPath), reader)) continue;
        documents.push({
          path: documentPath,
          title: hint.topic,
          tags: hint.tags ?? [],
          excerpt: hint.hint.trim().replace(/\s+/g, ' ').slice(0, EXCERPT_MAX_CHARS),
        });
      }
      input.onCorpus(documents);
    }
    return rankPromotedKnowledge(index, knowledgeBase, input.topic, {
      reader,
      limit,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
    });
  } catch (error) {
    logger.warn(
      `[memory-loop] promoted knowledge retrieval skipped — ${
        error instanceof Error ? error.message : String(error)
      } | next: inspect knowledge/product/evolution and the knowledge index | evidence: topic=${input.topic.slice(0, 80)}`
    );
    return [];
  }
}

/**
 * Retirement and date of one promoted record, read from its frontmatter. A
 * replaced (`superseded_by`) or withdrawn (`validity`) record is retired; an
 * unreadable one counts as retired (fail-closed for delivery). For lanes
 * that rank outside this module (tenant retrieval); read under the reader's
 * own authority.
 */
export function promotedRecordFacts(
  documentPath: string,
  rootDir?: string
): { retired: boolean; dated: string } {
  const facts = readPromotedRecordFrontmatter(knowledgeBaseFor(rootDir), documentPath);
  return { retired: facts.retired, dated: facts.dated };
}

/**
 * Merges the promoted lane with the tenant lane by score (tenant first on a
 * tie), skipping paths already delivered, up to `cap`. One rule for the
 * mission context pack and prompt-time recall into direct host sessions.
 */
export function mergeTenantKnowledgeHints<T extends { path: string; score?: number }>(input: {
  promoted: readonly T[];
  tenant: readonly T[];
  cap: number;
  deliveredPaths: ReadonlySet<string>;
}): T[] {
  const out: T[] = [];
  const seen = new Set(input.deliveredPaths);
  let d = 0;
  let t = 0;
  while (out.length < input.cap && (d < input.promoted.length || t < input.tenant.length)) {
    const promotedHead = input.promoted[d];
    const tenantHead = input.tenant[t];
    let takeTenant: boolean;
    if (!promotedHead) takeTenant = true;
    else if (!tenantHead) takeTenant = false;
    else takeTenant = (tenantHead.score ?? 0) >= (promotedHead.score ?? 0);
    const next = takeTenant ? tenantHead! : promotedHead!;
    if (takeTenant) t += 1;
    else d += 1;
    if (seen.has(next.path)) continue;
    seen.add(next.path);
    out.push(next);
  }
  return out;
}

type EligibilityResolver = ReturnType<typeof createMemoryEligibilityResolver>;

/** Eligibility per document, cached for a batch over an unchanged corpus and one reader. */
function memoizedEligibilityResolver(): EligibilityResolver {
  const resolve = createMemoryEligibilityResolver();
  const cache = new Map<string, ReturnType<EligibilityResolver>>();
  return (input) => {
    const key = JSON.stringify([
      input.documentPath,
      input.sha256,
      input.scope,
      input.consumerScope,
    ]);
    let result = cache.get(key);
    if (!result) {
      result = resolve(input);
      cache.set(key, result);
    }
    return result;
  };
}

/** Query words of a record's own cue used to probe reachability. */
export const PROMOTED_REACH_PROBE_WORDS = 3;
/** A probe must rank the record within this many promoted results (the largest pack budget). */
export const PROMOTED_REACH_PROBE_LIMIT = 5;

/**
 * Counts-only reach of the product/public promoted lane. Safe for public
 * surfaces: no record path, title or tenant appears here.
 */
export interface PromotedKnowledgeReach {
  /** Live (non-retired) promoted records probed. */
  measured: number;
  /** Title-cue reachability: records a probe from their own title cue delivers (rank and score). */
  reachable: number;
  /** Records whose frontmatter carries at least one tag. */
  tagged: number;
  /** Records whose frontmatter carries a `title`. */
  titled: number;
}

export interface MeasurePromotedKnowledgeReachInput {
  /** Test seam: repo root containing a fixture `knowledge/`. */
  rootDir?: string;
  probeWords?: number;
  limit?: number;
  minScore?: number;
}

/** The record's own cue: the first query words of its indexed title. */
export function promotedReachProbe(title: string, words = PROMOTED_REACH_PROBE_WORDS): string {
  return knowledgeQueryWords(title).slice(0, Math.max(1, words)).join(' ');
}

/**
 * Title-cue reachability of promoted memory: for every live product/public
 * promoted record, a probe built from its own title cue is ranked through the
 * same index and ranking delivery uses (public reader). The record is
 * reachable when it is among the first `limit` results at or above the
 * delivery min score. This is a floor, not a findability measure: the probe
 * reuses words from the record's own title, so it cannot show the effect of
 * tags or how task-shaped queries (mission topics) rank the record.
 * Fail-open: an unreadable corpus yields `undefined`.
 */
export async function measurePromotedKnowledgeReach(
  input: MeasurePromotedKnowledgeReachInput = {}
): Promise<PromotedKnowledgeReach | undefined> {
  const limit = Math.max(1, Math.floor(input.limit ?? PROMOTED_REACH_PROBE_LIMIT));
  const minScore = input.minScore ?? PROMOTED_KNOWLEDGE_MIN_SCORE;
  const reader: ScopeContext = { tier: 'public' };
  try {
    const knowledgeBase = knowledgeBaseFor(input.rootDir);
    const index = await buildPromotedKnowledgeIndex(knowledgeBase);
    const frontmatter = new Map<string, PromotedRecordFrontmatter>();
    const facts = (documentPath: string) => {
      let cached = frontmatter.get(documentPath);
      if (!cached) {
        cached = readPromotedRecordFrontmatter(knowledgeBase, documentPath);
        frontmatter.set(documentPath, cached);
      }
      return cached;
    };
    const documents = index.hints
      .filter((hint) => !hint.parentSource)
      .map((hint) => ({ hint, documentPath: repoRelative(hint.source) }))
      .filter(
        (entry): entry is { hint: KnowledgeHint; documentPath: string } =>
          Boolean(entry.documentPath) &&
          memoryScopeAllowsRead(promotedRecordSourceScope(entry.documentPath!), reader) &&
          !facts(entry.documentPath!).retired
      )
      .sort((a, b) =>
        a.documentPath < b.documentPath ? -1 : a.documentPath > b.documentPath ? 1 : 0
      );
    // One index pass and one memoized eligibility resolver serve every probe:
    // each document's eligibility is resolved once, not once per probe, so
    // the run stays linear in records (plus the lexical scan per probe).
    const eligibilityResolver = memoizedEligibilityResolver();
    const reach: PromotedKnowledgeReach = { measured: 0, reachable: 0, tagged: 0, titled: 0 };
    for (const { hint, documentPath } of documents) {
      reach.measured += 1;
      if ((hint.tags ?? []).length > 0) reach.tagged += 1;
      if (facts(documentPath).titled) reach.titled += 1;
      const probe = promotedReachProbe(hint.topic, input.probeWords);
      if (!probe) continue;
      const delivered = rankPromotedKnowledge(index, knowledgeBase, probe, {
        reader,
        minScore,
        limit,
        recordFacts: facts,
        eligibilityResolver,
      });
      if (delivered.some((entry) => entry.path === documentPath)) reach.reachable += 1;
    }
    return reach;
  } catch (error) {
    logger.warn(
      `[memory-loop] promoted knowledge reach not measured — ${
        error instanceof Error ? error.message : String(error)
      } | next: inspect knowledge/product/evolution and the knowledge index | evidence: measurePromotedKnowledgeReach`
    );
    return undefined;
  }
}

/** One-line summary for prompt injection or UI display. */
export function formatPromotedKnowledgeSummary(entry: PromotedKnowledgeEntry): string {
  const tags = entry.tags.length ? ` [${entry.tags.slice(0, 3).join(', ')}]` : '';
  return `- ${entry.title}${tags} (score=${entry.score.toFixed(2)})\n  ${entry.excerpt.slice(0, 160)}…\n  source: ${entry.path}`;
}

/**
 * @deprecated D8 retired the `distill_*` injector lane. Kept for one release
 * as an alias over the promoted lane; use {@link PromotedKnowledgeEntry}.
 */
export type DistilledKnowledgeEntry = PromotedKnowledgeEntry;

/** @deprecated Use {@link FindRelevantPromotedKnowledgeInput}; `tags` join the topic. */
export interface FindRelevantInput {
  topic: string;
  tags?: string[];
  limit?: number;
  minScore?: number;
  scope?: ScopeContext;
}

/**
 * @deprecated D8: the `distill_*` corpus is historical and its injector is
 * deleted. This alias queries promoted records instead (tags join the topic).
 * Use {@link findRelevantPromotedKnowledge}; removed in the next release.
 */
export async function findRelevantDistilledKnowledge(
  input: FindRelevantInput
): Promise<DistilledKnowledgeEntry[]> {
  return findRelevantPromotedKnowledge({
    topic: [input.topic, ...(input.tags ?? [])].filter(Boolean).join(' '),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
  });
}

/** @deprecated Use {@link formatPromotedKnowledgeSummary}. */
export const formatDistilledKnowledgeSummary = formatPromotedKnowledgeSummary;
