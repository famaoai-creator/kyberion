import { describe, expect, it } from 'vitest';
import {
  cases,
  hiddenFragments,
  measureProcurementPilot,
  pilotFragments,
  pilotScope,
} from '../../../scripts/eval/domain-ontology/procurement.js';
import { ontologyConcepts, openDomainOntology, type OntologyFragment } from './domain-ontology.js';

describe('tenant domain ontology pilot', () => {
  it('resolves a tenant concept and its upper type through the current product registry', () => {
    const graph = openDomainOntology(pilotScope, pilotFragments);
    expect(
      graph.resolveConcept({ kind: 'tenant', id: 'procurement-pilot:purchase-order' })
    ).toMatchObject({
      label: '発注書',
      broader: { kind: 'product', id: 'asset' },
    });
    expect(graph.resolveConcept({ kind: 'product', id: 'asset' })).toEqual({
      label: 'Asset',
      sourceRef: 'docs/GLOSSARY.md#asset',
    });
  });

  it('returns multilingual definitions only from visible vocabulary and protects stored aliases', () => {
    const entry: OntologyFragment = {
      source_tier: 'confidential',
      tenant_slug: pilotScope.tenant_slug,
      fragment_id: 'procurement-pilot:catalog-entry',
      source_ref: 'owner:vocabulary',
      content: {
        kind: 'concept',
        id: 'procurement-pilot:catalog-entry',
        label: 'Catalog entry',
        pref_label: { en: 'Catalog entry', ja: '台帳項目' },
        alt_labels: { en: ['Inventory entry'] },
        definition: 'A recorded item.',
      },
    };
    const graph = openDomainOntology(pilotScope, [entry]);
    const ref = { kind: 'tenant' as const, id: entry.fragment_id };
    const found = graph.resolveConcept(ref);
    expect(found?.pref_label?.ja).toBe('台帳項目');
    expect(found?.definition).toBe('A recorded item.');
    found?.alt_labels?.en.push('Changed locally');
    expect(graph.resolveConcept(ref)?.alt_labels?.en).toEqual(['Inventory entry']);
    expect(
      openDomainOntology({ ...pilotScope, tenant_slug: 'neighbor-pilot' }, [entry]).resolveConcept(
        ref
      )
    ).toBeUndefined();
  });

  it('resolves the common record and evidence IDs via the product registry', () => {
    const graph = openDomainOntology(pilotScope, []);
    for (const ref of Object.values(ontologyConcepts)) {
      expect(graph.resolveConcept(ref)?.sourceRef).toBeTruthy();
    }
  });

  it('compares answers with scoped lexical retrieval on the same procurement evidence', () => {
    expect(measureProcurementPilot().totals).toEqual({
      lexicalPositiveTop1: 4,
      ontologyPositiveTop1: 4,
      positiveCases: 4,
      lexicalReturnedDocumentOnNegative: 4,
      ontologyReturnedAssertionOnNegative: 0,
      negativeCases: 4,
      exactAnswers: 8,
      unchangedWithHiddenFragments: 8,
      totalCases: 8,
    });
  });

  it('does not let a hidden duplicate shadow an authorized identifier', () => {
    const [standard] = cases;
    const original = pilotFragments.find(({ fragment_id }) => fragment_id === 'policy')!;
    const hidden = { ...original, tenant_slug: 'neighbor-pilot' };
    const graph = openDomainOntology(pilotScope, [...pilotFragments, hidden]);
    expect(graph.answer(standard.query)).toEqual(standard.expected);
  });

  it('drops assertions whose evidence has changed or is ambiguous', () => {
    const [standard] = cases;
    const staleEvidence = pilotFragments.map((fragment) =>
      fragment.fragment_id === 'policy'
        ? { ...fragment, content: { kind: 'evidence' as const, revision: 'fixture-v2' } }
        : fragment
    );
    expect(openDomainOntology(pilotScope, staleEvidence).answer(standard.query)).toEqual([]);
    const replacedSource = pilotFragments.map((fragment) =>
      fragment.fragment_id === 'policy'
        ? { ...fragment, source_ref: 'fixture:replacement' }
        : fragment
    );
    expect(openDomainOntology(pilotScope, replacedSource).answer(standard.query)).toEqual([]);
    const evidence = pilotFragments.find(({ fragment_id }) => fragment_id === 'policy')!;
    expect(
      openDomainOntology(pilotScope, [...pilotFragments, evidence]).answer(standard.query)
    ).toEqual([]);
  });

  it('traverses only ratified visible paths with evidence on each step', () => {
    const first = pilotFragments.find(({ fragment_id }) => fragment_id === 'actual-123')!;
    const quote = pilotFragments.find(({ fragment_id }) => fragment_id === 'quote-123')!;
    if (first.content.kind !== 'assertion' || quote.content.kind !== 'assertion')
      throw new Error('Fixture assertions missing');
    const next = {
      ...quote,
      fragment_id: 'follow-on',
      content: { ...quote.content, subject: first.content.object, object: quote.content.object },
    } satisfies OntologyFragment;
    const start = first.content.subject;
    const neighborhood = (fragments: OntologyFragment[]) =>
      openDomainOntology(pilotScope, fragments, { includeCandidates: true }).neighborhood(start);
    const visible = pilotFragments.filter(({ fragment_id }) => fragment_id !== quote.fragment_id);
    const results = neighborhood([...visible, next]);
    expect(results.map(({ path }) => path.length)).toEqual([1, 2]);
    expect(results[1].path.map(({ sourceRef, revision }) => [sourceRef, revision])).toEqual([
      [first.content.evidenceSourceRef, first.content.evidenceRevision],
      [quote.content.evidenceSourceRef, quote.content.evidenceRevision],
    ]);
    expect(neighborhood([...visible, ...hiddenFragments, next])).toEqual(results);
    expect(neighborhood([...visible, { ...next, tenant_slug: 'neighbor-pilot' }])).toEqual(
      results.slice(0, 1)
    );
    expect(
      neighborhood([...visible, { ...next, content: { ...next.content, state: 'candidate' } }])
    ).toEqual(results.slice(0, 1));
    expect(
      neighborhood([
        ...visible,
        { ...next, content: { ...next.content, evidenceRevision: 'stale' } },
      ])
    ).toEqual(results.slice(0, 1));
    const cycle: OntologyFragment = {
      ...next,
      fragment_id: 'return-edge',
      content: { ...next.content, subject: next.content.object, object: start },
    };
    expect(neighborhood([...visible, next, cycle])).toEqual(results);
    const graph = openDomainOntology(pilotScope, [...visible, next]);
    expect(graph.neighborhood(start, { maxDepth: 1 })).toEqual(results.slice(0, 1));
    expect(graph.neighborhood(start, { limit: 1 })).toEqual(results.slice(0, 1));
    expect(() => graph.neighborhood(start, { maxDepth: 5 })).toThrow('[ONTOLOGY_NEIGHBORHOOD]');
  });

  it('does not expose tenant records to another tenant or a public-only reader', () => {
    for (const scope of [
      { ...pilotScope, tenant_slug: 'neighbor-pilot' },
      { ...pilotScope, read_tiers: ['public'] as ['public'], write_tier: 'public' as const },
    ]) {
      const graph = openDomainOntology(scope, [...pilotFragments, ...hiddenFragments]);
      expect(
        graph.resolveConcept({ kind: 'tenant', id: 'procurement-pilot:purchase-order' })
      ).toBeUndefined();
      expect(cases.every(({ query }) => graph.answer(query).length === 0)).toBe(true);
    }
  });
});
