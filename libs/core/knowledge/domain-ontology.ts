import {
  evaluateContextFragment,
  type ContextSecurityScope,
  type GovernedContextFragment,
} from '../governance/context-security-scope.js';
import { loadProductConceptRegistry } from './product-concept-registry.js';

export type ConceptRef = { kind: 'product'; id: string } | { kind: 'tenant'; id: string };

/** Canonical registry references shared by the existing record owners. */
export const ontologyConcepts = {
  decisionRecord: { kind: 'product', id: 'decision-record' },
  approvalRequest: { kind: 'product', id: 'approval-request' },
  evidence: { kind: 'product', id: 'evidence' },
  executionTrace: { kind: 'product', id: 'execution-trace' },
} as const satisfies Record<string, ConceptRef>;

export type OntologySubject =
  | { kind: 'concept'; concept: ConceptRef }
  | { kind: 'record'; concept: ConceptRef; recordRef: string };

type OntologyEntry =
  | { kind: 'concept'; id: string; label: string; broader?: ConceptRef }
  | { kind: 'record'; concept: ConceptRef; recordRef: string }
  | { kind: 'evidence'; revision: string }
  | {
      kind: 'assertion';
      state: 'candidate' | 'ratified';
      subject: OntologySubject;
      predicate: ConceptRef;
      object: OntologySubject;
      evidenceId: string;
      evidenceRevision: string;
      evidenceSourceRef: string;
    };

export type OntologyFragment = GovernedContextFragment<OntologyEntry>;

export interface CompetencyQuery {
  subject: OntologySubject;
  predicate: ConceptRef;
}

export interface CompetencyAnswer {
  object: OntologySubject;
  sourceRef: string;
  revision: string;
}

/** Build a read-only projection from fragments supplied by trusted record owners. */
export function openDomainOntology(
  scope: ContextSecurityScope,
  fragments: readonly OntologyFragment[],
  options: { includeCandidates?: boolean } = {}
) {
  const product = loadProductConceptRegistry();
  const visible = fragments.filter(
    (fragment) =>
      fragment.source_tier === 'confidential' &&
      fragment.tenant_slug === scope.tenant_slug &&
      evaluateContextFragment(scope, fragment) === null
  );
  const indexed = new Map<string, OntologyFragment>();
  const ambiguous = new Set<string>();
  for (const fragment of visible) {
    if (indexed.has(fragment.fragment_id)) ambiguous.add(fragment.fragment_id);
    indexed.set(fragment.fragment_id, structuredClone(fragment));
  }
  for (const id of ambiguous) indexed.delete(id);

  const tenant = scope.tenant_slug;
  const productReadable = scope.read_tiers.includes('public');

  function resolveConcept(
    ref: ConceptRef
  ): { label: string; sourceRef: string; broader?: ConceptRef } | undefined {
    if (ref.kind === 'product') {
      const concept = productReadable ? product.get(ref.id) : undefined;
      return concept && { label: concept.term, sourceRef: concept.canonical_doc };
    }
    if (!tenant || !ref.id.startsWith(tenant + ':')) return undefined;
    const fragment = indexed.get(ref.id);
    if (fragment?.content.kind !== 'concept' || fragment.content.id !== ref.id) return undefined;
    const broader = fragment.content.broader;
    if (broader && (broader.kind !== 'product' || !resolveConcept(broader))) return undefined;
    return {
      label: fragment.content.label,
      sourceRef: fragment.source_ref,
      ...(broader ? { broader: { ...broader } } : {}),
    };
  }

  const records = [...indexed.values()].flatMap(({ content }) =>
    content.kind === 'record' ? [content] : []
  );

  function canResolveSubject(subject: OntologySubject): boolean {
    return (
      Boolean(resolveConcept(subject.concept)) &&
      (subject.kind === 'concept' || records.some((record) => sameSubject(record, subject)))
    );
  }

  const assertions = [...indexed.values()].flatMap(({ fragment_id, content }) => {
    if (
      content.kind !== 'assertion' ||
      (content.state !== 'ratified' && !options.includeCandidates)
    )
      return [];
    if (
      !canResolveSubject(content.subject) ||
      !resolveConcept(content.predicate) ||
      !canResolveSubject(content.object)
    )
      return [];
    const evidence = indexed.get(content.evidenceId);
    if (
      evidence?.content.kind !== 'evidence' ||
      evidence.source_ref !== content.evidenceSourceRef ||
      !evidence.content.revision ||
      evidence.content.revision !== content.evidenceRevision
    )
      return [];
    return [{ fragmentId: fragment_id, assertion: content, sourceRef: evidence.source_ref }];
  });

  return {
    resolveConcept,
    canResolveSubject,
    canLinkTenantConcept(ref: ConceptRef): boolean {
      const fragment = indexed.get(ref.id);
      return (
        ref.kind !== 'product' &&
        Boolean(
          resolveConcept(ref) &&
          fragment &&
          !fragment.organization_id &&
          !fragment.project_id &&
          !fragment.mission_id &&
          !fragment.task_id &&
          !fragment.session_id &&
          !fragment.purpose_tags?.length
        )
      );
    },
    hasAssertion(fragmentId: string) {
      return assertions.some((entry) => entry.fragmentId === fragmentId);
    },
    answer(query: CompetencyQuery): CompetencyAnswer[] {
      return assertions
        .filter(
          ({ assertion }) =>
            sameSubject(assertion.subject, query.subject) &&
            sameConcept(assertion.predicate, query.predicate)
        )
        .map(({ assertion, sourceRef }) => ({
          object: structuredClone(assertion.object),
          sourceRef,
          revision: assertion.evidenceRevision,
        }));
    },
  };
}

function sameConcept(left: ConceptRef, right: ConceptRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}

function sameSubject(left: OntologySubject, right: OntologySubject): boolean {
  if (!sameConcept(left.concept, right.concept)) return false;
  return left.kind === 'concept'
    ? right.kind === 'concept'
    : right.kind === 'record' && left.recordRef === right.recordRef;
}
