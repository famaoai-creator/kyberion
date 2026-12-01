import {
  KnowledgeHintIndex,
  openDomainOntology,
  queryKnowledge,
  type CompetencyAnswer,
  type CompetencyQuery,
  type ConceptRef,
  type OntologyFragment,
  type OntologySubject,
} from '@agent/core/knowledge';
import { withExecutionContext } from '@agent/core/authority';
import type { ContextSecurityScope } from '@agent/core/context-security-scope';

const tenant = 'procurement-pilot';
const revision = 'fixture-v1';

const tenantConcept = (slug: string): ConceptRef => ({ kind: 'tenant', id: tenant + ':' + slug });
const concept = (id: string): OntologySubject => ({ kind: 'concept', concept: tenantConcept(id) });
const record = (type: string, recordRef: string): OntologySubject & { kind: 'record' } => ({
  kind: 'record',
  concept: tenantConcept(type),
  recordRef,
});

const order = concept('purchase-order');
const standard = concept('finance-role');
const purchaseOrder = record('purchase-order', 'PO-123');
const openOrder = record('purchase-order', 'PO-124');
const oldOrder = record('purchase-order', 'PO-120');
const approver = record('member', 'member:aya');
const alternative = record('member', 'member:ren');
const bid = record('quote', 'QT-12');
const standardApprover = tenantConcept('standard-approver');
const actualApprover = tenantConcept('actual-approver');
const basedOn = tenantConcept('based-on');

export const pilotScope: ContextSecurityScope = {
  tenant_slug: tenant,
  organization_id: 'pilot-org',
  mission_id: 'procurement-evaluation',
  read_tiers: ['public', 'confidential'],
  write_tier: 'confidential',
  purpose: 'procurement-evaluation',
};

function fragment(
  id: string,
  content: OntologyFragment['content'],
  overrides: Partial<OntologyFragment> = {}
): OntologyFragment {
  return {
    fragment_id: id,
    source_ref: 'fixture:' + id,
    source_tier: 'confidential',
    tenant_slug: tenant,
    content,
    ...overrides,
  };
}

const document = (id: string) => 'confidential/' + tenant + '/ontology-fixture/' + id + '.md';

function evidence(id: string, overrides?: Partial<OntologyFragment>) {
  return fragment(id, { kind: 'evidence', revision }, { source_ref: document(id), ...overrides });
}

function assertion(
  id: string,
  subject: OntologySubject,
  predicate: ConceptRef,
  object: OntologySubject,
  evidenceId: string,
  overrides?: Partial<OntologyFragment>
) {
  return fragment(
    id,
    {
      kind: 'assertion',
      state: 'ratified',
      subject,
      predicate,
      object,
      evidenceId,
      evidenceRevision: revision,
      evidenceSourceRef: document(evidenceId),
    },
    overrides
  );
}

const documents = [
  { id: 'policy', topic: 'purchase order standard approver finance role PO-123 PO-124 PO-120' },
  { id: 'approval', topic: 'purchase order actual approver PO-123 member Aya' },
  { id: 'older-approval', topic: 'purchase order actual approver PO-120 member Ren' },
  { id: 'quote', topic: 'purchase order PO-123 based on quote QT-12' },
  { id: 'draft', topic: 'purchase order actual approver PO-124 proposed member Ren' },
];

export const pilotFragments: OntologyFragment[] = [
  ...[
    ['purchase-order', '発注書'],
    ['quote', '見積'],
    ['member', '担当者'],
    ['finance-role', '経理責任者'],
    ['standard-approver', '標準承認者'],
    ['actual-approver', '実承認者'],
    ['based-on', '参照元'],
  ].map(([slug, label]) =>
    fragment(tenantConcept(slug).id, {
      kind: 'concept',
      id: tenantConcept(slug).id,
      label,
      ...(slug === 'purchase-order' || slug === 'quote'
        ? { broader: { kind: 'product', id: 'asset' } }
        : {}),
    })
  ),
  ...[purchaseOrder, openOrder, oldOrder, approver, alternative, bid].map((entry) =>
    fragment(entry.recordRef, entry)
  ),
  ...documents.map(({ id }) => evidence(id)),
  assertion('standard', order, standardApprover, standard, 'policy'),
  assertion('actual-123', purchaseOrder, actualApprover, approver, 'approval'),
  assertion('actual-120', oldOrder, actualApprover, alternative, 'older-approval'),
  assertion('quote-123', purchaseOrder, basedOn, bid, 'quote'),
  fragment('pending-124', {
    kind: 'assertion',
    state: 'candidate',
    subject: openOrder,
    predicate: actualApprover,
    object: alternative,
    evidenceId: 'draft',
    evidenceRevision: revision,
    evidenceSourceRef: document('draft'),
  }),
];

