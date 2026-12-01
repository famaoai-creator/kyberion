import { deepStrictEqual, match } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { withExecutionContext } from '@agent/core/authority';
import { appendDecisions, readLedger, type DecisionAppendInput } from '@agent/core/decision-ledger';
import { computeApprovalPresentedDigest } from '@agent/core/governance/approval-presentation';
import type { ApprovalRequestRecord } from '@agent/core/governance/approval-store';
import {
  KnowledgeHintIndex,
  openDecisionKnowledge,
  ontologyConcepts,
  queryKnowledge,
  type DecisionKnowledgeFragment,
  type DecisionKnowledgeQuery,
} from '@agent/core/knowledge';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
import { pilotScope } from './procurement.js';

const tenant = pilotScope.tenant_slug!;
const now = '2026-11-30T12:00:00.000Z';
const source = (slug: string) => 'confidential/' + tenant + '/fixtures/' + slug + '.md';
const evidenceBasis = (slug: string) => [{ ref: source(slug), version: '1' }];

function decision(key: string, title: string, basis: string): DecisionAppendInput {
  return {
    item: 'service-a',
    key,
    value: title,
    state: 'decided',
    level: 'product-fixed',
    origin: 'console',
    basis: evidenceBasis(basis),
    decided_by: { kind: 'human', id: 'user:owner' },
    decided_at: now,
  };
}

function fragment(
  sourceRef: string,
  content: DecisionKnowledgeFragment['content'],
  overrides: Partial<DecisionKnowledgeFragment> = {}
): DecisionKnowledgeFragment {
  return {
    fragment_id: sourceRef,
    source_ref: sourceRef,
    source_tier: 'confidential',
    tenant_slug: tenant,
    organization_id: pilotScope.organization_id,
    content,
    ...overrides,
  };
}

function approval(id: string, status: ApprovalRequestRecord['status']): ApprovalRequestRecord {
  const record: ApprovalRequestRecord = {
    id,
    title: 'External release ' + id,
    summary: 'Publish exact reviewed release',
    status,
    requestedAt: now,
    requestedBy: 'user:requester',
    decidedBy: 'user:approver',
    decidedAt: now,
    decidedByType: 'human',
    authenticated: true,
    kind: 'mission_gate',
    storageChannel: 'fixture',
    channel: 'fixture',
    threadTs: id,
    correlationId: id,
    scope: {
      tier: 'confidential',
      tenant_slug: tenant,
      organization_id: pilotScope.organization_id,
      scope_kind: 'tenant',
    },
  };
  return { ...record, verifiedPresentedDigest: computeApprovalPresentedDigest(record) };
}

function measureLookup<T>(lookup: () => T): { result: T; medianMs: number } {
  const result = lookup();
  const durations = Array.from({ length: 5 }, () => {
    const started = performance.now();
    lookup();
    return performance.now() - started;
  });
  durations.sort((a, b) => a - b);
  return { result, medianMs: durations[2] };
}

