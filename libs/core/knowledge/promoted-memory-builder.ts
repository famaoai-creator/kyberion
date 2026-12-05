/** Record construction and rendering, independent of publisher and approval orchestration. */
import type { StorageDataTier } from '../storage-layout.js';
import type { DistillCandidateRecord } from './distill-candidate-registry.js';
import type { OrganizationWorkLoopSummary } from '../workforce/work-design.js';
import type { MemoryScopeEnvelope } from './memory-scope.js';
import { assertScopedLearningScope } from './scoped-learning-domain.js';
import { nowIso } from '../foundation/time.js';
import * as path from 'node:path';
import { segmentWords } from '../foundation/locale-normalize.js';
import { KNOWLEDGE_TIERS } from '../foundation/knowledge-tier.js';
import { loadProductConceptRegistry } from './product-concept-registry.js';
import {
  resolvePromotedReportAudience,
  resolvePromotedReportOutputFormat,
  resolvePromotedReportTemplateSections,
} from './promoted-report-template-policy.js';

interface PromotedMemoryRecordBase {
  scope?: MemoryScopeEnvelope;
  approved_payload_digest?: string;
  record_id: string;
  kind: 'pattern' | 'sop_candidate' | 'knowledge_hint' | 'report_template';
  tier: StorageDataTier;
  knowledge_domain: 'product' | 'organization' | 'personal';
  owner_nhi?: string;
  title: string;
  summary: string;
  candidate_id: string;
  supersedes?: string;
  superseded_by?: string;
  project_id?: string;
  track_id?: string;
  track_name?: string;
  task_session_id?: string;
  specialist_id?: string;
  locale?: string;
  work_loop?: OrganizationWorkLoopSummary;
  artifact_ids?: string[];
  evidence_refs?: string[];
  created_at: string;
  /** KL-05: branch of the checkout the record was written into (omitted when git is unavailable). */
  source_branch?: string;
  /** KL-05: HEAD commit of that checkout at promotion time. */
  source_commit?: string;
  /**
   * Retrieval frontmatter (`title`, `tags`, `last_updated`, affinities) derived
   * deterministically from the record's own fields at promotion time. Stored
   * on the record so the Markdown stays a pure rendering of the JSON; records
   * written before this field existed render byte-identically without it.
   */
  retrieval_metadata?: PromotedMemoryRetrievalMetadata;
}

/** Frontmatter that lets the knowledge index find a promoted record. */
export interface PromotedMemoryRetrievalMetadata {
  /** Lesson heading (never a bare mission id). */
  title: string;
  /** Structural tags (kind, tier, domain) followed by capped content tags. */
  tags: string[];
  /** Promotion date (YYYY-MM-DD) taken from `created_at`. */
  last_updated?: string;
  /** Present only when the candidate declared it or its work loop names team roles. */
  role_affinity?: string[];
  /** Present only when the candidate declared it. */
  runtime_stages?: string[];
}

/** Concept-registry entry shape used for concept-id tags. */
export interface PromotedMemoryConceptTerm {
  id: string;
  term: string;
}

export interface DerivePromotedMemoryRetrievalOptions {
  /** Concept-registry terms to match against the lesson heading and summary. */
  concepts?: readonly PromotedMemoryConceptTerm[];
  /** Tags declared by the candidate (curated frontmatter or metadata.tags). */
  declaredTags?: readonly string[];
  roleAffinity?: readonly string[];
  runtimeStages?: readonly string[];
}

export interface PromotedPatternRecord extends PromotedMemoryRecordBase {
  kind: 'pattern';
  applicability: string[];
  reusable_steps: string[];
  expected_outcome: string;
}

export interface PromotedSopRecord extends PromotedMemoryRecordBase {
  kind: 'sop_candidate';
  procedure_steps: string[];
  safety_notes: string[];
  escalation_conditions: string[];
}

export interface PromotedKnowledgeHintRecord extends PromotedMemoryRecordBase {
  kind: 'knowledge_hint';
  hint_scope: string;
  hint_triggers: string[];
  recommended_refs: string[];
  /** Curated durable payload; rendered under `## Content` (embedded frontmatter and the duplicated H1 are stripped). */
  content?: string;
}

export interface PromotedReportTemplateRecord extends PromotedMemoryRecordBase {
  kind: 'report_template';
  template_sections: string[];
  audience: string;
  output_format: string;
}

export type PromotedMemoryRecord =
  | PromotedPatternRecord
  | PromotedSopRecord
  | PromotedKnowledgeHintRecord
  | PromotedReportTemplateRecord;

