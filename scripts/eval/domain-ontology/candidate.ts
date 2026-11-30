import { evaluateOntologyCandidate, type OntologyCandidateBundle } from '@agent/core/knowledge';
import { cases, pilotFragments, pilotScope } from './procurement.js';

const tenant = 'procurement-pilot';
const standard = cases[0];
const pending = cases.find(({ id }) => id === 'pending-order')!;
const proposal = pilotFragments.find(({ fragment_id }) => fragment_id === 'pending-124')?.content;
if (proposal?.kind !== 'assertion') throw new Error('Expected the procurement candidate fixture');

export const candidateBundle: OntologyCandidateBundle = {
  version: 1,
  tenant,
  concepts: [
    {
      id: tenant + ':unused',
      label: 'Unused pilot concept',
      broader: { kind: 'product', id: 'asset' },
    },
  ],
  assertions: [
    {
      id: 'pending-probe',
      subject: proposal.subject,
      object: proposal.object,
      predicate: { kind: 'tenant', id: proposal.predicate.id },
      evidenceId: proposal.evidenceId,
      evidenceRevision: proposal.evidenceRevision,
      evidenceSourceRef: proposal.evidenceSourceRef,
    },
  ],
  questions: [
    {
      id: 'standard',
      question: standard.text,
      query: { ...standard.query, predicate: { kind: 'tenant', id: standard.query.predicate.id } },
      expected: standard.expected,
    },
    {
      id: 'preview-candidate',
      question: pending.text,
      query: { ...pending.query, predicate: { kind: 'tenant', id: pending.query.predicate.id } },
      expected: [
        {
          object: proposal.object,
          sourceRef: proposal.evidenceSourceRef,
          revision: proposal.evidenceRevision,
        },
      ],
    },
  ],
  shapes: [
    {
      id: 'standard-approver',
      query: { ...standard.query, predicate: { kind: 'tenant', id: standard.query.predicate.id } },
      range: standard.expected[0].object.concept,
      min: 1,
      max: 1,
    },
  ],
};

export function evaluateProcurementCandidate(input: unknown = candidateBundle) {
  return evaluateOntologyCandidate(pilotScope, input, pilotFragments);
}
