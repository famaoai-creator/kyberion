import { ontologyConcepts, type ConceptRef } from './domain-ontology.js';
import type { DecisionRecord } from '../decision-ledger/model.js';
import { computeApprovalPresentedDigest } from '../governance/approval-presentation.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import {
  evaluateContextFragment,
  type ContextSecurityScope,
  type GovernedContextFragment,
} from '../governance/context-security-scope.js';
import { judgmentDecisionVersionHash } from '../organization/judgment-precedents.js';

export type DecisionKnowledgeEntry =
  | { kind: 'decision'; record: DecisionRecord }
  | { kind: 'approval-record'; record: ApprovalRequestRecord }
  | { kind: 'evidence'; version: string };

export type DecisionKnowledgeFragment = GovernedContextFragment<DecisionKnowledgeEntry>;

export type DecisionKnowledgeQuery =
  | { kind: 'current'; caseId: string; item: string; key: string }
  | { kind: 'history'; caseId: string; decisionId: string }
  | { kind: 'approval-record'; approvalId: string };

export interface DecisionKnowledgeAnswer {
  id: string;
  concept: ConceptRef;
  sourceRef: string;
  version: string;
  state: 'current' | 'superseded' | 'approved' | 'rejected' | 'revoked';
  decidedBy: string;
  decidedAt: string;
  value: unknown;
  effectResult?: NonNullable<ApprovalRequestRecord['applyResult']>['result'];
  evidence: Array<{ sourceRef: string; version: string }>;
}

/** Request-local read model over authenticated, owner-produced fragments. */
export function openDecisionKnowledge(
  scope: ContextSecurityScope,
  fragments: readonly DecisionKnowledgeFragment[]
) {
  const visible = fragments
    .filter(
      (fragment) =>
        fragment.source_tier === 'confidential' &&
        fragment.tenant_slug === scope.tenant_slug &&
        evaluateContextFragment(scope, fragment) === null &&
        (fragment.content.kind !== 'approval-record' ||
          visibleApproval(scope, fragment.content.record, fragment.source_ref))
    )
    .map((fragment) => structuredClone(fragment));
  const evidence = new Map<string, Set<string>>();
  for (const fragment of visible) {
    if (fragment.content.kind !== 'evidence') continue;
    const versions = evidence.get(fragment.source_ref) ?? new Set();
    versions.add(fragment.content.version);
    evidence.set(fragment.source_ref, versions);
  }

  return {
    answer(query: DecisionKnowledgeQuery): DecisionKnowledgeAnswer | undefined {
      if (query.kind === 'approval-record') {
        const approvals = visible.filter(
          (fragment) =>
            fragment.content.kind === 'approval-record' &&
            fragment.content.record.id === query.approvalId
        );
        if (approvals.length !== 1) return undefined;
        const { content, source_ref } = approvals[0];
        if (content.kind !== 'approval-record') return undefined;
        const { record } = content;
        if (
          !record.decidedBy ||
          !record.decidedAt ||
          record.verifiedPresentedDigest !== computeApprovalPresentedDigest(record)
        )
          return undefined;
        const state = record.revocation
          ? 'revoked'
          : record.status === 'applied' ||
              record.status === 'failed' ||
              record.status === 'approved'
            ? 'approved'
            : record.status === 'rejected'
              ? 'rejected'
              : undefined;
        return (
          state && {
            id: record.id,
            concept: { ...ontologyConcepts.approvalRequest },
            sourceRef: source_ref,
            version: record.verifiedPresentedDigest,
            state,
            decidedBy: record.decidedBy,
            decidedAt: record.decidedAt,
            value: record.title,
            evidence: [],
            ...(record.applyResult?.result ? { effectResult: record.applyResult.result } : {}),
          }
        );
      }

      const matches = visible.filter(({ content }) => {
        if (content.kind !== 'decision' || content.record.case_id !== query.caseId) return false;
        const { record } = content;
        return query.kind === 'history'
          ? record.id === query.decisionId
          : record.status === 'active' && record.item === query.item && record.key === query.key;
      });
      if (matches.length !== 1) return undefined;
      const { content, source_ref } = matches[0];
      if (content.kind !== 'decision') return undefined;
      const { record } = content;
      if (
        record.state !== 'decided' ||
        record.decided_by?.kind !== 'human' ||
        !record.decided_by.id ||
        !record.decided_at ||
        !record.basis.length ||
        !record.basis.every(({ ref, version }) => version && evidence.get(ref)?.has(version))
      )
        return undefined;
      return {
        id: record.id,
        concept: { ...ontologyConcepts.decisionRecord },
        sourceRef: source_ref,
        version: judgmentDecisionVersionHash(record),
        state: record.status === 'active' ? 'current' : 'superseded',
        decidedBy: record.decided_by.id,
        decidedAt: record.decided_at,
        value: structuredClone(record.value),
        evidence: record.basis.map(({ ref, version }) => ({ sourceRef: ref, version: version! })),
      };
    },
  };
}

function visibleApproval(
  scope: ContextSecurityScope,
  record: ApprovalRequestRecord,
  sourceRef: string
): boolean {
  const binding = record.scope;
  return (
    binding?.tier === 'confidential' &&
    binding.tenant_slug === scope.tenant_slug &&
    evaluateContextFragment(scope, {
      fragment_id: record.id,
      source_ref: sourceRef,
      source_tier: binding.tier,
      tenant_slug: binding.tenant_slug,
      organization_id: binding.organization_id,
      project_id: binding.project_id,
      mission_id: binding.mission_id,
      task_id: binding.task_id,
      session_id: binding.session_id,
      content: null,
    }) === null
  );
}
