import { pathResolver } from '../path-resolver.js';
import { loadJson } from '../secure-io.js';

interface ProductConcept {
  id: string;
  term: string;
  canonical_doc: string;
}

export function loadProductConceptRegistry(): ReadonlyMap<string, ProductConcept> {
  const { terms } = loadJson<{ terms: ProductConcept[] }>(
    pathResolver.knowledge('product/governance/concept-registry.json')
  );
  return new Map(terms.map((concept) => [concept.id, concept]));
}