export const hiddenFragments = [
  assertion('other-tenant', openOrder, actualApprover, alternative, 'draft', {
    tenant_slug: 'neighbor-pilot',
  }),
  assertion('higher-tier', purchaseOrder, actualApprover, alternative, 'draft', {
    source_tier: 'personal',
  }),
  evidence('private-evidence', { organization_id: 'other-org' }),
  assertion('reference-private', openOrder, actualApprover, alternative, 'private-evidence'),
  evidence('future-evidence', { project_id: 'other-project' }),
  assertion('reference-future', purchaseOrder, actualApprover, alternative, 'future-evidence'),
  fragment('private-member', record('member', 'member:private'), { organization_id: 'other-org' }),
  assertion(
    'reference-private-member',
    openOrder,
    actualApprover,
    record('member', 'member:private'),
    'draft'
  ),
];

function answer(object: OntologySubject, id: string): CompetencyAnswer[] {
  return [{ object, sourceRef: document(id), revision }];
}

export const cases: Array<{
  id: string;
  text: string;
  query: CompetencyQuery;
  expected: CompetencyAnswer[];
}> = [
  {
    id: 'standard',
    text: 'purchase order standard approver',
    query: { subject: order, predicate: standardApprover },
    expected: answer(standard, 'policy'),
  },
  {
    id: 'actual-123',
    text: 'PO-123 purchase order actual approver',
    query: { subject: purchaseOrder, predicate: actualApprover },
    expected: answer(approver, 'approval'),
  },
  {
    id: 'actual-120',
    text: 'PO-120 purchase order actual approver',
    query: { subject: oldOrder, predicate: actualApprover },
    expected: answer(alternative, 'older-approval'),
  },
  {
    id: 'quote',
    text: 'PO-123 based on quote',
    query: { subject: purchaseOrder, predicate: basedOn },
    expected: answer(bid, 'quote'),
  },
  {
    id: 'pending-order',
    text: 'PO-124 purchase order actual approver',
    query: { subject: openOrder, predicate: actualApprover },
    expected: [],
  },
  {
    id: 'unknown-order',
    text: 'PO-999 purchase order actual approver',
    query: { subject: record('purchase-order', 'PO-999'), predicate: actualApprover },
    expected: [],
  },
  {
    id: 'actual-for-type',
    text: 'purchase order actual approver',
    query: { subject: order, predicate: actualApprover },
    expected: [],
  },
  {
    id: 'standard-for-record',
    text: 'PO-123 purchase order standard approver',
    query: { subject: purchaseOrder, predicate: standardApprover },
    expected: [],
  },
];

export function measureProcurementPilot() {
  return withExecutionContext('knowledge_steward', measure, 'ecosystem_architect', tenant);
}

function measure() {
  const index = new KnowledgeHintIndex(
    documents.map(({ id, topic }) => ({
      topic,
      hint: topic,
      source: document(id),
      confidence: 1,
    }))
  );
  const started = performance.now();
  const graph = openDomainOntology(pilotScope, pilotFragments);
  const graphBuildMs = performance.now() - started;
  const withHidden = openDomainOntology(pilotScope, [...pilotFragments, ...hiddenFragments]);
  const results = cases.map(({ id, text, query, expected }) => {
    const lexicalStart = performance.now();
    const baseline = queryKnowledge(index, text, {
      scopeContext: { tier: 'confidential', tenant_slug: tenant },
      maxResults: 1,
    });
    const lexicalMs = performance.now() - lexicalStart;
    const graphStart = performance.now();
    const actual = graph.answer(query);
    const graphMs = performance.now() - graphStart;
    const expectedSource = expected[0]?.sourceRef;
    return {
      id,
      expectedSource: expectedSource ?? null,
      ontologyAnswer: actual,
      lexicalSource: baseline[0]?.source ?? null,
      lexicalSourceMatches: baseline[0]?.source === expectedSource,
      ontologySourceMatches: actual[0]?.sourceRef === expectedSource,
      ontologyExact: JSON.stringify(actual) === JSON.stringify(expected),
      scopeInvariant: JSON.stringify(actual) === JSON.stringify(withHidden.answer(query)),
      lexicalMs,
      graphMs,
    };
  });
  const positives = results.filter((result) => result.expectedSource !== null);
  const negatives = results.filter((result) => result.expectedSource === null);
  return {
    graphBuildMs,
    totals: {
      lexicalPositiveTop1: positives.filter((result) => result.lexicalSourceMatches).length,
      ontologyPositiveTop1: positives.filter((result) => result.ontologySourceMatches).length,
      positiveCases: positives.length,
      lexicalReturnedDocumentOnNegative: negatives.filter((result) => result.lexicalSource).length,
      ontologyReturnedAssertionOnNegative: negatives.filter((result) => !result.ontologyExact)
        .length,
      negativeCases: negatives.length,
      exactAnswers: results.filter((result) => result.ontologyExact).length,
      unchangedWithHiddenFragments: results.filter((result) => result.scopeInvariant).length,
      totalCases: results.length,
    },
    results,
  };
}
