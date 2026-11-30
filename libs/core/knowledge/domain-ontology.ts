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

export interface OntologyProvenance {
  asset_ref: string;
  evidence_id: string;
  source_revision: string;
  excerpt_ref: { offset: number; length: number };
  extracted_by: string;
  recorded_at: string;
  confidence?: number;
}

export interface OntologyConceptDefinition {
  id: string;
  label: string;
  pref_label?: Record<string, string>;
  alt_labels?: Record<string, string[]>;
  definition?: string;
  broader?: ConceptRef;
  related?: ConceptRef[];
  status?: 'candidate' | 'ratified' | 'deprecated';
  provenance?: OntologyProvenance[];
}

export interface OntologyRelationDefinition {
  id: string;
  domain: ConceptRef;
  range: ConceptRef;
  cardinality: '0..1' | '1' | '0..n' | '1..n';
  inverse?: Extract<ConceptRef, { kind: 'tenant' }>;
}

type OntologyEntry =
  | ({ kind: 'concept' } & OntologyConceptDefinition)
  | ({ kind: 'relation_type' } & OntologyRelationDefinition)
  | { kind: 'record'; concept: ConceptRef; recordRef: string }
  | { kind: 'evidence'; revision: string; recordedAt?: string }
  | {
      kind: 'assertion';
      state: 'candidate' | 'ratified';
      subject: OntologySubject;
      predicate: ConceptRef;
      object: OntologySubject;
      valid_from?: string;
      valid_to?: string;
      provenance?: OntologyProvenance[];
      evidenceId: string;
      evidenceRevision: string;
      evidenceSourceRef: string;
    };

export type OntologyFragment = GovernedContextFragment<OntologyEntry>;

export interface CompetencyQuery {
  subject: OntologySubject;
  predicate: ConceptRef;
  as_of?: string;
}

export interface CompetencyAnswer {
  object: OntologySubject;
  sourceRef: string;
  revision: string;
  provenance?: OntologyProvenance[];
}

export interface OntologyRelationStep extends CompetencyAnswer {
  predicate: ConceptRef;
}

export interface OntologyNeighborhoodHit {
  object: OntologySubject;
  path: OntologyRelationStep[];
}

