import { dump, JSON_SCHEMA, load } from 'js-yaml';
import { z } from 'zod';
import type { openDomainOntology, ConceptRef } from './domain-ontology.js';
import { loadProductConceptRegistry } from './product-concept-registry.js';
import type { ContextSecurityScope } from '../governance/context-security-scope.js';

const token = z.string().min(1).max(200);
const conceptRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('product'), id: token.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u) }),
  z.strictObject({
    kind: z.literal('tenant'),
    id: token.regex(/^[a-z0-9-]+:[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  }),
]);
const subject = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('concept'), concept: conceptRef }),
  z.strictObject({ kind: z.literal('record'), concept: conceptRef, recordRef: token }),
]);
const cardLinks = z.object({
  about: z.array(conceptRef).max(64).optional(),
  relations: z
    .array(
      z.strictObject({
        subject,
        predicate: conceptRef,
        object: subject,
        source_revision: token,
      })
    )
    .max(64)
    .optional(),
});

export type KnowledgeCardConceptLinks = z.infer<typeof cardLinks>;

/** The only extension fields interpreted here; unknown legacy frontmatter is preserved. */
export function parseKnowledgeCardConceptLinks(input: unknown): KnowledgeCardConceptLinks {
  return cardLinks.parse(input);
}

export function writeLinkedCardFrontmatter(frontmatter: Record<string, unknown>): string {
  return '---\n' + dump(frontmatter, { schema: JSON_SCHEMA, noRefs: true, lineWidth: -1 }) + '---';
}

export function readKnowledgeCardConceptLinks(markdown: string): KnowledgeCardConceptLinks {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown)?.[1];
  if (!block) return {};
  let frontmatter: unknown;
  try {
    frontmatter = load(block, { schema: JSON_SCHEMA });
  } catch (error) {
    // Older cards sometimes contain non-YAML scalar formatting. They keep
    // lexical visibility, while linked cards must have valid frontmatter.
    if (/^\s*['"]?(?:about|relations)['"]?\s*:/mu.test(block)) throw error;
    return {};
  }
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) return {};
  return parseKnowledgeCardConceptLinks(frontmatter);
}

/** Product references are public. Tenant references require trusted, scoped owner vocabulary. */
export function assertKnowledgeCardConceptLinks(
  links: KnowledgeCardConceptLinks,
  options: {
    tenant?: string;
    sourceRevision?: string;
    visibleOntology?: {
      scope: ContextSecurityScope;
      graph: ReturnType<typeof openDomainOntology>;
    };
  } = {}
): void {
  const refs: ConceptRef[] = [...(links.about ?? [])];
  for (const relation of links.relations ?? []) {
    refs.push(relation.subject.concept, relation.predicate, relation.object.concept);
    if (relation.source_revision !== options.sourceRevision)
      throw new Error('[CARD_CONCEPT_LINK] Relation must cite the card source revision');
  }
  if (!refs.length) return;
  const product = loadProductConceptRegistry();
  for (const ref of refs) {
    const visible =
      ref.kind === 'product'
        ? product.has(ref.id)
        : options.tenant &&
          ref.id.startsWith(options.tenant + ':') &&
          options.visibleOntology?.scope.tenant_slug === options.tenant &&
          options.visibleOntology.graph.canLinkTenantConcept(ref);
    if (!visible) throw new Error('[CARD_CONCEPT_LINK] Concept reference is unavailable');
  }
}
