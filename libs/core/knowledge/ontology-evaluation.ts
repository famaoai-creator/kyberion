import { canonicalJson } from '../decision-ledger/model.js';
import { readIngestedCardRevision } from '../information-assets/ingest-asset-ledger.js';
import { refreshOntologyIngestEvidence } from './ontology-ingest-evidence.js';
import { resolveIdentityContext, withExecutionContext } from '../authority.js';
import { auditChain } from '../governance/audit-chain.js';
import { withLockSync } from '../foundation/lock-utils.js';
import { sha256Hex } from '../foundation/hash.js';
import { createApprovalRequest } from '../governance/approval-request-create.js';
import { isAuthenticatedScopedLearningDecision } from './scoped-learning-approval-verifier.js';
import { assertApprovalUsable } from '../governance/approval-separation-of-duties.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import { withApprovalRecordLock } from '../governance/approval-apply-claim.js';
import { consumeApprovalWithin } from '../governance/approval-revocation.js';
import { resolveAccountableHuman } from '../organization/member-registry.js';
import {
  isApprovalRequestExpired,
  listApprovalRequests,
  loadApprovalRequest,
  normalizeApprovalRequestId,
} from '../governance/approval-store-reader.js';
import {
  resolveApprovalRequesterInput,
  approvalRequesterActorId,
  type ApprovalRequesterInput,
} from '../governance/approval-requester.js';
import {
  assertQueueWriteCapability,
  createMemoryPromotionCandidate,
  enqueueMemoryPromotionCandidate,
  loadMemoryPromotionCandidate,
  updateMemoryPromotionCandidateStatus,
  type MemoryWriteCapability,
} from './memory-promotion-queue.js';
import * as path from 'node:path';
import {
  contextSecurityScopeFromEnvelope,
  currentScopeEnvelope,
  getMintedEnvelope,
} from '../scope-envelope.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  loadJson,
  safeExistsSync,
  safeLstat,
  safePublishExclusiveFileSync,
  safeReadFile,
} from '../secure-io.js';
import {
  readScopedArtifactIndex,
  scopedArtifactDir,
  writeScopedArtifact,
} from '../workforce/artifact-store.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { scrubContent } from '../governance/pii-scrubber.js';
import { isValidTenantSlug } from '../entity-scope.js';
import {
  decideOntologyRatificationUnderCharter,
  isOntologyCharterRef,
  verifyOntologyCharterRef,
  type OntologyCharterBinding,
} from './ontology-ratification-charter.js';
import {
  evaluateContextFragment,
  type ContextSecurityScope,
} from '../governance/context-security-scope.js';
import {
  openDomainOntology,
  type CompetencyAnswer,
  type CompetencyQuery,
  type ConceptRef,
  type OntologySubject,
  type OntologyFragment,
  type OntologyConceptDefinition,
  type OntologyProvenance,
  type OntologyRelationDefinition,
  subjectKey,
  ontologyInstant,
} from './domain-ontology.js';

const slug = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const tenantKey = z
  .string()
  .min(3)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*:[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const text = z.string().trim().min(1).max(512);
const ref = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('product'), id: slug }),
  z.strictObject({ kind: z.literal('tenant'), id: tenantKey }),
]);
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('concept'), concept: ref }),
  z.strictObject({ kind: z.literal('record'), concept: ref, recordRef: text }),
]);
const predicate = z.strictObject({ kind: z.literal('tenant'), id: tenantKey });
const instant = z.iso.datetime().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u);
const query = z.strictObject({ subject: target, predicate, as_of: instant.optional() });
const provenance = z
  .array(
    z.strictObject({
      asset_ref: text,
      evidence_id: text,
      source_revision: text,
      excerpt_ref: z.strictObject({
        offset: z.number().int().min(0).max(128000),
        length: z.number().int().min(1).max(500),
      }),
      extracted_by: text,
      recorded_at: instant,
      confidence: z.number().min(0).max(1).optional(),
    })
  )
  .min(1)
  .max(16);
const answer = z.strictObject({ object: target, sourceRef: text, revision: text });