/** Parse UTC ISO timestamps without accepting normalized invalid dates. */
export function ontologyInstant(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)) return NaN;
  const millis = Date.parse(value);
  const canonical = value.includes('.') ? value : value.replace(/Z$/u, '.000Z');
  return Number.isFinite(millis) && new Date(millis).toISOString() === canonical ? millis : NaN;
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

  function hasEvidence(id: string, source: string, revision: string): boolean {
    const evidence = indexed.get(id);
    return (
      evidence?.content.kind === 'evidence' &&
      evidence.source_ref === source &&
      Boolean(revision) &&
      evidence.content.revision === revision
    );
  }

  function availableProvenance(entries: OntologyProvenance[] | undefined): boolean {
    return (entries ?? []).every(({ evidence_id, asset_ref, source_revision }) =>
      hasEvidence(evidence_id, asset_ref, source_revision)
    );
  }

  function resolveConceptDefinition(
    ref: ConceptRef
  ): (Omit<OntologyConceptDefinition, 'id'> & { sourceRef: string }) | undefined {
    if (ref.kind === 'product') {
      const concept = productReadable ? product.get(ref.id) : undefined;
      return concept && { label: concept.term, sourceRef: concept.canonical_doc };
    }
    if (!tenant || !ref.id.startsWith(tenant + ':')) return undefined;
    const fragment = indexed.get(ref.id);
    if (fragment?.content.kind !== 'concept' || fragment.content.id !== ref.id) return undefined;
    const { broader, pref_label, alt_labels, definition, status, provenance } = fragment.content;
    if (!availableProvenance(provenance)) return undefined;
    if (status === 'candidate' && !options.includeCandidates) return undefined;
    if (broader && (broader.kind !== 'product' || !resolveConceptDefinition(broader)))
      return undefined;
    return {
      label: fragment.content.label,
      sourceRef: fragment.source_ref,
      ...(pref_label ? { pref_label: { ...pref_label } } : {}),
      ...(alt_labels ? { alt_labels: structuredClone(alt_labels) } : {}),
      ...(definition ? { definition } : {}),
      ...(broader ? { broader: { ...broader } } : {}),
      ...(status ? { status } : {}),
      ...(provenance ? { provenance: structuredClone(provenance) } : {}),
    };
  }

  function resolveConcept(ref: ConceptRef): ReturnType<typeof resolveConceptDefinition> {
    const definition = resolveConceptDefinition(ref);
    const entry = ref.kind === 'tenant' ? indexed.get(ref.id)?.content : undefined;
    if (!definition || entry?.kind !== 'concept' || !entry.related) return definition;
    return {
      ...definition,
      related: structuredClone(
        entry.related.filter((related) => resolveConceptDefinition(related))
      ),
    };
  }

  function resolveRelation(ref: ConceptRef): OntologyRelationDefinition | undefined {
    if (ref.kind !== 'tenant' || !tenant || !ref.id.startsWith(tenant + ':')) return undefined;
    const relation = indexed.get(ref.id)?.content;
    if (
      relation?.kind !== 'relation_type' ||
      relation.id !== ref.id ||
      !resolveConcept(relation.domain) ||
      !resolveConcept(relation.range)
    )
      return undefined;
    const { kind: _kind, ...definition } = relation;
    return structuredClone(definition);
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

  const openedAt = Date.now();
  const assertions = [...indexed.values()].flatMap(({ fragment_id, content }) => {
    if (
      content.kind !== 'assertion' ||
      (content.state !== 'ratified' && !options.includeCandidates)
    )
      return [];
    const relation = resolveRelation(content.predicate);
    if (
      !canResolveSubject(content.subject) ||
      !canResolveSubject(content.object) ||
      (relation
        ? !sameConcept(content.subject.concept, relation.domain) ||
          !sameConcept(content.object.concept, relation.range)
        : !resolveConcept(content.predicate))
    )
      return [];
    if (
      !hasEvidence(content.evidenceId, content.evidenceSourceRef, content.evidenceRevision) ||
      !availableProvenance(content.provenance)
    )
      return [];
    const start =
      content.valid_from === undefined ? -Infinity : ontologyInstant(content.valid_from);
    const end = content.valid_to === undefined ? Infinity : ontologyInstant(content.valid_to);
    if (!(start < end)) return [];
    return [
      {
        fragmentId: fragment_id,
        assertion: content,
        sourceRef: content.evidenceSourceRef,
        start,
        end,
      },
    ];
  });

  const asOf = (value: string | undefined) => {
    const instant = value === undefined ? openedAt : ontologyInstant(value);
    if (!Number.isFinite(instant)) throw new Error('[ONTOLOGY_TIME] Expected a UTC ISO timestamp');
    return instant;
  };

  return {
    resolveConcept,
    availableProvenance,
    resolveRelation,
    canResolveSubject,
    canLinkTenantConcept(ref: ConceptRef): boolean {
      const fragment = indexed.get(ref.id);
      return (
        ref.kind !== 'product' &&
        Boolean(
          resolveConceptDefinition(ref) &&
          fragment?.content.kind === 'concept' &&
          fragment.content.status !== 'candidate' &&
          fragment.content.status !== 'deprecated' &&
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
    neighborhood(
      subject: OntologySubject,
      {
        maxDepth = 2,
        limit = 25,
        as_of,
      }: { maxDepth?: number; limit?: number; as_of?: string } = {}
    ): OntologyNeighborhoodHit[] {
      if (
        !Number.isInteger(maxDepth) ||
        maxDepth < 1 ||
        maxDepth > 4 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new Error('[ONTOLOGY_NEIGHBORHOOD] Expected depth 1–4 and limit 1–100');

      const instant = asOf(as_of);
      const outgoing = new Map<string, OntologyRelationStep[]>();
      const ordered = assertions
        .filter(
          ({ assertion, start, end }) =>
            assertion.state === 'ratified' && start <= instant && instant < end
        )
        .sort((a, b) => (a.fragmentId < b.fragmentId ? -1 : a.fragmentId > b.fragmentId ? 1 : 0));
      for (const { assertion, sourceRef } of ordered) {
        const key = subjectKey(assertion.subject);
        const steps = outgoing.get(key) ?? [];
        steps.push({
          predicate: assertion.predicate,
          object: assertion.object,
          sourceRef,
          revision: assertion.evidenceRevision,
          ...(assertion.provenance ? { provenance: structuredClone(assertion.provenance) } : {}),
        });
        outgoing.set(key, steps);
      }

      const visited = new Set([subjectKey(subject)]);
      const queue: OntologyNeighborhoodHit[] = [{ object: subject, path: [] }];
      for (let cursor = 0; cursor < queue.length && queue.length <= limit; cursor++) {
        const entry = queue[cursor];
        if (entry.path.length >= maxDepth) continue;
        for (const step of outgoing.get(subjectKey(entry.object)) ?? []) {
          const key = subjectKey(step.object);
          if (visited.has(key)) continue;
          visited.add(key);
          queue.push({ object: step.object, path: [...entry.path, step] });
          if (queue.length > limit) break;
        }
      }
      return structuredClone(queue.slice(1));
    },
    answer(query: CompetencyQuery): CompetencyAnswer[] {
      const instant = asOf(query.as_of);
      return assertions
        .filter(
          ({ assertion, start, end }) =>
            start <= instant &&
            instant < end &&
            sameSubject(assertion.subject, query.subject) &&
            sameConcept(assertion.predicate, query.predicate)
        )
        .map(({ assertion, sourceRef }) => ({
          object: structuredClone(assertion.object),
          sourceRef,
          revision: assertion.evidenceRevision,
          ...(assertion.provenance ? { provenance: structuredClone(assertion.provenance) } : {}),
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

export function subjectKey(subject: OntologySubject): string {
  return JSON.stringify([
    subject.kind,
    subject.concept.kind,
    subject.concept.id,
    subject.kind === 'record' ? subject.recordRef : null,
  ]);
}
