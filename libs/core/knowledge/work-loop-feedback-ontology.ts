import type { ContextSecurityScope } from '../governance/context-security-scope.js';
import {
  openDomainOntology,
  ontologyConcepts,
  type CompetencyAnswer,
  type ConceptRef,
  type OntologyFragment,
  type OntologySubject,
} from './domain-ontology.js';

const relations = {
  currentResponse: 'feedback-has-current-response',
  ruleRevision: 'feedback-has-applied-rule-revision',
  approval: 'feedback-has-rule-approval',
  application: 'feedback-has-rule-application',
  knowledgeUsage: 'feedback-has-knowledge-usage',
} as const;

type FeedbackRelation = keyof typeof relations;
type ScopedOrigin = Omit<OntologyFragment, 'content'>;
type FeedbackRecord = Extract<OntologySubject, { kind: 'record' }>;

export interface WorkLoopFeedbackOntologyFact {
  kind: FeedbackRelation;
  state: 'candidate' | 'ratified';
  observationRef: string;
  object: FeedbackRecord;
  origin: ScopedOrigin;
  basis: { id: string; sourceRef: string; revision: string };
}

export function workLoopFeedbackOntologyVocabulary(tenant: string) {
  const term = (slug: string): ConceptRef => ({ kind: 'tenant', id: `${tenant}:${slug}` });
  return {
    subjectConcept: ontologyConcepts.executionTrace,
    objectConcepts: {
      currentResponse: { kind: 'product', id: 'work-item' },
      ruleRevision: term('process-rule-revision'),
      approval: ontologyConcepts.approvalRequest,
      application: ontologyConcepts.executionTrace,
      knowledgeUsage: term('knowledge-use-receipt'),
    } satisfies Record<FeedbackRelation, ConceptRef>,
    predicates: {
      currentResponse: term(relations.currentResponse),
      ruleRevision: term(relations.ruleRevision),
      approval: term(relations.approval),
      application: term(relations.application),
      knowledgeUsage: term(relations.knowledgeUsage),
    },
  };
}

function feedbackRecord(concept: ConceptRef, recordRef: string): FeedbackRecord {
  return { kind: 'record', concept, recordRef };
}

export function workLoopFeedbackOntologySubject(
  tenant: string,
  observationRef: string
): FeedbackRecord {
  return feedbackRecord(workLoopFeedbackOntologyVocabulary(tenant).subjectConcept, observationRef);
}

/** Definitions for the pilot's tenant vocabulary, bound to the vocabulary owner's fragment. */
export function workLoopFeedbackOntologyDefinitions(origin: ScopedOrigin): OntologyFragment[] {
  if (!origin.tenant_slug) return [];
  const vocabulary = workLoopFeedbackOntologyVocabulary(origin.tenant_slug);
  return [
    {
      ...origin,
      fragment_id: vocabulary.objectConcepts.ruleRevision.id,
      content: {
        kind: 'concept',
        id: vocabulary.objectConcepts.ruleRevision.id,
        label: 'Process rule revision',
      },
    },
    {
      ...origin,
      fragment_id: vocabulary.objectConcepts.knowledgeUsage.id,
      content: {
        kind: 'concept',
        id: vocabulary.objectConcepts.knowledgeUsage.id,
        label: 'Knowledge usage receipt',
      },
    },
    ...Object.entries(vocabulary.predicates).map(([key, predicate]): OntologyFragment => ({
      ...origin,
      fragment_id: predicate.id,
      content: {
        kind: 'relation_type',
        id: predicate.id,
        domain: vocabulary.subjectConcept,
        range: vocabulary.objectConcepts[key as FeedbackRelation],
        cardinality: '0..n',
      },
    })),
  ];
}

/** Read a feedback observation using the caller's authenticated scope and trusted owners' fragments. */
export function openWorkLoopFeedbackOntology(
  scope: ContextSecurityScope,
  observationRef: string,
  facts: readonly WorkLoopFeedbackOntologyFact[],
  fragments: readonly OntologyFragment[]
): Record<FeedbackRelation, CompetencyAnswer[]> {
  const tenant = scope.tenant_slug ?? '';
  const vocabulary = workLoopFeedbackOntologyVocabulary(tenant);
  const subject = feedbackRecord(vocabulary.subjectConcept, observationRef);
  const assertions = facts.map(
    ({
      kind,
      state,
      observationRef: ownerObservation,
      object,
      origin,
      basis,
    }): OntologyFragment => ({
      ...origin,
      content: {
        kind: 'assertion',
        state,
        subject: feedbackRecord(vocabulary.subjectConcept, ownerObservation),
        predicate: vocabulary.predicates[kind],
        object,
        evidenceId: basis.id,
        evidenceRevision: basis.revision,
        evidenceSourceRef: basis.sourceRef,
      },
    })
  );
  const graph = openDomainOntology(scope, [...fragments, ...assertions]);
  const answer = (kind: FeedbackRelation) => {
    const predicate = vocabulary.predicates[kind];
    const relation = graph.resolveRelation(predicate);
    const expected = vocabulary.objectConcepts[kind];
    if (
      !relation ||
      relation.domain.kind !== subject.concept.kind ||
      relation.domain.id !== subject.concept.id ||
      relation.range.kind !== expected.kind ||
      relation.range.id !== expected.id
    ) {
      return [];
    }
    return graph.answer({ subject, predicate });
  };
  return {
    currentResponse: answer('currentResponse'),
    ruleRevision: answer('ruleRevision'),
    approval: answer('approval'),
    application: answer('application'),
    knowledgeUsage: answer('knowledgeUsage'),
  };
}