const language = z
  .string()
  .max(35)
  .regex(/^[a-z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/u);
const conceptDefinition = z.strictObject({
  id: tenantKey,
  label: text,
  broader: ref.optional(),
  related: z.array(ref).max(32).optional(),
  status: z.enum(['candidate', 'deprecated']).optional(),
  provenance: provenance.optional(),
  pref_label: z
    .record(language, text)
    .refine((labels) => Object.keys(labels).length <= 16)
    .meta({ maxProperties: 16 })
    .optional(),
  alt_labels: z
    .record(language, z.array(text).min(1).max(16))
    .refine((labels) => Object.keys(labels).length <= 16)
    .meta({ maxProperties: 16 })
    .optional(),
  definition: text.optional(),
});
const bundle = z.strictObject({
  version: z.literal(1),
  tenant: slug,
  concepts: z.array(conceptDefinition).max(500),
  relation_types: z
    .array(
      z.strictObject({
        id: tenantKey,
        domain: ref,
        range: ref,
        cardinality: z.enum(['0..1', '1', '0..n', '1..n']),
        inverse: predicate.optional(),
      })
    )
    .max(100)
    .optional(),
  assertions: z
    .array(
      z.strictObject({
        id: slug,
        subject: target,
        predicate,
        object: target,
        provenance: provenance.optional(),
        valid_from: instant.optional(),
        valid_to: instant.optional(),
        evidenceId: text,
        evidenceRevision: text,
        evidenceSourceRef: text,
      })
    )
    .max(1000),
  questions: z
    .array(
      z.strictObject({
        id: slug,
        question: text,
        query,
        expected: z.array(answer).max(100),
        fixture_revision: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        covers: z.array(ref).min(1).max(32).optional(),
      })
    )
    .max(100),
  shapes: z
    .array(
      z.strictObject({
        id: slug,
        query,
        range: ref,
        datatype: z.enum(['concept', 'record']).optional(),
        min: z.number().int().min(0).max(1000),
        max: z.number().int().min(0).max(1000),
      })
    )
    .max(100),
});

export interface OntologyCandidateBundle {
  version: 1;
  tenant: string;
  concepts: Array<
    Omit<OntologyConceptDefinition, 'status'> & { status?: 'candidate' | 'deprecated' }
  >;
  relation_types?: OntologyRelationDefinition[];
  assertions: Array<{
    id: string;
    subject: OntologySubject;
    predicate: Extract<ConceptRef, { kind: 'tenant' }>;
    object: OntologySubject;
    provenance?: OntologyProvenance[];
    valid_from?: string;
    valid_to?: string;
    evidenceId: string;
    evidenceRevision: string;
    evidenceSourceRef: string;
  }>;
  questions: Array<{
    id: string;
    question: string;
    query: CompetencyQuery;
    expected: CompetencyAnswer[];
    fixture_revision?: string;
    covers?: ConceptRef[];
  }>;
  shapes: Array<{
    id: string;
    query: CompetencyQuery;
    range: ConceptRef;
    datatype?: OntologySubject['kind'];
    min: number;
    max: number;
  }>;
}
export const ontologyCandidateJsonSchema = () => z.toJSONSchema(bundle);

/** Validate caller-supplied candidate data against a trusted scope. */
export function validateOntologyCandidate(scope: ContextSecurityScope, input: unknown) {
  // Core builds without strictNullChecks, which weakens Zod's inferred required keys.
  const draft = bundle.parse(input) as OntologyCandidateBundle;
  if (
    !isValidTenantSlug(draft.tenant) ||
    draft.tenant !== scope.tenant_slug ||
    !scope.read_tiers.includes('confidential')
  )
    throw new Error('[ONTOLOGY_SCOPE] Candidate requires an authorized confidential tenant scope');

  if (
    evaluateContextFragment(scope, {
      source_tier: 'confidential',
      tenant_slug: draft.tenant,
      fragment_id: 'candidate',
      source_ref: 'candidate',
      content: null,
    })
  )
    throw new Error('[ONTOLOGY_SCOPE] Candidate scope is invalid');

  const ids = new Set<string>();
  const tenantPrefix = draft.tenant + ':';
  const assertLocal = (reference: ConceptRef) => {
    if (reference.kind !== 'product' && !reference.id.startsWith(tenantPrefix))
      throw new Error('[ONTOLOGY_SCOPE] Tenant references must use the active tenant namespace');
  };
  for (const concept of draft.concepts) {
    assertLocal({ kind: 'tenant', id: concept.id });
    if (concept.broader) {
      assertLocal(concept.broader);
      if (concept.broader.kind !== 'product')
        throw new Error('[ONTOLOGY_REFERENCE] Broader types must be product concepts');
    }
    const relatedIds = new Set<string>();
    for (const related of concept.related ?? []) {
      assertLocal(related);
      if (related.id === concept.id || relatedIds.has(related.id))
        throw new Error('[ONTOLOGY_REFERENCE] Related concepts must be distinct and exclude self');
      relatedIds.add(related.id);
    }
    if (ids.has(concept.id)) throw new Error('[ONTOLOGY_DUPLICATE] Duplicate candidate concept ID');
    ids.add(concept.id);
  }
  for (const relation of draft.relation_types ?? []) {
    assertLocal({ kind: 'tenant', id: relation.id });
    assertLocal(relation.domain);
    assertLocal(relation.range);
    if (relation.inverse) assertLocal(relation.inverse);
    if (ids.has(relation.id))
      throw new Error('[ONTOLOGY_DUPLICATE] Duplicate relation vocabulary ID');
    ids.add(relation.id);
  }
  for (const items of [draft.assertions, draft.questions, draft.shapes]) {
    const itemIds = new Set(items.map(({ id }) => id));
    if (itemIds.size !== items.length)
      throw new Error('[ONTOLOGY_DUPLICATE] Duplicate candidate entry ID');
  }
  for (const assertion of draft.assertions) {
    const { valid_from, valid_to } = assertion;
    const start = valid_from === undefined ? -Infinity : ontologyInstant(valid_from);
    const end = valid_to === undefined ? Infinity : ontologyInstant(valid_to);
    if (end <= ontologyInstant('0000-01-01T00:00:00Z'))
      throw new Error('[ONTOLOGY_TIME] Validity window must include a supported instant');
    if (!(start < end)) throw new Error('[ONTOLOGY_TIME] Expected valid_from before valid_to');
    assertLocal(assertion.subject.concept);
    assertLocal(assertion.predicate);
    assertLocal(assertion.object.concept);
  }
  for (const entry of [...draft.questions, ...draft.shapes]) {
    assertLocal(entry.query.subject.concept);
    assertLocal(entry.query.predicate);
  }
  for (const question of draft.questions) {
    for (const expected of question.expected) assertLocal(expected.object.concept);
    const covers = question.covers ?? [];
    for (const reference of covers) assertLocal(reference);
    if (new Set(covers.map(({ id, kind }) => kind + ':' + id)).size !== covers.length)
      throw new Error('[ONTOLOGY_REFERENCE] Duplicate competency question coverage');
  }
  for (const shape of draft.shapes) {
    assertLocal(shape.range);
    if (shape.min > shape.max) throw new Error('[ONTOLOGY_SHAPE] Minimum exceeds maximum');
  }

  return draft;
}

/** Simulate a submitted bundle inside its caller's already-authorized confidential mission. */
export function evaluateOntologyCandidate(
  scope: ContextSecurityScope,
  input: unknown,
  ownerFragments: readonly OntologyFragment[]
) {
  const draft = validateOntologyCandidate(scope, input);
  const selectedScope = {
    source_tier: 'confidential' as const,
    tenant_slug: draft.tenant,
    organization_id: scope.organization_id,
    project_id: scope.project_id,
    mission_id: scope.mission_id,
    task_id: scope.task_id,
    session_id: scope.session_id,
  };
  const fragment = (id: string, content: OntologyFragment['content']): OntologyFragment => ({
    ...selectedScope,
    fragment_id: id,
    source_ref: 'candidate:' + id,
    content,
  });
  const fixture = ownerFragments.filter(
    (entry) =>
      entry.source_tier === 'confidential' &&
      entry.tenant_slug === draft.tenant &&
      evaluateContextFragment(scope, entry) === null &&
      (entry.content.kind !== 'assertion' || entry.content.state === 'ratified') &&
      (entry.content.kind !== 'concept' || entry.content.status !== 'candidate')
  );
  const fixtureGraph = openDomainOntology(scope, fixture);
  const fixtureRevision = sha256Hex(
    JSON.stringify(
      fixture
        .filter(
          ({ content, fragment_id }) =>
            content.kind !== 'assertion' || fixtureGraph.hasAssertion(fragment_id)
        )
        .map((entry) => canonicalJson(entry))
        .sort()
    )
  );
  const graph = openDomainOntology(
    scope,
    [
      ...fixture,
      ...draft.concepts.map((concept) =>
        fragment(concept.id, {
          ...concept,
          kind: 'concept',
          status: concept.status ?? 'candidate',
        })
      ),
      ...(draft.relation_types ?? []).map((relation) =>
        fragment(relation.id, { ...relation, kind: 'relation_type' })
      ),
      ...draft.assertions.map(({ id, ...assertion }) =>
        fragment('candidate:' + id, { ...assertion, kind: 'assertion', state: 'candidate' })
      ),
    ],
    { includeCandidates: true }
  );

  for (const concept of draft.concepts) {
    if (!graph.availableProvenance(concept.provenance))
      throw new Error('[ONTOLOGY_EVIDENCE] Candidate concept provenance is unavailable');
    if (!graph.resolveConcept({ kind: 'tenant', id: concept.id }))
      throw new Error(
        '[ONTOLOGY_REFERENCE] Candidate concept is ambiguous or its upper type is unavailable'
      );
    if (concept.related?.some((related) => !graph.resolveConcept(related)))
      throw new Error('[ONTOLOGY_REFERENCE] Related concept is unavailable');
  }
  const unresolvedAssertions = draft.assertions
    .filter(({ id }) => !graph.hasAssertion('candidate:' + id))
    .map(({ id }) => ({ id, why: 'Reference or evidence is unavailable' }));
  const queryAvailable = (inputQuery: CompetencyQuery) =>
    graph.canResolveSubject(inputQuery.subject) &&
    Boolean(
      graph.resolveRelation(inputQuery.predicate) || graph.resolveConcept(inputQuery.predicate)
    );
  const vocabularyAvailable = (reference: ConceptRef) =>
    Boolean(graph.resolveConcept(reference) || graph.resolveRelation(reference));
  const checked = draft.questions.map(
    ({ id, query: inputQuery, expected, fixture_revision, covers }) => {
      if (fixture_revision && fixture_revision !== fixtureRevision)
        return { id, passed: false, answerCount: 0, why: 'Fixture revision differs' };
      if (covers?.some((reference) => !vocabularyAvailable(reference)))
        return { id, passed: false, answerCount: 0, why: 'Covered vocabulary is unavailable' };
      if (!queryAvailable(inputQuery))
        return { id, passed: false, answerCount: 0, why: 'Reference is unavailable' };
      const actual = graph.answer(inputQuery);
      return { id, passed: sameAnswers(actual, expected), answerCount: actual.length };
    }
  );
  const coverage = (passedOnly: boolean) =>
    new Set(
      draft.questions.flatMap(({ query: inputQuery, expected, covers }, index) => {
        if (passedOnly && !checked[index].passed) return [];
        return [
          inputQuery.subject.concept.id,
          inputQuery.predicate.id,
          ...expected.map(({ object }) => object.concept.id),
          ...(covers ?? []).filter(vocabularyAvailable).map(({ id }) => id),
        ];
      })
    );
  const used = coverage(false);
  const verified = coverage(true);
  const vocabulary = [...draft.concepts, ...(draft.relation_types ?? [])];
  const shapeRepairs = {
    'reference is unavailable': 'Select a visible subject, predicate and expected range',
    'required relation missing': 'Add the missing relation with a verified source revision',
    'maximum cardinality exceeded':
      'Review conflicting targets and retain only the supported facts',
    'object type mismatch': 'Use a target with the declared range concept and verify its source',
    'object datatype mismatch':
      'Use an endpoint of the expected kind and verify its source evidence',
  };
  const diagnostics = draft.shapes.flatMap<{
    id: string;
    what: string;
    why: string;
    next: string;
    evidence: {
      count: number;
      min: number;
      max: number | null;
      datatype?: OntologySubject['kind'];
      observedDatatypes?: OntologySubject['kind'][];
    };
  }>((shape) => {
    const matches = graph.answer(shape.query);
    const count = new Set(matches.map(({ object }) => subjectKey(object))).size;
    const why: Array<keyof typeof shapeRepairs> = [
      ...(!queryAvailable(shape.query) || !graph.resolveConcept(shape.range)
        ? ['reference is unavailable' as const]
        : []),
      ...(count < shape.min ? ['required relation missing' as const] : []),
      ...(count > shape.max ? ['maximum cardinality exceeded' as const] : []),
      ...(matches.some(({ object }) => !isDeepStrictEqual(object.concept, shape.range))
        ? ['object type mismatch' as const]
        : []),
      ...(shape.datatype && matches.some(({ object }) => object.kind !== shape.datatype)
        ? ['object datatype mismatch' as const]
        : []),
    ];
    return why.map((reason) => ({
      id: shape.id,
      what: 'Relation shape failed',
      why: reason,
      next: shapeRepairs[reason],
      evidence: {
        count,
        min: shape.min,
        max: shape.max,
        ...(reason === 'object datatype mismatch'
          ? {
              datatype: shape.datatype,
              observedDatatypes: [...new Set(matches.map(({ object }) => object.kind))].sort(),
            }
          : {}),
      },
    }));
  });
  for (const relation of draft.relation_types ?? []) {
    const predicate = { kind: 'tenant' as const, id: relation.id };
    const inverse = relation.inverse && graph.resolveRelation(relation.inverse);
    const report = (why: string, count = 0, min = 0, max: number | null = null) =>
      diagnostics.push({
        id: relation.id,
        what: 'Relation type failed',
        why,
        next: 'Review the relation definition and its cited assertions',
        evidence: { count, min, max },
      });
    if (!graph.resolveRelation(predicate)) report('relation endpoints are unavailable');
    if (
      relation.inverse &&
      (!inverse ||
        !isDeepStrictEqual(inverse.domain, relation.range) ||
        !isDeepStrictEqual(inverse.range, relation.domain))
    )
      report('inverse must reverse the domain and range');
    const assertions = draft.assertions.filter(({ predicate }) => predicate.id === relation.id);
    if (
      assertions.some(
        ({ subject, object }) =>
          !isDeepStrictEqual(subject.concept, relation.domain) ||
          !isDeepStrictEqual(object.concept, relation.range)
      )
    )
      report('relation domain or range mismatch');
    const checks = new Map<string, CompetencyQuery>();
    for (const query of [
      ...assertions.map(({ subject, predicate, valid_from, valid_to }) => ({
        subject,
        predicate,
        as_of: valid_from ?? (valid_to ? '0000-01-01T00:00:00Z' : undefined),
      })),
      ...draft.questions.map(({ query }) => query),
      ...draft.shapes.map(({ query }) => query),
    ]) {
      if (
        query.predicate.id === relation.id &&
        isDeepStrictEqual(query.subject.concept, relation.domain)
      )
        checks.set(JSON.stringify([subjectKey(query.subject), query.as_of]), query);
    }
    for (const query of checks.values()) {
      const matches = graph.answer(query);
      const count = new Set(matches.map(({ object }) => subjectKey(object))).size;
      const min = relation.cardinality.startsWith('0') ? 0 : 1;
      const max = relation.cardinality.endsWith('n') ? null : 1;
      if (max !== null && count > max) report('relation cardinality exceeded', count, min, max);
      if (count < min) report('required relation missing', count, min, max);
    }
  }
  return {
    status: 'preview' as const,
    fixtureRevision,
    coverage: {
      registered: vocabulary.filter(({ id }) => used.has(id)).length,
      verified: vocabulary.filter(({ id }) => verified.has(id)).length,
      total: vocabulary.length,
    },
    questions: checked,
    unresolvedAssertions,
    unusedConcepts: vocabulary.map(({ id }) => id).filter((id) => !used.has(id)),
    diagnostics,
  };
}

function sameAnswers(
  actual: readonly CompetencyAnswer[],
  expected: readonly CompetencyAnswer[]
): boolean {
  const pending = actual.map(({ object, sourceRef, revision }) => ({
    object,
    sourceRef,
    revision,
  }));
  for (const answer of expected) {
    const index = pending.findIndex((candidate) => isDeepStrictEqual(candidate, answer));
    if (index < 0) return false;
    pending.splice(index, 1);
  }
  return pending.length === 0;
}

const tier = 'confidential';
const artifactClass = 'state';
const revisionPattern = /^[a-f0-9]{64}$/u;

function activeDraftScope() {
  const envelope = currentScopeEnvelope();
  if (!envelope || getMintedEnvelope(envelope.mint_ref) !== envelope)
    throw new Error('[ONTOLOGY_SCOPE] An active minted mission scope is required');
  const context = contextSecurityScopeFromEnvelope(envelope);
  if (
    !context?.tenant_slug ||
    envelope.identity.tier !== tier ||
    !context.read_tiers.includes(tier)
  )
    throw new Error('[ONTOLOGY_SCOPE] A confidential tenant mission is required');
  const scope = {
    tenant: context.tenant_slug,
    organization: context.organization_id,
    project: context.project_id,
    mission: context.mission_id,
    task: context.task_id,
    session: context.session_id,
  };
  return { scope, context };
}

function draftRevision(
  scope: ReturnType<typeof activeDraftScope>['scope'],
  draft: OntologyCandidateBundle
): string {
  return sha256Hex(JSON.stringify({ scope, draft }));
}

function draftName(revision: string): string {
  if (!revisionPattern.test(revision))
    throw new Error('[ONTOLOGY_REVISION] Invalid draft revision');
  return 'ontology-drafts/' + revision + '.json';
}

const extractionProposal = z.strictObject({
  concepts: z
    .array(
      conceptDefinition.omit({ provenance: true, status: true }).extend({
        quote: z.string().min(8).max(500).optional(),
      })
    )
    .max(50),
  assertions: z
    .array(
      z.strictObject({
        id: slug,
        subject: target,
        predicate,
        object: target,
        quote: z.string().min(8).max(500),
      })
    )
    .max(100),
});

/** Extract a candidate from a byte-bound source supplied by an authorized owner adapter. */
export async function extractOntologyDraft(
  input: {
    sourceText: string;
    evidenceId: string;
    ownerFragments: readonly OntologyFragment[];
  },
  propose: (request: { text: string; tenant: string; schema: z.ZodType }) => Promise<unknown>,
  options: { capability?: MemoryWriteCapability } = {}
): Promise<{ status: 'candidate'; revision: string }> {
  const { context } = activeDraftScope();
  if (context.write_tier !== tier)
    throw new Error('[ONTOLOGY_SCOPE] Extraction requires confidential write authority');
  const { sourceText, evidenceId } = input;
  const fragments = structuredClone(input.ownerFragments);
  const evidence = fragments.filter(
    (fragment) =>
      fragment.fragment_id === evidenceId &&
      fragment.source_tier === tier &&
      fragment.tenant_slug === context.tenant_slug &&
      evaluateContextFragment(context, fragment) === null
  );
  const source = evidence[0];
  if (
    evidence.length !== 1 ||
    source.content.kind !== 'evidence' ||
    !sourceText.trim() ||
    Buffer.byteLength(sourceText) > 128_000 ||
    source.content.revision !== sha256Hex(sourceText)
  )
    throw new Error(
      '[ONTOLOGY_EVIDENCE] A visible source with a matching content revision is required'
    );

  const cleaned = scrubContent(sourceText);
  if (cleaned.blocked) throw new Error('[ONTOLOGY_PII] Source failed the PII gate');
  const proposal = extractionProposal.parse(
    await propose({
      text: cleaned.scrubbed_text,
      tenant: context.tenant_slug!,
      schema: extractionProposal,
    })
  );
  const values = [
    JSON.stringify(proposal),
    ...proposal.concepts.flatMap(({ label, pref_label, alt_labels, definition, quote }) => [
      label,
      ...Object.values(pref_label ?? {}),
      ...Object.values(alt_labels ?? {}).flat(),
      ...(definition ? [definition] : []),
      ...(quote ? [quote] : []),
    ]),
    ...proposal.assertions.flatMap(({ subject, object, quote }) => [
      quote,
      ...(subject.kind === 'record' ? [subject.recordRef] : []),
      ...(object.kind === 'record' ? [object.recordRef] : []),
    ]),
  ];
  if (
    values.some((value) => {
      const output = scrubContent(value);
      return output.blocked || output.applied.length > 0;
    })
  )
    throw new Error('[ONTOLOGY_PII] Proposal failed the PII gate');
  const { revision } = source.content;
  const recordedAt = source.content.recordedAt ?? new Date().toISOString();
  const cite = (quote: string): OntologyProvenance => {
    const offset = cleaned.scrubbed_text.indexOf(quote);
    if (offset < 0)
      throw new Error('[ONTOLOGY_EVIDENCE] A proposed concept or relation lacks a source excerpt');
    return {
      asset_ref: source.source_ref,
      evidence_id: evidenceId,
      source_revision: revision,
      excerpt_ref: { offset, length: quote.length },
      extracted_by: 'wisdom:ontology_candidate_extract',
      recorded_at: recordedAt,
    };
  };
  const citations = new Map<string, OntologyProvenance>();
  const assertions = proposal.assertions.map(({ quote, ...assertion }) => {
    const citation = cite(quote);
    for (const id of [
      assertion.subject.concept.id,
      assertion.predicate.id,
      assertion.object.concept.id,
    ]) {
      if (!citations.has(id)) citations.set(id, citation);
    }
    return {
      ...assertion,
      evidenceId,
      evidenceRevision: revision,
      evidenceSourceRef: source.source_ref,
      provenance: [citation],
    };
  });
  const concepts = proposal.concepts.map(({ quote, ...concept }) => {
    const citation = quote ? cite(quote) : citations.get(concept.id);
    if (!citation) throw new Error('[ONTOLOGY_EVIDENCE] A proposed concept lacks a source excerpt');
    return { ...concept, provenance: [citation] };
  });
  const proposalDraft = validateOntologyCandidate(context, {
    version: 1,
    tenant: context.tenant_slug,
    concepts,
    assertions,
    questions: [],
    shapes: [],
  });
  const ownerGraph = openDomainOntology(context, fragments);
  const draft = {
    ...proposalDraft,
    concepts: proposalDraft.concepts.filter(
      ({ id }) => !ownerGraph.resolveConcept({ kind: 'tenant', id })
    ),
    assertions: proposalDraft.assertions.filter(
      ({ subject, predicate }) => ownerGraph.answer({ subject, predicate }).length === 0
    ),
  };
  if (evaluateOntologyCandidate(context, draft, fragments).unresolvedAssertions.length)
    throw new Error(
      '[ONTOLOGY_REFERENCE] Proposed relation has an unavailable endpoint or citation'
    );
  const saved = saveOntologyDraft(draft);
  if (draft.concepts.length || draft.assertions.length) {
    ensureOntologyQueueEntry(saved.revision, ontologyRatificationBinding(saved.revision), options);
  }
  return { status: 'candidate', ...saved };
}

/** Extract from a committed card without accepting caller-supplied evidence or text. */
export async function extractIngestedOntologyDraft(
  input: Parameters<typeof readIngestedCardRevision>[1],
  propose: Parameters<typeof extractOntologyDraft>[1],
  options: Parameters<typeof extractOntologyDraft>[2] = {}
) {
  const { context } = activeDraftScope();
  if (context.write_tier !== tier)
    throw new Error('[ONTOLOGY_SCOPE] Extraction requires confidential write authority');
  const source = await readIngestedCardRevision(context, input);
  const evidenceId = source.sourceRef;
  return extractOntologyDraft(
    {
      sourceText: source.text,
      evidenceId,
      ownerFragments: [
        {
          fragment_id: evidenceId,
          source_ref: source.sourceRef,
          source_tier: tier,
          tenant_slug: context.tenant_slug,
          content: {
            kind: 'evidence',
            revision: source.digest,
            recordedAt: source.ingestedAt,
          },
        },
      ],
    },
    propose,
    options
  );
}

/** Save immutable candidate input as internal state under the authorized work owner. */
export function saveOntologyDraft(input: unknown): { revision: string } {
  const { scope, context } = activeDraftScope();
  if (context.write_tier !== tier)
    throw new Error('[ONTOLOGY_SCOPE] Draft storage requires confidential write authority');
  const draft = validateOntologyCandidate(context, input);
  const revision = draftRevision(scope, draft);
  writeScopedArtifact({
    scope,
    tier,
    artifact_class: artifactClass,
    name: draftName(revision),
    content: draft,
    create_only: true,
    reuse_identical: true,
  });
  return { revision };
}

/** Load the indexed revision for this exact work scope. */
export function loadOntologyDraft(revision: string): OntologyCandidateBundle | null {
  const name = draftName(revision);
  const { scope, context } = activeDraftScope();
  const { dir, scope_kind } = scopedArtifactDir(scope, artifactClass, tier);
  const file = assertSafeRepositoryPath(path.join(dir, name), { allowMissingLeaf: true });
  const relative = path.relative(pathResolver.rootDir(), file).split(path.sep).join('/');
  const listed = readScopedArtifactIndex(scope, tier).some(
    (entry) =>
      entry.path === relative &&
      entry.name === name &&
      entry.artifact_class === artifactClass &&
      entry.scope_kind === scope_kind &&
      Object.entries(scope).every(
        ([key, value]) => entry.scope[key as keyof typeof scope] === value
      )
  );
  if (!listed) return null;
  if (!safeLstat(file).isFile()) throw new Error('[ONTOLOGY_DRAFT] Expected a regular draft file');
  const draft = validateOntologyCandidate(context, loadJson<unknown>(file));
  if (draftRevision(scope, draft) !== revision)
    throw new Error('[ONTOLOGY_DRAFT] Stored draft differs from its revision');
  return draft;
}

function ontologyRatificationBinding(revision: string, write = true) {
  const { context, scope } = activeDraftScope();
  if (write && context.write_tier !== tier)
    throw new Error('[ONTOLOGY_SCOPE] Ratification requires confidential write authority');
  const draft = loadOntologyDraft(revision);
  if (!draft) throw new Error('[ONTOLOGY_DRAFT] Candidate revision is unavailable');
  const destination = path.posix.join(
    'knowledge/confidential',
    scope.tenant!,
    ...(scope.organization ? ['organizations', scope.organization] : []),
    ...(scope.project ? ['projects', scope.project] : []),
    ...(scope.mission ? ['missions', scope.mission] : []),
    ...(scope.task ? ['tasks', scope.task] : []),
    ...(scope.session ? ['sessions', scope.session] : []),
    'ontology',
    revision + '.json'
  );
  const approvalScope = {
    tier,
    tenant_slug: scope.tenant,
    organization_id: scope.organization,
    project_id: scope.project,
    mission_id: scope.mission,
    task_id: scope.task,
    session_id: scope.session,
  } as const;
  const effect = 'ontology-ratification:' + revision + ':' + destination;
  return { draft, effect, destination, approvalScope, context };
}

function ensureOntologyQueueEntry(
  revision: string,
  binding: ReturnType<typeof ontologyRatificationBinding>,
  options: { capability?: MemoryWriteCapability }
) {
  const candidateId = 'ontology-' + revision;
  const { scope } = activeDraftScope();
  const { dir } = scopedArtifactDir(scope, artifactClass, tier);
  const sourceRef = path
    .relative(pathResolver.rootDir(), path.join(dir, draftName(revision)))
    .split(path.sep)
    .join('/');
  const existingCandidate = loadMemoryPromotionCandidate(candidateId, binding.approvalScope);
  if (existingCandidate) {
    if (
      existingCandidate.origin?.record_kind !== 'ontology_revision' ||
      existingCandidate.origin.record_id !== revision ||
      existingCandidate.source_ref !== sourceRef
    )
      throw new Error('[ONTOLOGY_QUEUE] An existing queue entry binds another revision');
  } else {
    const candidate = createMemoryPromotionCandidate({
      candidateId,
      sourceType: 'artifact',
      sourceRef,
      proposedMemoryKind: 'archive_advisory',
      kind: 'advisory',
      summary: 'Review immutable ontology candidate revision ' + revision + '.',
      evidenceRefs: [sourceRef],
      sensitivityTier: tier,
      scope: binding.approvalScope,
    });
    enqueueMemoryPromotionCandidate(
      {
        ...candidate,
        origin: {
          record_kind: 'ontology_revision',
          record_id: revision,
          title: 'Ontology candidate',
        },
      },
      options
    );
  }
  return loadMemoryPromotionCandidate(candidateId, binding.approvalScope)!;
}

/** Open a review for the exact immutable candidate and its eventual publication path. */
export function requestOntologyRatification(
  revision: string,
  requesterInput: ApprovalRequesterInput,
  options: { capability?: MemoryWriteCapability } = {}
) {
  const binding = ontologyRatificationBinding(revision);
  ensureOntologyQueueEntry(revision, binding, options);
  // A tenant charter naming learning_promotion decides instead of a reviewer.
  const charterRef = decideOntologyRatificationUnderCharter(charterBindingOf(revision, binding));
  if (charterRef) return { ref: charterRef, status: 'approved' as const };
  const role = 'infrastructure_sentinel';
  const storageChannel = 'ontology-ratification';
  return withExecutionContext(role, () =>
    withLockSync(binding.effect, () => {
      const existing = listApprovalRequests({
        storageChannels: [storageChannel],
        scope: binding.approvalScope,
        kind: 'mission_gate',
      }).filter(({ correlationId }) => correlationId === binding.effect);
      if (existing.length > 1) throw new Error('[ONTOLOGY_APPROVAL] Ambiguous ratification review');
      if (existing[0]) {
        const approval = existing[0];
        if (
          approval.accountability?.payloadHash !== revision ||
          approval.accountability.effectBinding !== binding.effect
        )
          throw new Error('[ONTOLOGY_APPROVAL] Existing review binds another candidate');
        return { ref: approval.storageChannel + ':' + approval.id, status: approval.status };
      }
      const requester = resolveApprovalRequesterInput(requesterInput);
      const approval = createApprovalRequest(role, {
        channel: 'terminal',
        storageChannel,
        threadTs: binding.effect,
        correlationId: binding.effect,
        requestedBy: requester.requestedBy,
        kind: 'mission_gate',
        expiresAt: new Date(Date.now() + 72 * 3600000).toISOString(),
        scope: binding.approvalScope,
        requestedByContext: {
          surface: 'terminal',
          actorId: approvalRequesterActorId(requester),
          actorRole: 'ontology_reviewer',
        },
        draft: {
          title: 'Review ontology candidate revision',
          summary: 'Review this exact candidate, its citations and its publication destination.',
          details:
            'Destination: ' + binding.destination + '\n\n' + JSON.stringify(binding.draft, null, 2),
          severity: 'medium',
        },
        justification: {
          reason: 'Human review of a scoped ontology candidate',
          impactSummary: 'Ratifies the displayed candidate in the named knowledge destination',
          requestedEffects: [binding.effect],
        },
        accountability: {
          finalDecision: 'human_only',
          payloadHash: revision,
          effectBinding: binding.effect,
        },
      });
      return { ref: approval.storageChannel + ':' + approval.id, status: approval.status };
    })
  );
}

function assertOntologyRatificationDecision(
  record: ApprovalRequestRecord | null,
  revision: string,
  binding: ReturnType<typeof ontologyRatificationBinding>,
  published = false
): asserts record is ApprovalRequestRecord {
  if (
    !record ||
    record.status !== 'approved' ||
    record.kind !== 'mission_gate' ||
    record.accountability?.finalDecision !== 'human_only' ||
    record.accountability.payloadHash !== revision ||
    record.accountability.effectBinding !== binding.effect ||
    !record.scope ||
    !Object.entries(binding.approvalScope).every(
      ([key, value]) => record.scope?.[key as keyof typeof binding.approvalScope] === value
    ) ||
    !isAuthenticatedScopedLearningDecision(record) ||
    (!published && isApprovalRequestExpired(record)) ||
    isApprovalRequestExpired(record, Date.parse(record.decidedAt!))
  )
    throw new Error(
      '[ONTOLOGY_APPROVAL] A current authenticated human decision for this exact revision is required'
    );
}

/** Verify the unchanged candidate again and publish it with its decision receipt. */
function publishRatifiedRevision(
  binding: ReturnType<typeof ontologyRatificationBinding>,
  revision: string,
  approvalRef: string,
  decided: { decidedBy: string; decidedAt: string },
  currentFragments: OntologyFragment[],
  options: { capability?: MemoryWriteCapability }
): { destination: string; revision: string; status: 'ratified' } {
  const queued = ensureOntologyQueueEntry(revision, binding, options);
  assertQueueWriteCapability(options.capability, queued);
  if (queued.status !== 'queued')
    throw new Error('[ONTOLOGY_QUEUE] The review is no longer queued');
  const evaluation = evaluateOntologyCandidate(binding.context, binding.draft, currentFragments);
  if (
    evaluation.unresolvedAssertions.length ||
    evaluation.diagnostics.length ||
    evaluation.questions.some(({ passed }) => !passed)
  )
    throw new Error('[ONTOLOGY_EVIDENCE] Candidate verification changed after review');
  const bytes =
    JSON.stringify(
      {
        status: 'ratified',
        revision,
        approval_ref: approvalRef,
        decided_by: decided.decidedBy,
        decided_at: decided.decidedAt,
        scope: binding.approvalScope,
        draft: binding.draft,
      },
      null,
      2
    ) + '\n';
  withExecutionContext('ecosystem_architect', () => {
    const file = assertSafeRepositoryPath(pathResolver.rootResolve(binding.destination), {
      allowMissingLeaf: true,
    });
    if (safeExistsSync(file)) {
      if (
        !safeLstat(file).isFile() ||
        safeReadFile(file, { encoding: 'utf8' }).toString() !== bytes
      )
        throw new Error('[ONTOLOGY_PUBLICATION] Destination already contains different content');
    } else {
      safePublishExclusiveFileSync(file, bytes);
    }
  });
  return { destination: binding.destination, revision, status: 'ratified' };
}

const charterBindingOf = (
  revision: string,
  binding: ReturnType<typeof ontologyRatificationBinding>
): OntologyCharterBinding => ({
  effect: binding.effect,
  revision,
  tenantSlug: binding.approvalScope.tenant_slug!,
  ...(binding.approvalScope.organization_id
    ? { organizationId: binding.approvalScope.organization_id }
    : {}),
});

/** Publish an unchanged candidate under an authenticated tenant member's exact approval. */
export async function ratifyOntologyDraft(
  revision: string,
  approvalRef: string,
  ownerFragments: readonly OntologyFragment[],
  options: { capability?: MemoryWriteCapability } = {}
): Promise<{ destination: string; revision: string; status: 'ratified' }> {
  const binding = ontologyRatificationBinding(revision);
  const role = 'infrastructure_sentinel';
  if (isOntologyCharterRef(approvalRef)) {
    const currentFragments = await refreshOntologyIngestEvidence(
      binding.context,
      binding.draft,
      ownerFragments
    );
    const charterBinding = charterBindingOf(revision, binding);
    const publication = withExecutionContext(
      role,
      () => {
        const decided = verifyOntologyCharterRef(approvalRef, charterBinding);
        return publishRatifiedRevision(
          binding,
          revision,
          approvalRef,
          decided,
          currentFragments,
          options
        );
      },
      undefined,
      binding.approvalScope.tenant_slug
    );
    reconcileOntologyPromotionQueue(revision, options);
    return publication;
  }
  const [channel, requestId, extra] = approvalRef.split(':');
  if (channel !== 'ontology-ratification' || !requestId || extra)
    throw new Error('[ONTOLOGY_APPROVAL] Expected a ratification approval reference');
  const currentFragments = await refreshOntologyIngestEvidence(
    binding.context,
    binding.draft,
    ownerFragments
  );
  const consumer = 'ontology-ratification';
  const publication = withExecutionContext(
    role,
    () =>
      consumeApprovalWithin(
        role,
        { channel, requestId, consumer, consumedBy: consumer, effectRef: binding.effect },
        (consume) => {
          const record = loadApprovalRequest(channel, requestId);
          assertOntologyRatificationDecision(record, revision, binding);
          const member = withExecutionContext('sovereign_concierge', () =>
            resolveAccountableHuman(record.decidedBy!)
          );
          if (
            member?.status !== 'active' ||
            !member.memberships.some(
              ({ tenant_slug, role }) =>
                tenant_slug === binding.approvalScope.tenant_slug &&
                ['owner', 'approver'].includes(role)
            )
          )
            throw new Error(
              '[ONTOLOGY_APPROVAL] The reviewer lacks current tenant approval authority'
            );

          const published = publishRatifiedRevision(
            binding,
            revision,
            approvalRef,
            { decidedBy: record.decidedBy!, decidedAt: record.decidedAt! },
            currentFragments,
            options
          );
          consume();
          return published;
        }
      ),
    undefined,
    binding.approvalScope.tenant_slug
  );
  reconcileOntologyPromotionQueue(revision, options);
  return publication;
}

function readRatifiedOntologyProof(revision: string) {
  const binding = ontologyRatificationBinding(revision, false);
  const receipt = withExecutionContext('ecosystem_architect', () => {
    const file = assertSafeRepositoryPath(pathResolver.rootResolve(binding.destination));
    if (!safeLstat(file).isFile())
      throw new Error('[ONTOLOGY_PUBLICATION] Expected a regular file');
    return loadJson<Record<string, unknown>>(file);
  });
  const approvalRef = receipt.approval_ref;
  if (typeof approvalRef === 'string' && isOntologyCharterRef(approvalRef)) {
    const decided = verifyOntologyCharterRef(approvalRef, charterBindingOf(revision, binding));
    if (
      receipt.status !== 'ratified' ||
      receipt.revision !== revision ||
      receipt.decided_by !== decided.decidedBy ||
      receipt.decided_at !== decided.decidedAt ||
      !isDeepStrictEqual(receipt.scope, JSON.parse(JSON.stringify(binding.approvalScope))) ||
      !isDeepStrictEqual(receipt.draft, binding.draft)
    )
      throw new Error('[ONTOLOGY_PUBLICATION] Publication differs from its authorized revision');
    return { binding, approval: { decidedBy: decided.decidedBy }, approvalRef };
  }
  const [channel, id, extra] = typeof approvalRef === 'string' ? approvalRef.split(':') : [];
  if (
    channel !== 'ontology-ratification' ||
    !id ||
    extra ||
    receipt.status !== 'ratified' ||
    receipt.revision !== revision ||
    !isDeepStrictEqual(receipt.scope, JSON.parse(JSON.stringify(binding.approvalScope))) ||
    !isDeepStrictEqual(receipt.draft, binding.draft)
  )
    throw new Error('[ONTOLOGY_PUBLICATION] Publication differs from its authorized revision');

  const approval = withExecutionContext(
    'infrastructure_sentinel',
    () => {
      const record = loadApprovalRequest(channel, id);
      assertOntologyRatificationDecision(record, revision, binding, true);
      if (
        record.consumption?.consumer !== 'ontology-ratification' ||
        record.consumption.effectRef !== binding.effect ||
        record.decidedBy !== receipt.decided_by ||
        record.decidedAt !== receipt.decided_at
      )
        throw new Error('[ONTOLOGY_APPROVAL] Publication has no matching consumption receipt');
      assertApprovalUsable(record, { consumer: 'ontology-ratification' });
      return record;
    },
    undefined,
    binding.approvalScope.tenant_slug
  );

  return { binding, approval, approvalRef: approvalRef as string };
}

/** Repair or complete queue synchronization from the published proof. */
export function reconcileOntologyPromotionQueue(
  revision: string,
  options: { capability?: MemoryWriteCapability } = {}
): void {
  const { binding, approval, approvalRef } = readRatifiedOntologyProof(revision);
  if (binding.context.write_tier !== tier)
    throw new Error('[ONTOLOGY_SCOPE] Queue synchronization requires confidential write authority');
  const candidate = ensureOntologyQueueEntry(revision, binding, options);
  if (candidate.status === 'promoted') {
    if (
      candidate.promoted_ref !== binding.destination ||
      candidate.origin?.attributes?.approval_ref !== approvalRef
    )
      throw new Error('[ONTOLOGY_QUEUE] Published revision differs from the queue entry');
    return;
  }
  if (candidate.status !== 'queued')
    throw new Error('[ONTOLOGY_QUEUE] The review is no longer queued');
  const updated = updateMemoryPromotionCandidateStatus({
    candidateId: candidate.candidate_id,
    scope: binding.approvalScope,
    expectedStatus: 'queued',
    status: 'promoted',
    promotedRef: binding.destination,
    decidedBy: { kind: 'human', id: approval.decidedBy! },
    originAttributes: { approval_ref: approvalRef },
    capability: options.capability,
  });
  if (!updated) throw new Error('[ONTOLOGY_QUEUE] Published revision disappeared from the queue');
}

/** Open the ordinary graph with an explicitly selected, verified ratified revision. */
export async function openRatifiedDomainOntology(
  revision: string,
  ownerFragments: readonly OntologyFragment[]
) {
  const { binding } = readRatifiedOntologyProof(revision);
  const currentFragments = await refreshOntologyIngestEvidence(
    binding.context,
    binding.draft,
    ownerFragments
  );
  const evaluated = evaluateOntologyCandidate(binding.context, binding.draft, currentFragments);
  if (
    evaluated.unresolvedAssertions.length ||
    evaluated.diagnostics.length ||
    evaluated.questions.some(({ passed }) => !passed)
  )
    throw new Error('[ONTOLOGY_EVIDENCE] Ratified revision no longer verifies');
  const fragment = (id: string, content: OntologyFragment['content']): OntologyFragment => ({
    ...binding.approvalScope,
    source_tier: tier,
    fragment_id: id,
    source_ref: binding.destination,
    content,
  });
  return openDomainOntology(binding.context, [
    ...currentFragments,
    ...binding.draft.concepts.map((concept) =>
      fragment(concept.id, {
        ...concept,
        kind: 'concept',
        status: concept.status === 'deprecated' ? 'deprecated' : 'ratified',
      })
    ),
    ...(binding.draft.relation_types ?? []).map((relation) =>
      fragment(relation.id, { ...relation, kind: 'relation_type' })
    ),
    ...binding.draft.assertions.map(({ id, ...assertion }) =>
      fragment('ratified:' + revision + ':' + id, {
        ...assertion,
        kind: 'assertion',
        state: 'ratified',
      })
    ),
  ]);
}

const alignmentEndpoint = z.strictObject({ tenant: slug, concept: tenantKey });
const alignmentProposal = z.strictObject({
  left: alignmentEndpoint,
  right: alignmentEndpoint,
  relation: z.enum(['exactMatch', 'closeMatch']),
});

export function describeOntologyAlignment(input: unknown) {
  const proposal = alignmentProposal.parse(input);
  const endpoints = [proposal.left, proposal.right];
  if (
    proposal.left.tenant === proposal.right.tenant ||
    endpoints.some(
      ({ tenant, concept }) => !isValidTenantSlug(tenant) || !concept.startsWith(tenant + ':')
    )
  )
    throw new Error('[ONTOLOGY_ALIGNMENT] Expected two distinct tenant-owned concept IDs');
  if (proposal.left.tenant > proposal.right.tenant)
    [proposal.left, proposal.right] = [proposal.right, proposal.left];
  const digest = sha256Hex(JSON.stringify(proposal));
  return { proposal, digest };
}

/** Open one side of a metadata-only alignment request in that tenant's approval partition. */
export function requestOntologyAlignment(input: unknown, requesterInput: ApprovalRequesterInput) {
  const { context } = activeDraftScope();
  const { proposal, digest } = describeOntologyAlignment(input);
  const tenant = context.tenant_slug;
  if (tenant !== proposal.left.tenant && tenant !== proposal.right.tenant)
    throw new Error('[ONTOLOGY_SCOPE] Only a participating tenant can request alignment review');
  const role = 'infrastructure_sentinel';
  const storageChannel = 'ontology-alignment';
  const effect = storageChannel + ':' + tenant + ':' + digest;
  const scope = { tier, tenant_slug: tenant, mission_id: context.mission_id } as const;
  return withExecutionContext(role, () =>
    withLockSync(effect, () => {
      const matches = listApprovalRequests({ storageChannels: [storageChannel], scope }).filter(
        ({ correlationId }) => correlationId === effect
      );
      if (matches.length > 1) throw new Error('[ONTOLOGY_ALIGNMENT] Ambiguous review');
      if (matches[0]) {
        const existing = matches[0];
        if (
          existing.accountability?.payloadHash !== digest ||
          existing.accountability.effectBinding !== effect
        )
          throw new Error('[ONTOLOGY_ALIGNMENT] Review does not match the proposed mapping');
        return { ref: storageChannel + ':' + existing.id, digest, status: existing.status };
      }
      const requester = resolveApprovalRequesterInput(requesterInput);
      const approval = createApprovalRequest(role, {
        channel: 'terminal',
        storageChannel,
        threadTs: effect,
        correlationId: effect,
        requestedBy: requester.requestedBy,
        kind: 'mission_gate',
        expiresAt: new Date(Date.now() + 72 * 3600000).toISOString(),
        scope,
        requestedByContext: {
          surface: 'terminal',
          actorId: approvalRequesterActorId(requester),
          actorRole: 'ontology_reviewer',
        },
        draft: {
          title: 'Review cross-tenant concept mapping',
          summary: 'Approve disclosure of the two concept IDs and their proposed mapping.',
          details: JSON.stringify(proposal, null, 2),
          severity: 'medium',
        },
        justification: {
          reason: 'Cross-tenant ontology alignment',
          impactSummary: 'Authorizes the displayed mapping metadata for this tenant side.',
          requestedEffects: [effect],
        },
        accountability: { finalDecision: 'human_only', payloadHash: digest, effectBinding: effect },
      });
      return { ref: storageChannel + ':' + approval.id, digest, status: approval.status };
    })
  );
}

/** Resolve alignment metadata only in a tenant-neutral, approved brokerage mission. */
export function brokerOntologyAlignment(input: unknown, approvals: readonly string[]) {
  const { proposal, digest } = describeOntologyAlignment(input);
  const tenants = [proposal.left.tenant, proposal.right.tenant];
  const envelope = currentScopeEnvelope();
  const identity = resolveIdentityContext();
  const broker = identity.brokerApproval;
  const approvedAt = Date.parse(broker?.approvedAt ?? '');
  const expiry = Date.parse(broker?.expiresAt ?? '');
  const now = Date.now();
  if (
    !envelope ||
    getMintedEnvelope(envelope.mint_ref) !== envelope ||
    envelope.identity.tier !== 'public' ||
    envelope.identity.tenant_slug ||
    identity.tenantSlug ||
    !envelope.identity.mission_id ||
    envelope.identity.mission_id !== identity.missionId ||
    broker?.purpose !== 'ontology-alignment' ||
    !broker.approvedBy ||
    !Number.isFinite(approvedAt) ||
    approvedAt > now ||
    !Number.isFinite(expiry) ||
    expiry <= now ||
    !tenants.every((tenant) => identity.brokeredTenants?.includes(tenant))
  )
    throw new Error('[ONTOLOGY_BROKER] An active metadata alignment brokerage mission is required');

  const missionState = loadJson<{ mission_id?: string; tier?: string; status?: string }>(
    pathResolver.active('missions/public/' + envelope.identity.mission_id + '/mission-state.json')
  );
  if (
    missionState.mission_id !== envelope.identity.mission_id ||
    missionState.tier !== 'public' ||
    missionState.status !== 'active'
  )
    throw new Error('[ONTOLOGY_BROKER] Brokerage mission is no longer active');

  if (approvals.length !== 2 || new Set(approvals).size !== 2)
    throw new Error('[ONTOLOGY_ALIGNMENT] Separate approvals from both tenants are required');

  const channel = 'ontology-alignment';
  const [left, right] = approvals
    .map((ref, index) => {
      const [storage, id, extra] = ref.split(':');
      if (storage !== channel || !id || extra || normalizeApprovalRequestId(id) !== id)
        throw new Error('[ONTOLOGY_ALIGNMENT] Invalid review reference');
      return { id, tenant: tenants[index] };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const role = 'infrastructure_sentinel';
  return withApprovalRecordLock(role, { channel, requestId: left.id }, () =>
    withApprovalRecordLock(role, { channel, requestId: right.id }, () => {
      for (const { id, tenant: expectedTenant } of [left, right]) {
        const record = loadApprovalRequest(channel, id, {
          scope: { tier, tenant_slug: expectedTenant },
        });
        const tenant = record?.scope?.tenant_slug;
        if (
          !record ||
          !tenant ||
          tenant !== expectedTenant ||
          record.scope?.tier !== tier ||
          record.kind !== 'mission_gate' ||
          record.status !== 'approved' ||
          record.accountability?.finalDecision !== 'human_only' ||
          record.accountability.payloadHash !== digest ||
          record.accountability.effectBinding !== channel + ':' + tenant + ':' + digest ||
          !isAuthenticatedScopedLearningDecision(record) ||
          isApprovalRequestExpired(record) ||
          isApprovalRequestExpired(record, Date.parse(record.decidedAt!))
        )
          throw new Error('[ONTOLOGY_ALIGNMENT] Both tenants must approve the exact metadata');
        assertApprovalUsable(record, { consumer: channel });
        const member = withExecutionContext('sovereign_concierge', () =>
          resolveAccountableHuman(record.decidedBy!)
        );
        if (
          member?.status !== 'active' ||
          !member.memberships.some(
            (entry) => entry.tenant_slug === tenant && ['owner', 'approver'].includes(entry.role)
          )
        )
          throw new Error('[ONTOLOGY_ALIGNMENT] Tenant approver is no longer authorized');
      }
      const audited = auditChain.recordDurable({
        agentId: channel,
        action: 'ontology.alignment.broker',
        operation: 'verify bilateral mapping',
        result: 'completed',
        correlationId: digest,
      });
      return { status: 'ratified' as const, proposal, digest, auditId: audited.id };
    })
  );
}
