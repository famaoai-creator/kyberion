import { describe, expect, it } from 'vitest';
import type { ContextSecurityScope } from '../governance/context-security-scope.js';
import type { OntologyFragment } from './domain-ontology.js';
import {
  openWorkLoopFeedbackOntology,
  workLoopFeedbackOntologyDefinitions,
  workLoopFeedbackOntologySubject,
  workLoopFeedbackOntologyVocabulary,
  type WorkLoopFeedbackOntologyFact,
} from './work-loop-feedback-ontology.js';

const scope: ContextSecurityScope = {
  tenant_slug: 'monthly-close-fixture',
  organization_id: 'finance',
  mission_id: 'close-rehearsal',
  read_tiers: ['public', 'confidential'],
  write_tier: 'confidential',
  purpose: 'feedback-pilot',
};
const tenant = scope.tenant_slug!;
const observation = 'observation:close-1';
const source = (id: string): Omit<OntologyFragment, 'content'> => ({
  fragment_id: id,
  source_ref: 'fixture:' + id,
  source_tier: 'confidential',
  tenant_slug: tenant,
  organization_id: scope.organization_id,
  mission_id: scope.mission_id,
});
const vocabulary = workLoopFeedbackOntologyVocabulary(tenant);
const kinds = [
  'currentResponse',
  'ruleRevision',
  'approval',
  'application',
  'knowledgeUsage',
] as const;

const facts = kinds.map((kind): WorkLoopFeedbackOntologyFact => ({
  kind,
  state: 'ratified',
  observationRef: observation,
  object: { kind: 'record', concept: vocabulary.objectConcepts[kind], recordRef: 'record:' + kind },
  origin: source('assertion:' + kind),
  basis: { id: 'proof:' + kind, sourceRef: 'fixture:proof:' + kind, revision: 'revision-1' },
}));
const fragments: OntologyFragment[] = [
  ...workLoopFeedbackOntologyDefinitions(source('vocabulary')),
  {
    ...source('observation'),
    content: workLoopFeedbackOntologySubject(tenant, observation),
  },
  ...facts.flatMap(({ kind, object, basis }): OntologyFragment[] => [
    { ...source('record:' + kind), content: object },
    { ...source(basis.id), content: { kind: 'evidence', revision: basis.revision } },
  ]),
];

describe('work loop feedback ontology', () => {
  it('answers each question independently with the exact owning evidence revision', () => {
    const answers = openWorkLoopFeedbackOntology(scope, observation, facts, fragments);
    for (const { kind, object, basis } of facts) {
      expect(answers[kind]).toEqual([
        { object, revision: basis.revision, sourceRef: basis.sourceRef },
      ]);
    }
  });

  it('keeps candidate, invisible and stale facts out and preserves an approval without application', () => {
    const evidence = fragments.map((fragment) =>
      fragment.fragment_id === 'proof:knowledgeUsage'
        ? { ...fragment, content: { kind: 'evidence' as const, revision: 'revision-2' } }
        : fragment
    );
    const proposed = facts.map((fact): WorkLoopFeedbackOntologyFact => {
      switch (fact.kind) {
        case 'application':
          return { ...fact, state: 'candidate' };
        case 'ruleRevision':
          return { ...fact, origin: { ...fact.origin, tenant_slug: 'other-tenant' } };
        case 'currentResponse':
          return { ...fact, observationRef: 'observation:close-2' };
        default:
          return fact;
      }
    });
    const answers = openWorkLoopFeedbackOntology(scope, observation, proposed, evidence);
    expect(answers.approval).toHaveLength(1);
    expect(answers.application).toEqual([]);
    expect(answers.knowledgeUsage).toEqual([]);
    expect(answers.ruleRevision).toEqual([]);
    expect(answers.currentResponse).toEqual([]);
  });

  it('requires scoped endpoint records and an exact evidence source reference', () => {
    const changed = fragments.map((fragment) => {
      if (fragment.fragment_id === 'record:application') {
        return { ...fragment, organization_id: 'other-finance' };
      }
      if (fragment.fragment_id === 'proof:approval') {
        return { ...fragment, source_ref: 'fixture:another-approval-with-same-revision' };
      }
      return fragment;
    });
    const answers = openWorkLoopFeedbackOntology(scope, observation, facts, changed);
    expect(answers.application).toEqual([]);
    expect(answers.approval).toEqual([]);
    expect(answers.ruleRevision).toHaveLength(1);
  });
});