export function normalizePromotedMemoryLines(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n|;/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function fallbackSteps(summary: string, defaults: string[]): string[] {
  const lines = summary
    .split(/[。.!?\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : defaults;
}

function yamlOptionalString(value: string | undefined): string {
  return value?.trim() ? value : '""';
}

/**
 * Renders a curated hint payload as markdown body lines: an embedded
 * frontmatter block is dropped, the H1 that duplicates the record title is
 * skipped, and remaining headings are demoted one level so they nest under
 * the `## Content` section.
 */
function formatHintContentLines(content: string): string[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) start = close + 1;
  }
  let first = start;
  while (first < lines.length && !lines[first].trim()) first += 1;
  if (first < lines.length && /^#\s/.test(lines[first])) {
    first += 1;
    while (first < lines.length && !lines[first].trim()) first += 1;
  }
  return lines.slice(first).map((line) => line.replace(/^(#{1,5})(\s)/, '#$1$2'));
}

/** Per-source caps for content tags; `total` caps the whole list, structural kind/tier/domain tags included. */
export const PROMOTED_MEMORY_TAG_LIMITS = {
  declared: 4,
  concepts: 3,
  paths: 4,
  salient: 4,
  total: 14,
} as const;
/** A trigger phrase longer than this is rendered as a short cue. */
export const PROMOTED_MEMORY_CUE_MAX_CHARS = 120;
const RETRIEVAL_TITLE_MAX_CHARS = 120;

/** Words never taken as a salient cue/tag term; shared with prompt-time recall. */
export const SALIENT_STOPWORDS: ReadonlySet<string> = new Set([
  'about',
  'after',
  'also',
  'because',
  'before',
  'being',
  'between',
  'both',
  'does',
  'each',
  'every',
  'from',
  'have',
  'into',
  'itself',
  'just',
  'like',
  'made',
  'make',
  'must',
  'never',
  'only',
  'other',
  'over',
  'same',
  'should',
  'some',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'under',
  'until',
  'used',
  'uses',
  'using',
  'verified',
  'very',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'without',
  'would',
  'mission',
  'completion',
  'summary',
]);
const GENERIC_PATH_STEMS = new Set([
  'index',
  'readme',
  'manifest',
  'package',
  'implementation-report',
  'test-report',
  'design-spec',
  'distillation',
  'review',
]);
const PATH_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.py',
  '.sh',
];
const TOKEN_SEPARATORS = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '`',
  "'",
  '"',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ';',
  '<',
  '>',
  '|',
]);
const TRAILING_PUNCTUATION = new Set(['.', ':', ',', ';', '!', '?']);
const HIRAGANA_ONLY = /^[\p{Script=Hiragana}ー]+$/u;
const ASCII_WORD = /^[a-z0-9][a-z0-9_-]*$/;

function splitTokens(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of text) {
    if (TOKEN_SEPARATORS.has(char)) {
      if (current) out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) out.push(current);
  return out;
}

function trimTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(token[end - 1])) end -= 1;
  return token.slice(0, end);
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

/** Lowercase, YAML-flow-safe tag token (letters, digits, `.`, `_`, `-`). */
export function normalizePromotedMemoryTag(value: string): string {
  return trimDashes(
    value
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
  ).slice(0, 64);
}

function isMissionIdToken(token: string): boolean {
  return token.toLowerCase().startsWith('msn-');
}

function containsMissionId(text: string): boolean {
  return splitTokens(text).some((token) => isMissionIdToken(trimTrailingPunctuation(token)));
}

function withoutMissionIds(text: string): string {
  return splitTokens(text)
    .filter((token) => !isMissionIdToken(trimTrailingPunctuation(token)))
    .join(' ');
}

