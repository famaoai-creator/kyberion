/** Independent publication proof; a recorded promotion reference is not proof. */
import * as path from 'node:path';
import { withExecutionContext } from '../authority.js';
import { pathResolver } from '../path-resolver.js';
import { parseSafeJsonInput } from '../foundation/json.js';
import { readTextFile } from '../foundation/text.js';
import { safeLstat, safeRealpath, assertSafeRepositoryPath } from '../secure-io.js';
import {
  buildPromotedMemoryRecord,
  buildPromotedMemoryMarkdown,
  derivePromotedMemoryRetrievalMetadata,
  loadPromotedMemoryConceptTerms,
  normalizePromotedMemoryTag,
  type PromotedMemoryRecord,
  type PromotedMemoryRetrievalMetadata,
} from './promoted-memory-builder.js';
import { normalizeMemoryFact } from './memory-notebook.js';
import type { MemoryCandidate } from './memory-promotion-queue.js';
import { assertScopedLearningApproval } from './scoped-learning-approval-verification.js';
import {
  assertScopedLearningScope,
  assertScopedLearningPublicationReferences,
  scopedLearningMarkdownPath,
  learningSha256,
  type ScopedLearningPublicationIdentity,
} from './scoped-learning-domain.js';
export {
  assertScopedLearningScope,
  approvedLearningPayloadDigest,
  type ScopedLearningPublicationIdentity,
} from './scoped-learning-domain.js';

function regularPublicationPath(relative: string): string {
  const absolute = assertSafeRepositoryPath(pathResolver.rootResolve(relative));
  if (path.resolve(safeRealpath(absolute)) !== path.resolve(absolute))
    throw new Error('[LEARNING_PUBLICATION_INVALID] Symbolic link');
  if (!safeLstat(absolute).isFile())
    throw new Error('[LEARNING_PUBLICATION_INVALID] Not a regular file');
  return absolute;
}
/** Called only after the governed publisher writes both files; recomputes from disk. */
export function inspectScopedLearningPublication(
  candidate: MemoryCandidate
): ScopedLearningPublicationIdentity {
  assertScopedLearningPublicationReferences(candidate);
  const approval = assertScopedLearningApproval(candidate);
  const scope = assertScopedLearningScope(candidate.scope!);
  const markdownPath = scopedLearningMarkdownPath(scope, candidate.candidate_id);
  const recordPath = markdownPath.replace(/\.md$/, '.json');
  // Canonical approval and exact scope determine both paths before assuming the
  // existing publication reader role. This seam returns proof, never file content
  // and never a caller-selected path or authority.
  return withExecutionContext(
    'mission_controller',
    () => {
      const jsonFile = regularPublicationPath(recordPath);
      const mdFile = regularPublicationPath(markdownPath);
      const jsonBytes = readTextFile(jsonFile);
      const record = parseSafeJsonInput(
        jsonBytes,
        'scoped learning publication'
      ) as PromotedMemoryRecord;
      assertScopedLearningRecord(candidate, record);
      const mdBytes = readTextFile(mdFile);
      if (mdBytes !== buildPromotedMemoryMarkdown(record))
        throw new Error('[LEARNING_PUBLICATION_INVALID] Markdown differs from record');
      return {
        version: 1,
        candidate_id: candidate.candidate_id,
        scope,
        approved_payload_digest: approval.payload_digest,
        record_path: recordPath,
        markdown_path: markdownPath,
        record_sha256: learningSha256(jsonBytes),
        markdown_sha256: learningSha256(mdBytes),
      };
    },
    undefined,
    scope.tenant_slug,
    scope.organization_id
  );
}
export function assertScopedLearningRecord(
  candidate: MemoryCandidate,
  record: PromotedMemoryRecord | null
): asserts record is PromotedMemoryRecord {
  const approval = assertScopedLearningApproval(candidate);
  const scope = assertScopedLearningScope(candidate.scope!);
  if (
    !record ||
    record.kind !== 'sop_candidate' ||
    record.knowledge_domain !== 'organization' ||
    record.tier !== 'confidential' ||
    record.candidate_id !== candidate.candidate_id ||
    record.record_id !== candidate.candidate_id ||
    JSON.stringify(record.scope) !== JSON.stringify(scope) ||
    record.approved_payload_digest !== approval.payload_digest
  )
    throw new Error('[LEARNING_PUBLICATION_INVALID] Published identity differs from approval');
  const expectedSummary = normalizeMemoryFact(
    candidate.curation?.summary || candidate.summary,
    Date.parse(candidate.queued_at) || Date.now()
  );
  const expectedTitle =
    candidate.curation?.title ||
    expectedSummary.slice(0, 80) ||
    'Memory candidate ' + candidate.candidate_id;
  if (
    record.title !== expectedTitle ||
    record.summary !== expectedSummary ||
    JSON.stringify(record.procedure_steps) !==
      JSON.stringify([(candidate.curation?.content || candidate.summary).trim()]) ||
    JSON.stringify(record.evidence_refs) !==
      JSON.stringify(candidate.curation?.evidence_refs || candidate.evidence_refs)
  )
    throw new Error('[LEARNING_PUBLICATION_INVALID] Published content differs from approval');
  const source = candidate.source_ref;
  const expected = buildPromotedMemoryRecord({
    candidate_id: candidate.candidate_id,
    source_type:
      candidate.source_type === 'mission'
        ? 'mission'
        : candidate.source_type === 'task_session'
          ? 'task_session'
          : 'artifact',
    tier: 'confidential',
    scope,
    title: expectedTitle,
    summary: expectedSummary,
    status: 'proposed',
    target_kind: 'sop_candidate',
    evidence_refs: candidate.curation?.evidence_refs || candidate.evidence_refs,
    ...(source.startsWith('task_session:')
      ? { task_session_id: source.slice('task_session:'.length).trim() || undefined }
      : {}),
    ...(source.startsWith('artifact:')
      ? { artifact_ids: [source.slice('artifact:'.length).trim()] }
      : {}),
    created_at: record.created_at,
    updated_at: record.created_at,
    metadata: {
      knowledge_domain: 'organization',
      approved_payload_digest: approval.payload_digest,
      procedure_steps: [candidate.curation?.content || candidate.summary],
    },
  });
  // Only timestamp and checkout provenance are nonsemantic publisher-generated
  // fields. Retrieval metadata is compared separately below (it is derived, and
  // concept-registry matches may legitimately differ over time).
  const semantic = (value: PromotedMemoryRecord) => {
    const normalized = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    delete normalized.created_at;
    delete normalized.source_branch;
    delete normalized.source_commit;
    delete normalized.retrieval_metadata;
    return JSON.stringify(
      Object.fromEntries(Object.entries(normalized).sort(([a], [b]) => a.localeCompare(b)))
    );
  };
  if (semantic(record) !== semantic(expected))
    throw new Error(
      '[LEARNING_PUBLICATION_INVALID] Published semantic record differs from approval'
    );
  assertScopedRetrievalMetadata(record, expected);
}

