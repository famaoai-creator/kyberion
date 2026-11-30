import { describe, expect, it } from 'vitest';
import {
  cases,
  hiddenFragments,
  measureProcurementPilot,
  pilotFragments,
  pilotScope,
} from '../../../scripts/eval/domain-ontology/procurement.js';
import { ontologyConcepts, openDomainOntology } from './domain-ontology.js';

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