/** Cuts at the last word boundary within `max` characters. */
function capAtWord(text: string, max: number): string {
  const collapsed = splitWhitespace(text).join(' ');
  if (collapsed.length <= max) return collapsed;
  const head = collapsed.slice(0, max);
  const lastSpace = head.lastIndexOf(' ');
  return `${(lastSpace > max / 2 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}

function splitWhitespace(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of text) {
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (current) out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) out.push(current);
  return out;
}

/** First sentence of `text` (ends at `. `, `。`, `! `, `? ` or a newline). */
function firstSentence(text: string): string {
  const value = text.trim();
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === '\n' || char === '。') return value.slice(0, char === '。' ? i + 1 : i).trim();
    if (
      (char === '.' || char === '!' || char === '?') &&
      (i + 1 === value.length || value[i + 1] === ' ')
    ) {
      return value.slice(0, i).trim();
    }
  }
  return value;
}

/** Short trigger cue: the first sentence, capped at a word boundary. */
export function promotedMemoryCue(text: string): string {
  return capAtWord(firstSentence(text) || text, PROMOTED_MEMORY_CUE_MAX_CHARS);
}

/**
 * Retrieval title: the lesson heading, unless it is mission-id shaped (then
 * the summary's first sentence, mission ids removed). Never empty.
 */
export function derivePromotedMemoryTitle(title: string, summary: string): string {
  const heading = title.trim();
  if (heading && !containsMissionId(heading)) return capAtWord(heading, RETRIEVAL_TITLE_MAX_CHARS);
  const fromSummary = withoutMissionIds(firstSentence(summary)).trim();
  if (fromSummary) return capAtWord(fromSummary, RETRIEVAL_TITLE_MAX_CHARS);
  const strippedHeading = withoutMissionIds(heading).trim();
  return capAtWord(strippedHeading || heading || 'Promoted lesson', RETRIEVAL_TITLE_MAX_CHARS);
}

/** Salient terms of `text`, in order of first appearance (deterministic). */
export function promotedMemorySalientTerms(text: string, limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  // Identifier-shaped words (snake_case, dotted) contribute their parts.
  const words = segmentWords(text).flatMap((raw) => raw.toLowerCase().split(/[_.]/));
  for (const word of words) {
    if (!word) continue;
    const ascii = ASCII_WORD.test(word);
    const keep = ascii
      ? word.length >= 4 &&
        !SALIENT_STOPWORDS.has(word) &&
        !isMissionIdToken(word) &&
        !/^\d+$/.test(word)
      : word.length >= 2 && !HIRAGANA_ONLY.test(word);
    if (!keep) continue;
    const tag = normalizePromotedMemoryTag(word);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= limit) break;
  }
  return out;
}

/** Rank of a knowledge tier (public < confidential < personal); -1 when not a tier. */
function tierRank(tier: string): number {
  return (KNOWLEDGE_TIERS as readonly string[]).indexOf(tier);
}

/**
 * Repo-relative canonical form of a path-like reference: `\\` becomes `/`,
 * `//` and `/./` collapse (same normalization as `isPublicMemoryEvidencePath`).
 * Absolute or `..` references yield `undefined`.
 */
function canonicalReference(value: string): string | undefined {
  const normalized = value.trim().toLowerCase().split('\\').join('/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return undefined;
  }
  const canonical = path.posix.normalize(normalized);
  return canonical.startsWith('./') ? canonical.slice(2) : canonical;
}

/** A token that names a path: contains a separator or ends with a known file extension. */
function isPathLikeToken(token: string): boolean {
  const lower = trimTrailingPunctuation(token.trim()).toLowerCase();
  return (
    lower.includes('/') ||
    lower.includes('\\') ||
    PATH_EXTENSIONS.some((extension) => lower.endsWith(extension))
  );
}

/** `text` with path-like tokens removed (whitespace-separated, linear). */
function withoutPathTokens(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      splitWhitespace(line)
        .filter((token) => !isPathLikeToken(token))
        .join(' ')
    )
    .join('\n');
}

/** Knowledge roots a public record may name. */
const PUBLIC_KNOWLEDGE_PREFIXES = ['knowledge/public/', 'knowledge/product/'];
/** Non-knowledge repository roots (product source and docs) a public record may name. */
const PUBLIC_REPOSITORY_ROOTS = new Set([
  'libs',
  'scripts',
  'pipelines',
  'docs',
  'tests',
  'presence',
  'satellites',
  'plugins',
  'templates',
  'tools',
]);

/**
 * Allow-list for public records: a bare file name, a path under a public
 * knowledge root, or a path under a product-source root. Everything else —
 * `confidential/…`, `personal/…`, `customer/…`, `knowledge/<higher tier>/…`,
 * runtime state — is not tagged.
 */
function isPublicTagReference(value: string): boolean {
  const canonical = canonicalReference(value);
  if (!canonical) return false;
  if (!canonical.includes('/')) return true;
  if (PUBLIC_KNOWLEDGE_PREFIXES.some((prefix) => canonical.startsWith(prefix))) return true;
  return PUBLIC_REPOSITORY_ROOTS.has(canonical.slice(0, canonical.indexOf('/')));
}