function sortedJson(value: PromotedMemoryRetrievalMetadata): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
  );
}

/**
 * The retrieval frontmatter is what workers see as the hint topic and tags,
 * so it is verified, not trusted: it must equal the derivation from the
 * approved record — title from the approved heading/summary, `last_updated`
 * from `created_at`, no role/stage affinities (a scoped build declares none),
 * and the derived tags. Concept-registry tags are the one tolerated
 * difference: the derivation uses only the concept ids the record carries
 * that are valid registry ids, so a registry change after publication does
 * not invalidate it, while an invented or unmatched tag still fails.
 * A record published before retrieval metadata existed carries none.
 */
function assertScopedRetrievalMetadata(
  record: PromotedMemoryRecord,
  expected: PromotedMemoryRecord
): void {
  const published = record.retrieval_metadata;
  if (!published) return;
  const carried = new Set(Array.isArray(published.tags) ? published.tags : []);
  const concepts = loadPromotedMemoryConceptTerms().filter((concept) =>
    carried.has(normalizePromotedMemoryTag(concept.id))
  );
  const { retrieval_metadata: _ignored, ...approved } = expected;
  const derived = derivePromotedMemoryRetrievalMetadata(
    { ...approved, created_at: record.created_at } as PromotedMemoryRecord,
    { concepts }
  );
  if (sortedJson(published) !== sortedJson(derived))
    throw new Error(
      '[LEARNING_PUBLICATION_INVALID] Published retrieval frontmatter differs from approval'
    );
}
export function verifyScopedLearningPublication(
  candidate: MemoryCandidate
): ScopedLearningPublicationIdentity | undefined {
  try {
    if (candidate.status !== 'promoted' || !candidate.learning_publication) return undefined;
    const observed = inspectScopedLearningPublication(candidate);
    return JSON.stringify(observed) === JSON.stringify(candidate.learning_publication)
      ? observed
      : undefined;
  } catch {
    return undefined;
  }
}