export function measureDecisionKnowledge() {
  const dir = pathResolver.sharedTmp('decision-knowledge-' + randomUUID());
  try {
    const location = { dir };
    const caseId = 'service-delivery';
    const initial = appendDecisions(
      location,
      [
        decision('release.channel', 'beta', 'launch-v1'),
        decision('operation.latency', 'p95 500ms', 'slo'),
        { ...decision('access.mode', 'request-only', 'draft'), state: 'proposed' },
        decision('budget.limit', 'JPY 20,000', 'restricted-budget'),
      ],
      { caseId }
    );
    const change = appendDecisions(
      location,
      [
        {
          ...decision('release.channel', 'stable', 'launch-v2'),
          supersedes: initial.appended[0].id,
        },
      ],
      { caseId }
    );
    const records = readLedger(location);
    const approved = approval('allow-release', 'approved');
    const rejected = approval('deny-export', 'rejected');
    const pending = approval('pending-retry', 'pending');
    const revoked: ApprovalRequestRecord = {
      ...approval('revoked-release', 'approved'),
      revocation: { revokedBy: 'user:owner', revokedAt: now },
    };
    const failedRequest = {
      ...approval('failed-release', 'failed'),
      kind: 'secret_mutation' as const,
      applyResult: { result: 'failed' as const },
    };
    const failed = {
      ...failedRequest,
      verifiedPresentedDigest: computeApprovalPresentedDigest(failedRequest),
    };
    const drifted = { ...approval('changed-release', 'approved'), title: 'Changed after approval' };
    const restricted = {
      ...approval('other-project', 'approved'),
      scope: {
        ...approved.scope!,
        project_id: 'private-project',
      },
    };

    const approvals = [approved, rejected, pending, drifted, revoked, failed, restricted];
    const fragments: DecisionKnowledgeFragment[] = [
      ...records.map((record) => fragment(source(record.id), { kind: 'decision', record })),
      ...['launch-v1', 'launch-v2', 'slo', 'draft'].map((name) =>
        fragment(source(name), { kind: 'evidence', version: '1' })
      ),
      ...approvals.map((record) =>
        fragment(source(record.id), { kind: 'approval-record', record })
      ),
    ];
    const probe = openDecisionKnowledge(pilotScope, fragments);
    const withHidden = openDecisionKnowledge(pilotScope, [
      ...fragments,
      fragment(
        source('restricted-budget'),
        { kind: 'evidence', version: '1' },
        {
          organization_id: 'private-org',
        }
      ),
      fragment(
        source(approved.id),
        { kind: 'approval-record', record: approved },
        {
          tenant_slug: 'neighbor-pilot',
        }
      ),
      fragment(source(approved.id), {
        kind: 'approval-record',
        record: { ...approved, scope: restricted.scope },
      }),
      fragment(
        source('launch-v2'),
        { kind: 'evidence', version: '2' },
        {
          source_tier: 'personal',
        }
      ),
    ]);

    const questions: Array<{
      question: string;
      query: DecisionKnowledgeQuery;
      id?: string;
      state?: string;
      value?: unknown;
      evidence?: string;
      effectResult?: 'failed';
    }> = [
      {
        question: 'service release channel current',
        query: { kind: 'current', caseId, item: 'service-a', key: 'release.channel' },
        id: change.appended[0].id,
        state: 'current',
        value: 'stable',
        evidence: 'launch-v2',
      },
      {
        question: 'service release channel history ' + initial.appended[0].id,
        query: { kind: 'history', caseId, decisionId: initial.appended[0].id },
        id: initial.appended[0].id,
        state: 'superseded',
        value: 'beta',
        evidence: 'launch-v1',
      },
      {
        question: 'operation latency current',
        query: { kind: 'current', caseId, item: 'service-a', key: 'operation.latency' },
        id: initial.appended[1].id,
        state: 'current',
        value: 'p95 500ms',
        evidence: 'slo',
      },
      {
        question: 'access mode current',
        query: { kind: 'current', caseId, item: 'service-a', key: 'access.mode' },
      },
      {
        question: 'budget limit current',
        query: { kind: 'current', caseId, item: 'service-a', key: 'budget.limit' },
      },
      ...approvals.map((record) => ({
        question: record.title,
        query: { kind: 'approval-record' as const, approvalId: record.id },
        ...([approved, rejected, revoked, failed].includes(record)
          ? {
              id: record.id,
              state: record.revocation
                ? 'revoked'
                : record.status === 'failed'
                  ? 'approved'
                  : record.status,
              ...(record === failed ? { effectResult: 'failed' as const } : {}),
              value: record.title,
            }
          : {}),
      })),
    ];

    const index = new KnowledgeHintIndex([
      ...records.map((record) => ({
        topic: 'service ' + record.key.replace('.', ' ') + ' ' + record.id,
        hint: String(record.value),
        source: source(record.id),
        confidence: 1,
      })),
      ...approvals
        .filter((record) => record !== restricted)
        .map((record) => ({
          topic: record.title,
          hint: record.summary,
          source: source(record.id),
          confidence: 1,
        })),
    ]);
    const results = withExecutionContext(
      'knowledge_steward',
      () =>
        questions.map((cq) => {
          const structured = measureLookup(() => probe.answer(cq.query));
          const answer = structured.result;
          const baseline = measureLookup(
            () =>
              queryKnowledge(index, cq.question, {
                scopeContext: { tier: 'confidential', tenant_slug: tenant },
                maxResults: 1,
              })[0]?.source ?? null
          );
          const lexical = baseline.result;
          deepStrictEqual(withHidden.answer(cq.query), answer);
          deepStrictEqual(answer?.id, cq.id);
          deepStrictEqual(answer?.state, cq.state);
          deepStrictEqual(answer?.value, cq.value);
          deepStrictEqual(answer?.effectResult, cq.effectResult);
          if (cq.id && answer) {
            deepStrictEqual(
              answer.concept,
              cq.query.kind === 'approval-record'
                ? ontologyConcepts.approvalRequest
                : ontologyConcepts.decisionRecord
            );
            deepStrictEqual(answer.sourceRef, source(cq.id));
            deepStrictEqual(answer.decidedAt, now);
            deepStrictEqual(
              answer.decidedBy,
              cq.query.kind === 'approval-record' ? 'user:approver' : 'user:owner'
            );
            if (cq.query.kind === 'approval-record') {
              deepStrictEqual(answer.evidence, []);
              deepStrictEqual(
                answer.version,
                approvals.find(({ id }) => id === cq.id)?.verifiedPresentedDigest
              );
            } else {
              match(answer.version, /^[a-f0-9]{64}$/);
            }
          }
          if (cq.evidence)
            deepStrictEqual(
              answer?.evidence,
              evidenceBasis(cq.evidence).map(({ ref, version }) => ({ sourceRef: ref, version }))
            );
          return {
            question: cq.question,
            expected: cq.id ? source(cq.id) : null,
            lexical,
            answer: answer ?? null,
            medianMs: { structured: structured.medianMs, lexical: baseline.medianMs },
          };
        }),
      'ecosystem_architect',
      tenant
    );
    return {
      corpus: 'synthetic' as const,
      timing: { kind: 'lookup-only' as const, warmups: 1, samplesPerQuestion: 5 },
      totals: {
        questions: results.length,
        exact: results.length,
        unchangedWithHiddenFragments: results.length,
        positive: results.filter((row) => row.expected).length,
        lexicalPositiveTop1: results.filter((row) => row.expected && row.expected === row.lexical)
          .length,
        lexicalDocumentsOnNoAnswer: results.filter((row) => !row.expected && row.lexical).length,
      },
      results,
    };
  } finally {
    safeRmSync(dir, { recursive: true, force: true });
  }
}
