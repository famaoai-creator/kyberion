import { RESERVED_SCOPE_NAMES } from '@agent/core/entity-scope';
import { describe, expect, it } from 'vitest';
import {
  evaluateOntologyCandidate,
  ontologyCandidateJsonSchema,
  openDomainOntology,
} from '@agent/core/knowledge';
import { candidateBundle, evaluateProcurementCandidate } from './candidate.js';
import { cases, hiddenFragments, pilotFragments, pilotScope } from './procurement.js';

describe('ontology candidate preview', () => {
  it('checks expected IDs and evidence, and keeps candidate facts out of the normal projection', () => {
    const report = evaluateProcurementCandidate();
    expect(report.status).toBe('preview');
    expect(report.questions.every(({ passed }) => passed)).toBe(true);
    expect(report.unusedConcepts).toEqual(['procurement-pilot:unused']);
    expect(report.diagnostics).toEqual([]);
    expect(report.unresolvedAssertions).toEqual([]);
    const pending = cases.find(({ id }) => id === 'pending-order')!;
    expect(openDomainOntology(pilotScope, pilotFragments).answer(pending.query)).toEqual([]);
  });

  it('rejects unknown bundle fields, ratification claims, and unauthorized namespaces', () => {
    expect(ontologyCandidateJsonSchema()).toMatchObject({ additionalProperties: false });
    expect(() => evaluateProcurementCandidate({ ...candidateBundle, tenant: 'neighbor' })).toThrow(
      '[ONTOLOGY_SCOPE]'
    );
    expect(() =>
      evaluateProcurementCandidate({
        ...candidateBundle,
        assertions: [{ ...candidateBundle.assertions[0], state: 'ratified' }],
      })
    ).toThrow();
    expect(() =>
      evaluateProcurementCandidate({
        ...candidateBundle,
        concepts: [{ id: 'neighbor:term', label: 'No' }],
      })
    ).toThrow('[ONTOLOGY_SCOPE]');
    expect(() =>
      evaluateOntologyCandidate(
        { ...pilotScope, read_tiers: ['public'], write_tier: 'public' },
        candidateBundle,
        pilotFragments
      )
    ).toThrow('[ONTOLOGY_SCOPE]');
  });

  it.each(RESERVED_SCOPE_NAMES)(
    'rejects reserved namespace %s even when the draft and scope agree',
    (tenant) => {
      expect(() =>
        evaluateOntologyCandidate(
          { ...pilotScope, tenant_slug: tenant },
          { ...candidateBundle, tenant, concepts: [], assertions: [], questions: [], shapes: [] },
          []
        )
      ).toThrow('[ONTOLOGY_SCOPE]');
    }
  );

  it('validates language-keyed concept vocabulary at the candidate boundary', () => {
    const draft = structuredClone(candidateBundle);
    draft.concepts[0].pref_label = { ja: '発注書', en: 'Purchase order' };
    draft.concepts[0].alt_labels = { en: ['PO'] };
    expect(evaluateProcurementCandidate(draft).diagnostics).toEqual([]);
    draft.concepts[0].pref_label = { 'not a locale': 'Invalid' };
    expect(() => evaluateProcurementCandidate(draft)).toThrow();
  });

  it('rejects forged ratification and unresolved related concepts', () => {
    const draft = structuredClone(candidateBundle);
    expect(() =>
      evaluateProcurementCandidate({
        ...draft,
        concepts: [{ ...draft.concepts[0], status: 'ratified' }],
      })
    ).toThrow();
    draft.concepts[0].related = [{ kind: 'tenant', id: 'procurement-pilot:missing' }];
    expect(() => evaluateProcurementCandidate(draft)).toThrow('Related concept is unavailable');
    draft.concepts[0].related = [{ kind: 'tenant', id: draft.concepts[0].id }];
    expect(() => evaluateProcurementCandidate(draft)).toThrow('exclude self');
  });

  it('validates typed endpoints and distinct-object cardinality for candidate questions', () => {
    const draft = structuredClone(candidateBundle);
    const [edge] = draft.assertions;
    const question = draft.questions[1];
    const relation = {
      id: 'procurement-pilot:assigned-to',
      domain: edge.subject.concept,
      range: edge.object.concept,
      cardinality: '1' as const,
    };
    draft.relation_types = [relation];
    edge.predicate = { kind: 'tenant', id: relation.id };
    question.query.predicate = edge.predicate;

    const valid = evaluateProcurementCandidate(draft);
    expect(valid.questions[1].passed).toBe(true);
    expect(valid.diagnostics).toEqual([]);

    const inverse = { kind: 'tenant' as const, id: 'procurement-pilot:assigned-order' };
    draft.relation_types = [
      { ...relation, inverse },
      { ...relation, id: inverse.id, domain: relation.range, range: relation.domain },
    ];
    expect(evaluateProcurementCandidate(draft).diagnostics).toEqual([]);
    draft.relation_types[1].domain = relation.domain;
    expect(evaluateProcurementCandidate(draft).diagnostics).toContainEqual(
      expect.objectContaining({ why: 'inverse must reverse the domain and range' })
    );
    draft.relation_types = [relation];

    draft.assertions.push({ ...edge, id: 'another-citation' });
    expect(evaluateProcurementCandidate(draft).diagnostics).toEqual([]);
    draft.assertions[1].object = {
      kind: 'record',
      concept: edge.object.concept,
      recordRef: 'member:aya',
    };
    expect(evaluateProcurementCandidate(draft).diagnostics).toContainEqual(
      expect.objectContaining({
        why: 'relation cardinality exceeded',
        evidence: { count: 2, min: 1, max: 1 },
      })
    );

    draft.assertions = [];
    expect(evaluateProcurementCandidate(draft).diagnostics).toContainEqual(
      expect.objectContaining({ why: 'required relation missing' })
    );
    draft.assertions = [{ ...edge, object: edge.subject }];
    const invalid = evaluateProcurementCandidate(draft);
    expect(invalid.diagnostics).toContainEqual(
      expect.objectContaining({ why: 'relation domain or range mismatch' })
    );
    expect(invalid.questions[1].answerCount).toBe(0);
    expect(invalid.unresolvedAssertions).toHaveLength(1);
  });

  it('uses inclusive starts and exclusive ends in candidate and ratified queries', () => {
    const draft = structuredClone(candidateBundle);
    const [edge] = draft.assertions;
    const question = draft.questions[1];
    edge.valid_from = '2026-11-01T00:00:00Z';
    edge.valid_to = '2026-12-01T00:00:00Z';
    question.query.as_of = edge.valid_from;
    expect(evaluateProcurementCandidate(draft).questions[1].passed).toBe(true);
    expect(evaluateProcurementCandidate(draft).unresolvedAssertions).toEqual([]);

    const { id, ...content } = edge;
    const graph = openDomainOntology(pilotScope, [
      ...pilotFragments,
      {
        fragment_id: id,
        source_ref: 'fixture:' + id,
        tenant_slug: draft.tenant,
        source_tier: 'confidential',
        content: { ...content, kind: 'assertion', state: 'ratified' },
      },
    ]);
    expect(graph.answer(question.query)).toHaveLength(1);
    expect(graph.neighborhood(edge.subject, { as_of: edge.valid_from })).toHaveLength(1);
    question.query.as_of = edge.valid_to;
    expect(graph.answer(question.query)).toEqual([]);
    expect(graph.neighborhood(edge.subject, { as_of: edge.valid_to })).toEqual([]);
    expect(evaluateProcurementCandidate(draft).questions[1].answerCount).toBe(0);
    expect(() => graph.answer({ ...question.query, as_of: '2026-02-30T00:00:00Z' })).toThrow(
      '[ONTOLOGY_TIME]'
    );
    edge.valid_from = edge.valid_to;
    expect(() => evaluateProcurementCandidate(draft)).toThrow('[ONTOLOGY_TIME]');
  });

  it('binds question coverage to a visible fixture revision independent of fragment order', () => {
    const draft = structuredClone(candidateBundle);
    const baseline = evaluateProcurementCandidate(draft);
    expect(baseline.coverage).toEqual({ registered: 0, verified: 0, total: 1 });
    draft.questions[0].fixture_revision = baseline.fixtureRevision;
    draft.questions[0].covers = [{ kind: 'tenant', id: draft.concepts[0].id }];
    const pinned = evaluateOntologyCandidate(pilotScope, draft, [
      ...[...pilotFragments].reverse(),
      ...hiddenFragments,
    ]);
    expect(pinned.fixtureRevision).toBe(baseline.fixtureRevision);
    expect(pinned.questions[0].passed).toBe(true);
    expect(pinned.coverage).toEqual({ registered: 1, verified: 1, total: 1 });
    expect(pinned.unusedConcepts).toEqual([]);

    const changed = evaluateOntologyCandidate(pilotScope, draft, pilotFragments.slice(1));
    expect(changed.questions[0]).toMatchObject({ passed: false, why: 'Fixture revision differs' });
    expect(changed.coverage.verified).toBe(0);

    draft.questions[0].covers = [{ kind: 'tenant', id: 'procurement-pilot:missing' }];
    expect(evaluateProcurementCandidate(draft).questions[0]).toMatchObject({
      passed: false,
      why: 'Covered vocabulary is unavailable',
    });
  });

  it('does not change preview results when inaccessible records are added', () => {
    expect(
      evaluateOntologyCandidate(pilotScope, candidateBundle, [
        ...pilotFragments,
        ...hiddenFragments,
      ])
    ).toEqual(evaluateProcurementCandidate());
  });

  it('distinguishes unresolved input from a valid empty answer', () => {
    const draft = structuredClone(candidateBundle);
    const cq = draft.questions[0];
    cq.query.predicate = { kind: 'tenant', id: 'procurement-pilot:unknown' };
    cq.expected = [];
    const shape = draft.shapes[0];
    shape.query = cq.query;
    shape.min = 0;
    draft.assertions[0].evidenceRevision = 'unknown';
    const report = evaluateProcurementCandidate(draft);
    expect(report.questions[0]).toMatchObject({ passed: false, why: 'Reference is unavailable' });
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ why: 'reference is unavailable' })
    );
    expect(report.unresolvedAssertions).toEqual([
      { id: 'pending-probe', why: 'Reference or evidence is unavailable' },
    ]);
  });

  it('checks the endpoint datatype independently of its referenced concept', () => {
    const draft = structuredClone(candidateBundle);
    const shape = draft.shapes[0];
    draft.shapes = [
      { ...shape, id: 'concept-endpoint', datatype: 'concept' },
      { ...shape, id: 'record-endpoint', datatype: 'record' },
    ];
    expect(evaluateProcurementCandidate(draft).diagnostics).toEqual([
      expect.objectContaining({
        id: 'record-endpoint',
        why: 'object datatype mismatch',
        evidence: expect.objectContaining({ datatype: 'record', observedDatatypes: ['concept'] }),
      }),
    ]);

    expect(() =>
      evaluateProcurementCandidate({
        ...draft,
        shapes: [{ ...shape, datatype: 'string' }],
      } as never)
    ).toThrow();
  });

  it('reports minimum, maximum and object type violations, and fails a stale citation', () => {
    const draft = structuredClone(candidateBundle);
    const shape = draft.shapes[0];
    draft.shapes = [
      { ...shape, id: 'missing', min: 2, max: 2 },
      { ...shape, id: 'overflow', min: 0, max: 0 },
      { ...shape, id: 'wrong-type', range: { kind: 'product', id: 'asset' } },
    ];
    draft.assertions[0].evidenceRevision = 'stale-version';
    const report = evaluateProcurementCandidate(draft);
    expect(report.questions).toContainEqual({
      id: 'preview-candidate',
      passed: false,
      answerCount: 0,
    });
    expect(report.diagnostics.map(({ why }) => why)).toEqual([
      'required relation missing',
      'maximum cardinality exceeded',
      'object type mismatch',
    ]);
    expect(report.diagnostics.map(({ next }) => next)).toEqual([
      'Add the missing relation with a verified source revision',
      'Review conflicting targets and retain only the supported facts',
      'Use a target with the declared range concept and verify its source',
    ]);
  });
});