/** Tier rank of a `knowledge/<tier>/...` reference inside `value`; -1 when none. */
function referencedTierRank(value: string): number {
  const lower = value.toLowerCase().split('\\').join('/').split('/./').join('/');
  let highest = -1;
  let from = 0;
  while (from < lower.length) {
    const at = lower.indexOf('knowledge/', from);
    if (at < 0) break;
    let rest = lower.slice(at + 'knowledge/'.length);
    let skip = 0;
    while (skip < rest.length && rest[skip] === '/') skip += 1;
    rest = rest.slice(skip);
    const end = rest.indexOf('/');
    highest = Math.max(highest, tierRank(end < 0 ? rest : rest.slice(0, end)));
    from = at + 1;
  }
  return highest;
}

/** True when `value` names nothing above `recordTier` (a path into a higher tier, or a higher tier itself). */
function withinRecordTier(value: string, recordTier: string | undefined): boolean {
  if (!recordTier) return true;
  const ceiling = tierRank(recordTier);
  if (ceiling < 0) return true;
  return (
    referencedTierRank(value) <= ceiling && tierRank(normalizePromotedMemoryTag(value)) <= ceiling
  );
}

function pathTokenStem(token: string, recordTier?: string): string | undefined {
  const cleaned = trimTrailingPunctuation(token);
  if (!cleaned || cleaned.includes('://')) return undefined;
  const lower = canonicalReference(cleaned);
  if (!lower || lower.startsWith('active/')) return undefined;
  // A public record tags only allow-listed references; other tiers block
  // references into a higher tier.
  const allowed =
    recordTier === KNOWLEDGE_TIERS[0]
      ? isPublicTagReference(lower)
      : withinRecordTier(lower, recordTier);
  if (!allowed) return undefined;
  const extension = PATH_EXTENSIONS.find((ext) => lower.endsWith(ext));
  if (!extension) return undefined;
  const base = lower.slice(lower.lastIndexOf('/') + 1, lower.length - extension.length);
  const stem = normalizePromotedMemoryTag(base);
  if (!stem || stem.length < 3 || stem.length > 48 || GENERIC_PATH_STEMS.has(stem))
    return undefined;
  return stem;
}

/**
 * Stable tokens for module/file paths referenced in the record text and refs.
 * With `recordTier`, paths into a higher knowledge tier are skipped.
 */
export function promotedMemoryPathTags(
  texts: readonly string[],
  limit: number,
  recordTier?: string
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const token of splitTokens(text)) {
      const stem = pathTokenStem(token, recordTier);
      if (!stem || seen.has(stem)) continue;
      seen.add(stem);
      out.push(stem);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function wordBoundaryAt(text: string, index: number, length: number): boolean {
  const isWordChar = (char: string | undefined) => !!char && /[\p{L}\p{N}_]/u.test(char);
  return !isWordChar(text[index - 1]) && !isWordChar(text[index + length]);
}

/** Concept-registry ids whose term or id appears in `text`, by first position. */
export function promotedMemoryConceptTags(
  text: string,
  concepts: readonly PromotedMemoryConceptTerm[],
  limit: number
): string[] {
  const lower = text.toLowerCase();
  const hits: Array<{ id: string; at: number }> = [];
  for (const concept of concepts) {
    let best = -1;
    for (const needle of [concept.term.toLowerCase(), concept.id.toLowerCase()]) {
      if (needle.length < 3) continue;
      let from = 0;
      while (from <= lower.length) {
        const at = lower.indexOf(needle, from);
        if (at < 0) break;
        if (wordBoundaryAt(lower, at, needle.length)) {
          if (best < 0 || at < best) best = at;
          break;
        }
        from = at + 1;
      }
    }
    if (best >= 0) hits.push({ id: concept.id, at: best });
  }
  return hits
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((hit) => normalizePromotedMemoryTag(hit.id));
}

function recordBodyTexts(record: PromotedMemoryRecord): string[] {
  switch (record.kind) {
    case 'pattern':
      return [...record.applicability, ...record.reusable_steps, record.expected_outcome];
    case 'sop_candidate':
      return record.procedure_steps;
    case 'knowledge_hint':
      return [
        record.hint_scope,
        ...record.hint_triggers,
        ...(record.content ? [record.content] : []),
        ...record.recommended_refs,
      ];
    case 'report_template':
      return [...record.template_sections, record.audience, record.output_format];
  }
}

function cleanList(values: unknown): string[] | undefined {
  // Only an array is a list; a bare string must never be iterated per character.
  if (!Array.isArray(values)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const token = normalizePromotedMemoryTag(value);
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out.length > 0 ? out : undefined;
}

function structuralTags(
  record: Pick<PromotedMemoryRecord, 'kind' | 'tier' | 'knowledge_domain'>
): string[] {
  return [
    ...new Set([record.kind, record.tier, record.knowledge_domain].map(normalizePromotedMemoryTag)),
  ];
}

/** Tags beyond the structural kind/tier/domain lane — the ones that make a record findable. */
export function promotedMemoryContentTags(
  record: Pick<PromotedMemoryRecord, 'kind' | 'tier' | 'knowledge_domain'>,
  metadata: Pick<PromotedMemoryRetrievalMetadata, 'tags'>
): string[] {
  const structural = new Set(structuralTags(record));
  return metadata.tags.filter((tag) => !structural.has(tag));
}

/**
 * Pure derivation of a promoted record's retrieval frontmatter from the
 * record's own fields. The builder stores the result on new records; the
 * same function proposes frontmatter for an existing record (backfill).
 */
export function derivePromotedMemoryRetrievalMetadata(
  record: PromotedMemoryRecord,
  options: DerivePromotedMemoryRetrievalOptions = {}
): PromotedMemoryRetrievalMetadata {
  const title = derivePromotedMemoryTitle(record.title, record.summary);
  const lead = `${title} ${record.title} ${record.summary}`;
  const limits = PROMOTED_MEMORY_TAG_LIMITS;
  const tags: string[] = structuralTags(record);
  const add = (values: readonly string[]) => {
    for (const value of values) {
      if (tags.length >= limits.total) return;
      if (value && !tags.includes(value)) tags.push(value);
    }
  };
  const declared = (options.declaredTags || []).filter(
    (tag) =>
      withinRecordTier(String(tag), record.tier) &&
      // A path-like declared tag on a public record must pass the path allow-list.
      (record.tier !== KNOWLEDGE_TIERS[0] ||
        !isPathLikeToken(String(tag)) ||
        isPublicTagReference(String(tag)))
  );
  add((cleanList(declared) || []).slice(0, limits.declared));
  add(promotedMemoryConceptTags(lead, options.concepts || [], limits.concepts));
  add(
    promotedMemoryPathTags(
      [record.title, record.summary, ...recordBodyTexts(record), ...(record.evidence_refs || [])],
      limits.paths,
      record.tier
    )
  );
  // Path-like tokens reach tags only through the path rules above.
  add(promotedMemorySalientTerms(withoutPathTokens(`${title}\n${record.summary}`), limits.salient));
  const createdDate = record.created_at.slice(0, 10);
  const roleAffinity =
    cleanList(options.roleAffinity) || cleanList(record.work_loop?.teaming?.team_roles);
  const runtimeStages = cleanList(options.runtimeStages);
  return {
    title,
    tags,
    ...(/^\d{4}-\d{2}-\d{2}$/.test(createdDate) ? { last_updated: createdDate } : {}),
    ...(roleAffinity ? { role_affinity: roleAffinity } : {}),
    ...(runtimeStages ? { runtime_stages: runtimeStages } : {}),
  };
}

/**
 * Proposed retrieval frontmatter for an existing promoted record, derived from
 * the record's stored fields only. Inputs that exist only on the original
 * candidate (declared tags, declared role/stage affinities) are unavailable,
 * so the proposal can be narrower than what the builder stores for a new
 * record. Pure and read-only: writing it is the caller's approval-gated backfill.
 */
export function proposePromotedMemoryFrontmatter(
  record: PromotedMemoryRecord,
  options: Pick<DerivePromotedMemoryRetrievalOptions, 'concepts'> = {}
): PromotedMemoryRetrievalMetadata {
  return derivePromotedMemoryRetrievalMetadata(record, options);
}

/** Concept-registry terms for concept-id tags; empty when the registry is unreadable. */
export function loadPromotedMemoryConceptTerms(): PromotedMemoryConceptTerm[] {
  try {
    return [...loadProductConceptRegistry().values()].map(({ id, term }) => ({ id, term }));
  } catch {
    return [];
  }
}

function retrievalFrontmatterLines(
  metadata: PromotedMemoryRetrievalMetadata | undefined
): string[] {
  if (!metadata) return [];
  return [
    `title: ${JSON.stringify(metadata.title)}`,
    `tags: ${JSON.stringify(metadata.tags)}`,
    ...(metadata.last_updated ? [`last_updated: ${metadata.last_updated}`] : []),
    ...(metadata.role_affinity ? [`role_affinity: ${JSON.stringify(metadata.role_affinity)}`] : []),
    ...(metadata.runtime_stages
      ? [`runtime_stages: ${JSON.stringify(metadata.runtime_stages)}`]
      : []),
  ];
}

export function buildPromotedMemoryMarkdown(record: PromotedMemoryRecord): string {
  const frontmatter = [
    `---`,
    ...retrievalFrontmatterLines(record.retrieval_metadata),
    `record_id: ${record.record_id}`,
    `kind: ${record.kind}`,
    `tier: ${record.tier}`,
    `knowledge_domain: ${record.knowledge_domain}`,
    `owner_nhi: ${yamlOptionalString(record.owner_nhi)}`,
    `candidate_id: ${record.candidate_id}`,
    ...(record.scope ? [`scope: ${JSON.stringify(record.scope)}`] : []),
    ...(record.approved_payload_digest
      ? [`approved_payload_digest: ${record.approved_payload_digest}`]
      : []),
    `supersedes: ${yamlOptionalString(record.supersedes)}`,
    `superseded_by: ${yamlOptionalString(record.superseded_by)}`,
    `project_id: ${yamlOptionalString(record.project_id)}`,
    `task_session_id: ${yamlOptionalString(record.task_session_id)}`,
    `specialist_id: ${yamlOptionalString(record.specialist_id)}`,
    `locale: ${yamlOptionalString(record.locale)}`,
    `created_at: ${record.created_at}`,
    ...(record.source_branch ? [`source_branch: ${record.source_branch}`] : []),
    ...(record.source_commit ? [`source_commit: ${record.source_commit}`] : []),
    `---`,
    ``,
    `# ${record.title}`,
    ``,
    record.summary,
    ``,
  ];
  if (record.kind === 'pattern') {
    return [
      ...frontmatter,
      `## Applicability`,
      ``,
      ...record.applicability.map((item) => `- ${item}`),
      ``,
      `## Reusable Steps`,
      ``,
      ...record.reusable_steps.map((item, index) => `${index + 1}. ${item}`),
      ``,
      `## Expected Outcome`,
      ``,
      record.expected_outcome,
      ``,
      `## Evidence`,
      ``,
      ...(record.evidence_refs || []).map((ref) => `- ${ref}`),
      ``,
      `## Artifacts`,
      ``,
      ...(record.artifact_ids || []).map((id) => `- ${id}`),
    ].join('\n');
  }
  if (record.kind === 'sop_candidate') {
    return [
      ...frontmatter,
      `## Procedure Steps`,
      ``,
      ...record.procedure_steps.map((item, index) => `${index + 1}. ${item}`),
      ``,
      `## Safety Notes`,
      ``,
      ...record.safety_notes.map((item) => `- ${item}`),
      ``,
      `## Escalation Conditions`,
      ``,
      ...record.escalation_conditions.map((item) => `- ${item}`),
      ``,
      `## Evidence`,
      ``,
      ...(record.evidence_refs || []).map((ref) => `- ${ref}`),
      ``,
      `## Artifacts`,
      ``,
      ...(record.artifact_ids || []).map((id) => `- ${id}`),
    ].join('\n');
  }
  if (record.kind === 'knowledge_hint') {
    return [
      ...frontmatter,
      `## Hint Scope`,
      ``,
      record.hint_scope,
      ``,
      `## Trigger Phrases`,
      ``,
      ...record.hint_triggers.map((item) => `- ${item}`),
      ``,
      ...(record.content ? [`## Content`, ``, ...formatHintContentLines(record.content), ``] : []),
      `## Recommended References`,
      ``,
      ...record.recommended_refs.map((item) => `- ${item}`),
      ``,
      `## Evidence`,
      ``,
      ...(record.evidence_refs || []).map((ref) => `- ${ref}`),
      ``,
      `## Artifacts`,
      ``,
      ...(record.artifact_ids || []).map((id) => `- ${id}`),
    ].join('\n');
  }
  return [
    ...frontmatter,
    `## Audience`,
    ``,
    record.audience,
    ``,
    `## Output Format`,
    ``,
    record.output_format,
    ``,
    `## Template Sections`,
    ``,
    ...record.template_sections.map((item, index) => `${index + 1}. ${item}`),
    ``,
    `## Evidence`,
    ``,
    ...(record.evidence_refs || []).map((ref) => `- ${ref}`),
    ``,
    `## Artifacts`,
    ``,
    ...(record.artifact_ids || []).map((id) => `- ${id}`),
  ].join('\n');
}

/** Tags declared by the candidate: `metadata.tags`, then curated hint frontmatter tags. */
function declaredCandidateTags(metadata: Record<string, unknown>): string[] {
  const declared = normalizePromotedMemoryLines(
    Array.isArray(metadata.tags)
      ? metadata.tags
      : typeof metadata.tags === 'string'
        ? metadata.tags.split(',')
        : []
  );
  const content = typeof metadata.hint_content === 'string' ? metadata.hint_content : '';
  if (content.startsWith('---')) {
    const close = content.indexOf('\n---', 3);
    const frontmatter = close > 0 ? content.slice(3, close) : '';
    const line = frontmatter.split('\n').find((entry) => entry.trimStart().startsWith('tags:'));
    const value = line ? line.slice(line.indexOf(':') + 1).trim() : '';
    if (value.startsWith('[') && value.endsWith(']')) {
      for (const raw of value.slice(1, -1).split(',')) {
        let tag = raw.trim();
        while (tag.startsWith('"') || tag.startsWith("'")) tag = tag.slice(1);
        while (tag.endsWith('"') || tag.endsWith("'")) tag = tag.slice(0, -1);
        if (tag) declared.push(tag);
      }
    }
  }
  return declared;
}

/**
 * Trigger phrases become short cues. A long declared phrase is the lesson
 * body, so when no curated content exists it moves to `content` intact.
 */
function hintTriggersAndContent(
  candidate: DistillCandidateRecord,
  metadata: Record<string, unknown>
): { hint_triggers: string[]; content?: string } {
  const declared = normalizePromotedMemoryLines(metadata.hint_triggers);
  const curated =
    typeof metadata.hint_content === 'string' && metadata.hint_content.trim()
      ? metadata.hint_content
      : undefined;
  const source =
    declared.length > 0 ? declared : [candidate.title, candidate.summary].filter(Boolean);
  const cues = [
    ...new Set(
      source
        .map((phrase) =>
          phrase.length > PROMOTED_MEMORY_CUE_MAX_CHARS ? promotedMemoryCue(phrase) : phrase
        )
        .filter(Boolean)
    ),
  ];
  // Long declared phrases are lesson text: keep every one in the content,
  // appended after curated content unless it already contains them.
  const long = declared.filter((phrase) => phrase.length > PROMOTED_MEMORY_CUE_MAX_CHARS);
  const missing = curated ? long.filter((phrase) => !curated.includes(phrase)) : long;
  const content =
    curated && missing.length > 0
      ? `${curated.trimEnd()}\n\n${missing.join('\n\n')}`
      : (curated ?? (missing.length > 0 ? missing.join('\n\n') : undefined));
  return { hint_triggers: cues.length > 0 ? cues : source, ...(content ? { content } : {}) };
}

function stringList(value: unknown): string[] | undefined {
  const lines = normalizePromotedMemoryLines(value);
  return lines.length > 0 ? lines : undefined;
}

function withRetrievalMetadata(
  record: PromotedMemoryRecord,
  metadata: Record<string, unknown>
): PromotedMemoryRecord {
  const roleAffinity = stringList(metadata.role_affinity);
  const runtimeStages = stringList(metadata.runtime_stages);
  return {
    ...record,
    retrieval_metadata: derivePromotedMemoryRetrievalMetadata(record, {
      concepts: loadPromotedMemoryConceptTerms(),
      declaredTags: declaredCandidateTags(metadata),
      ...(roleAffinity ? { roleAffinity } : {}),
      ...(runtimeStages ? { runtimeStages } : {}),
    }),
  };
}

/**
 * True when promotion would give the candidate at least one content tag
 * (declared, module/file path or salient term — concept-registry tags are
 * not required). A candidate whose record cannot be built falls back to the
 * salient terms of its heading and summary.
 */
export function hasDerivablePromotedMemoryContentTag(candidate: DistillCandidateRecord): boolean {
  try {
    const record = buildPromotedMemoryRecordFields(candidate);
    const metadata = derivePromotedMemoryRetrievalMetadata(record, {
      declaredTags: declaredCandidateTags(candidate.metadata || {}),
    });
    return promotedMemoryContentTags(record, metadata).length > 0;
  } catch {
    const title = derivePromotedMemoryTitle(candidate.title || '', candidate.summary || '');
    return promotedMemorySalientTerms(`${title}\n${candidate.summary || ''}`, 1).length > 0;
  }
}

export function buildPromotedMemoryRecord(candidate: DistillCandidateRecord): PromotedMemoryRecord {
  const record = buildPromotedMemoryRecordFields(candidate);
  return withRetrievalMetadata(record, candidate.metadata || {});
}

function buildPromotedMemoryRecordFields(candidate: DistillCandidateRecord): PromotedMemoryRecord {
  if (candidate.target_kind === 'procedure') {
    throw new Error(
      'Procedure candidates use the procedure promotion gate, not promoted-memory records'
    );
  }
  const tier =
    candidate.tier === 'personal' || candidate.tier === 'public' ? candidate.tier : 'confidential';
  const metadata = candidate.metadata || {};
  const base: PromotedMemoryRecordBase = {
    record_id: candidate.candidate_id,
    ...(candidate.scope && typeof metadata.approved_payload_digest === 'string'
      ? {
          scope: assertScopedLearningScope(candidate.scope),
          approved_payload_digest: metadata.approved_payload_digest,
        }
      : {}),
    kind: candidate.target_kind,
    tier,
    knowledge_domain:
      metadata.knowledge_domain === 'product' || metadata.knowledge_domain === 'personal'
        ? metadata.knowledge_domain
        : 'organization',
    ...(typeof metadata.personal_owner_nhi === 'string'
      ? { owner_nhi: metadata.personal_owner_nhi }
      : {}),
    title: candidate.title,
    summary: candidate.summary,
    candidate_id: candidate.candidate_id,
    supersedes:
      typeof metadata.supersedes === 'string' && metadata.supersedes.trim()
        ? metadata.supersedes.trim()
        : undefined,
    superseded_by:
      typeof metadata.superseded_by === 'string' && metadata.superseded_by.trim()
        ? metadata.superseded_by.trim()
        : undefined,
    project_id: candidate.project_id,
    track_id: candidate.track_id,
    track_name: candidate.track_name,
    task_session_id: candidate.task_session_id,
    specialist_id: candidate.specialist_id,
    locale: candidate.locale,
    work_loop: candidate.work_loop,
    artifact_ids: candidate.artifact_ids,
    evidence_refs: candidate.evidence_refs,
    created_at: nowIso(),
  };
  if (candidate.target_kind === 'pattern') {
    return {
      ...base,
      kind: 'pattern',
      applicability:
        normalizePromotedMemoryLines(metadata.applicability).length > 0
          ? normalizePromotedMemoryLines(metadata.applicability)
          : ['repeatable delivery work', candidate.specialist_id || 'general specialist'],
      reusable_steps:
        normalizePromotedMemoryLines(metadata.reusable_steps).length > 0
          ? normalizePromotedMemoryLines(metadata.reusable_steps)
          : fallbackSteps(candidate.summary, [
              'review the prior outcome',
              'adapt the pattern to the active request',
              'verify the delivered result',
            ]),
      expected_outcome:
        typeof metadata.expected_outcome === 'string' && metadata.expected_outcome.trim()
          ? metadata.expected_outcome.trim()
          : candidate.summary,
    };
  }
  if (candidate.target_kind === 'sop_candidate') {
    return {
      ...base,
      kind: 'sop_candidate',
      procedure_steps:
        normalizePromotedMemoryLines(metadata.procedure_steps).length > 0
          ? normalizePromotedMemoryLines(metadata.procedure_steps)
          : fallbackSteps(candidate.summary, [
              'inspect the current state',
              'apply the standard operator action',
              'confirm the outcome and capture evidence',
            ]),
      safety_notes:
        normalizePromotedMemoryLines(metadata.safety_notes).length > 0
          ? normalizePromotedMemoryLines(metadata.safety_notes)
          : [
              'Require approval before irreversible or high-risk actions.',
              'Capture evidence before and after the action.',
            ],
      escalation_conditions:
        normalizePromotedMemoryLines(metadata.escalation_conditions).length > 0
          ? normalizePromotedMemoryLines(metadata.escalation_conditions)
          : [
              'Unexpected runtime failure',
              'Policy or approval mismatch',
              'Result does not match the expected state',
            ],
    };
  }
  if (candidate.target_kind === 'knowledge_hint') {
    return {
      ...base,
      kind: 'knowledge_hint',
      hint_scope:
        typeof metadata.hint_scope === 'string' && metadata.hint_scope.trim()
          ? metadata.hint_scope.trim()
          : candidate.specialist_id || 'general reasoning',
      recommended_refs:
        normalizePromotedMemoryLines(metadata.recommended_refs).length > 0
          ? normalizePromotedMemoryLines(metadata.recommended_refs)
          : candidate.evidence_refs || [],
      ...hintTriggersAndContent(candidate, metadata),
    };
  }
  return {
    ...base,
    kind: 'report_template',
    template_sections:
      normalizePromotedMemoryLines(metadata.template_sections).length > 0
        ? normalizePromotedMemoryLines(metadata.template_sections)
        : resolvePromotedReportTemplateSections(),
    audience:
      typeof metadata.audience === 'string' && metadata.audience.trim()
        ? metadata.audience.trim()
        : resolvePromotedReportAudience(),
    output_format:
      typeof metadata.output_format === 'string' && metadata.output_format.trim()
        ? metadata.output_format.trim()
        : resolvePromotedReportOutputFormat(),
  };
}
