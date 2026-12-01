import { createHash, randomUUID } from 'node:crypto';
import type { ContextSecurityScope } from '@agent/core/context-security-scope';
import {
  openWorkLoopFeedbackOntology,
  workLoopFeedbackOntologyDefinitions,
  workLoopFeedbackOntologySubject,
  workLoopFeedbackOntologyVocabulary,
  type OntologyFragment,
  type WorkLoopFeedbackOntologyFact,
} from '@agent/core/knowledge';
import type { DotCharter } from '@agent/core/dot/dot-charter';
import { evaluateDueDotOutcomes, scheduleDotOutcomeChecks } from '@agent/core/dot/dot-outcomes';
import type { DotWorkResultRow } from '@agent/core/dot/dot-state-paths';
import {
  evaluateContinuousOperations,
  type ContinuousOperationsConfig,
} from '@agent/core/organization/continuous-operations-policy';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
import { storageFloorRelativePath } from '@agent/core/storage-layout';
import {
  evaluateWorkLoopFeedback,
  planMonthlyCloseReplay,
  remeasureWorkLoopFeedback,
  replayProcessReview,
  type ProcessReplayCase,
} from '@agent/core/workforce';
import { defineScript, isDirectScript } from '../lib/harness.js';

const report = 'evidence/reconciliation-report.md';
const basis = 'evidence/variance-basis.md';
const time = new Date('2026-11-30T09:00:00.000Z');
const tenant = 'close-feedback-pilot';
const organization = 'close-ops';
const dot = 'close-followup';
const metric = 'missing-variance-evidence';
const evidenceRef = 'event:monthly-close:november:review-return';
const evidenceRevision = createHash('sha256')
  .update('review returned for missing basis')
  .digest('hex');

const cases: ProcessReplayCase[] = [
  {
    caseId: 'nov-missing-basis',
    predecessorDone: true,
    evidence: new Set([report]),
    expectedReady: false,
    outcomeReason: 'Reviewer requested variance evidence',
  },
  {
    caseId: 'nov-complete',
    predecessorDone: true,
    evidence: new Set([report, basis]),
    expectedReady: true,
    outcomeReason: 'Reviewer accepted the ready case',
  },
];

const operations = {
  version: '1',
  loop_id: 'monthly-close-feedback',
  dot_id: dot,
  scope: { tier: 'confidential', tenant_slug: tenant, organization_id: organization },
  sources: [
    {
      source_id: 'close-metrics',
      path: 'active/shared/runtime/confidential/close-feedback-pilot/close-metrics.json',
      max_age_seconds: 60,
    },
  ],
  rules: [
    {
      rule_id: 'recover-variance-evidence',
      source_id: 'close-metrics',
      metric,
      operator: 'gt',
      threshold: 0,
      objective_ref: 'monthly-close',
      title: 'Request supporting variance evidence',
      objective: 'Collect the missing support for the current review',
      pipeline_ref: 'pipelines/document-review.json',
      requested_decision: 'approve',
    },
  ],
  enabled: true,
  max_proposals_per_run: 1,
  cooldown_seconds: 600,
} satisfies ContinuousOperationsConfig;

function snapshots(value: number, at: Date, ref: string) {
  return [
    {
      source_id: 'close-metrics',
      observations: [{ metric, value, observed_at: at.toISOString(), evidence_ref: ref }],
    },
  ];
}

async function simulateDotOutcome(actionId: string, tenantSlug: string) {
  const rootDir = pathResolver.sharedTmp('work-loop-feedback-dot-' + randomUUID());
  const scope = { tier: 'confidential', tenant_slug: tenantSlug } as const;
  const charter = {
    kind: 'dot-charter',
    dot_id: dot,
    version: '1.0.0',
    title: 'Monthly close follow-up',
    purpose: 'Synthetic outcome rehearsal',
    status: 'active',
    scope,
    goal: {
      statement: 'Reduce missing variance support',
      key_results: [
        {
          kr_id: 'variance-support',
          title: 'Missing variance support',
          metric: { source: 'org_metric', metric: 'open_incidents' },
          target: 0,
          direction: 'decrease',
          settle_minutes: 1,
        },
      ],
    },
    attention: { triggers: [{ kind: 'cron', cron: '0 9 * * *' }] },
    authority: { authority_role: 'infrastructure_sentinel' },
    notification: { deliver_to: { surface: 'surface', channel: 'inbox' }, delivery_mode: 'inbox' },
    runtime: { heartbeat_id: 'dot-close-feedback-rehearsal' },
  } satisfies DotCharter;
  const result: DotWorkResultRow = {
    dot_id: dot,
    work_item_id: 'wi-' + actionId,
    action_ref: actionId,
    mode: 'pipeline',
    status: 'done',
    summary: 'Synthetic evidence collection completed',
    started_at: time.toISOString(),
    completed_at: time.toISOString(),
    kr_snapshot: { 'variance-support': 1 },
  };
  const due = new Date(time.getTime() + 120_000);
  const deps = {
    rootDir,
    readResults: () => [result],
    expectedEffectOf: () => ({ kr_id: 'variance-support', direction: 'decrease' as const }),
    measureKrs: async () => ({ 'variance-support': 0 }),
  };
  try {
    const scheduled = scheduleDotOutcomeChecks(charter, { ...deps, now: () => time });
    const repeated = scheduleDotOutcomeChecks(charter, { ...deps, now: () => time });
    const early = await evaluateDueDotOutcomes(charter, { ...deps, now: () => time });
    const settled = await evaluateDueDotOutcomes(charter, { ...deps, now: () => due });
    return {
      scheduled: scheduled.length,
      duplicate: repeated.length,
      early: early.length,
      settled,
    };
  } finally {
    safeRmSync(rootDir, { recursive: true, force: true });
  }
}

export async function simulateWorkLoopFeedback(tenantSlug = tenant) {
  const current = planMonthlyCloseReplay();
  const candidate = planMonthlyCloseReplay([report, basis]);
  const baseline = await replayProcessReview(current, cases);
  const scopedOperations = {
    ...operations,
    scope: { ...operations.scope, tenant_slug: tenantSlug },
    sources: [
      {
        ...operations.sources[0]!,
        path: storageFloorRelativePath(
          'cache',
          { kind: 'tier', tier: 'confidential', tenant: tenantSlug },
          'continuous-operations',
          'organizations',
          organization,
          'close-metrics.json'
        ),
      },
    ],
  };
  const observation = {
    scope: scopedOperations.scope,
    runId: 'monthly-close:november',
    ruleRevision: baseline.revision,
    evidenceRef,
    evidenceRevision,
  };
  const input = {
    observation,
    operations: scopedOperations,
    snapshots: snapshots(1, time, `${evidenceRef}@${evidenceRevision}`),
    now: time,
    current,
    candidate,
    cases,
  };
  const evaluation = await evaluateWorkLoopFeedback(input);
  const repeated = await evaluateWorkLoopFeedback(input);
  const response = evaluation.currentResponses[0];
  if (!response) throw new Error('The synthetic observation did not produce a follow-up proposal');
  const outcome = await simulateDotOutcome(response.id, tenantSlug);
  const nextCases: ProcessReplayCase[] = [
    {
      caseId: 'dec-unresolved-fx-variance',
      predecessorDone: true,
      evidence: new Set([report]),
      expectedReady: false,
      outcomeReason: 'Currency variance awaits independent support',
    },
    {
      caseId: 'dec-supported-accrual',
      predecessorDone: true,
      evidence: new Set([report, basis]),
      expectedReady: true,
      outcomeReason: 'Independent accrual support verifies the difference',
    },
    {
      caseId: 'dec-reconciliation-open',
      predecessorDone: false,
      evidence: new Set([report, basis]),
      expectedReady: false,
      outcomeReason: 'Reconciliation remains open',
    },
  ];
  const nextObservation = {
    ...observation,
    runId: 'monthly-close:december',
    ruleRevision: evaluation.ruleChange.comparison.proposed.revision,
    evidenceRef: 'event:monthly-close:december:review-outcomes',
    evidenceRevision: createHash('sha256').update('december review outcomes').digest('hex'),
  };
  const after = await remeasureWorkLoopFeedback({
    observation: nextObservation,
    previous: observation,
    proposed: evaluation.ruleChange,
    application: {
      scope: observation.scope,
      proposalId: evaluation.ruleChange.id,
      ruleRevision: nextObservation.ruleRevision,
      approvalRef: 'fixture:review-approval',
      approvalEvidenceRevision: createHash('sha256')
        .update('fixture:approved:' + evaluation.ruleChange.id)
        .digest('hex'),
      approvedBy: 'fixture:finance-reviewer',
      applicationRef: 'fixture:december-catalog-readback',
      applicationEvidenceRevision: createHash('sha256')
        .update('fixture:applied:' + nextObservation.ruleRevision)
        .digest('hex'),
    },
    applied: candidate,
    cases: nextCases,
  });
  const nextTime = new Date('2026-12-31T09:00:00.000Z');
  const nextResponses = evaluateContinuousOperations(
    scopedOperations,
    snapshots(
      after.measurement.prematureStarts,
      nextTime,
      `${nextObservation.evidenceRef}@${nextObservation.evidenceRevision}`
    ),
    nextTime
  );
  return { evaluation, repeated, outcome, after, nextResponses };
}

type FeedbackRehearsal = Awaited<ReturnType<typeof simulateWorkLoopFeedback>>;

export function explainWorkLoopFeedback(
  simulation: FeedbackRehearsal,
  knowledge?: {
    usageReceiptId: string;
    documentRevision: string;
    documentRef: string;
    evidenceRef: string;
    evidenceRevision: string;
    resultId: string;
    scope: Pick<
      ContextSecurityScope,
      'tenant_slug' | 'organization_id' | 'mission_id' | 'project_id' | 'task_id'
    >;
  }
) {
  const { evaluation, after } = simulation;
  const tenantSlug = evaluation.observation.scope.tenant_slug;
  const scope: ContextSecurityScope = {
    tenant_slug: tenantSlug,
    organization_id: organization,
    mission_id: 'monthly-close-feedback',
    task_id: 'close-followup',
    read_tiers: ['public', 'confidential'],
    write_tier: 'confidential',
    purpose: 'work-loop-feedback',
  };
  const observation = evaluation.observation.runId;
  const vocabulary = workLoopFeedbackOntologyVocabulary(tenantSlug);
  const source = (id: string, ref = 'fixture:' + id): Omit<OntologyFragment, 'content'> => ({
    fragment_id: id,
    source_ref: ref,
    source_tier: 'confidential',
    tenant_slug: tenantSlug,
    organization_id: organization,
    mission_id: scope.mission_id,
  });
  const facts: WorkLoopFeedbackOntologyFact[] = [];
  const fragments: OntologyFragment[] = [
    ...workLoopFeedbackOntologyDefinitions(source('vocabulary')),
    {
      ...source('source-observation'),
      content: workLoopFeedbackOntologySubject(tenantSlug, observation),
    },
  ];
  function add(
    kind: WorkLoopFeedbackOntologyFact['kind'],
    recordRef: string,
    revision: string,
    evidenceSource: string,
    state: WorkLoopFeedbackOntologyFact['state'] = 'ratified'
  ) {
    const id = kind + ':' + recordRef;
    const object = { kind: 'record' as const, concept: vocabulary.objectConcepts[kind], recordRef };
    const basis = { id: 'proof:' + id, sourceRef: evidenceSource, revision };
    fragments.push(
      { ...source(id), content: object },
      { ...source(basis.id, evidenceSource), content: { kind: 'evidence', revision } }
    );
    facts.push({
      kind,
      state,
      observationRef: observation,
      object,
      basis,
      origin: source('assertion:' + id),
    });
  }
  for (const result of simulation.outcome.settled) {
    add(
      'currentResponse',
      result.work_item_id,
      evaluation.observation.evidenceRevision,
      evaluation.observation.evidenceRef
    );
  }
  add(
    'approval',
    after.application.approvalRef,
    after.application.approvalEvidenceRevision,
    after.application.approvalRef
  );
  add(
    'ruleRevision',
    after.application.ruleRevision,
    after.observation.evidenceRevision,
    after.observation.evidenceRef
  );
  add(
    'application',
    after.application.applicationRef,
    after.application.applicationEvidenceRevision,
    after.application.applicationRef
  );
  add(
    'ruleRevision',
    'unreviewed-alternative',
    evaluation.observation.evidenceRevision,
    evaluation.observation.evidenceRef,
    'candidate'
  );
  if (
    knowledge &&
    knowledge.scope.tenant_slug === tenantSlug &&
    knowledge.scope.organization_id === organization &&
    knowledge.scope.mission_id === scope.mission_id &&
    knowledge.scope.project_id === scope.project_id &&
    knowledge.scope.task_id === scope.task_id &&
    knowledge.resultId === after.observation.runId &&
    knowledge.evidenceRef === evaluation.observation.evidenceRef &&
    knowledge.evidenceRevision === evaluation.observation.evidenceRevision
  ) {
    const start = fragments.length;
    add(
      'knowledgeUsage',
      knowledge.usageReceiptId,
      knowledge.documentRevision,
      knowledge.documentRef
    );
    for (const fragment of fragments.slice(start)) {
      Object.assign(fragment, knowledge.scope);
    }
    Object.assign(facts.at(-1)!.origin, knowledge.scope);
  }

  return openWorkLoopFeedbackOntology(scope, observation, facts, fragments);
}

export const runWorkLoopFeedbackRehearsal = defineScript({
  name: 'eval:work-loop-feedback',
  flags: ['json'],
  async run({ json, print }) {
    const result = await simulateWorkLoopFeedback();
    const answers = explainWorkLoopFeedback(result);
    const { repeated, ...observed } = result;
    const replay = {
      currentResponseUnchanged:
        repeated.currentResponses[0]?.id === result.evaluation.currentResponses[0]?.id,
      ruleProposalUnchanged: repeated.ruleChange.id === result.evaluation.ruleChange.id,
    };
    print(
      json
        ? { scenario: 'synthetic', ...observed, replay, answers, knowledgeUsage: 'not_evaluated' }
        : renderWorkLoopFeedback(result, answers)
    );
  },
});

export function renderWorkLoopFeedback(
  result: FeedbackRehearsal,
  answers: ReturnType<typeof explainWorkLoopFeedback>
): string {
  const { evaluation, after, outcome } = result;
  const { baseline, proposed } = evaluation.ruleChange.comparison;
  const settled = outcome.settled[0];
  return [
    'Monthly close feedback rehearsal (synthetic approval, application and measurements)',
    `Observation: ${evaluation.observation.evidenceRef}`,
    `Current response: ${evaluation.currentResponses[0]?.candidate.proposal.title ?? 'none'} (approval required)`,
    `Dot result after settlement: ${settled?.verdict ?? 'unmeasured'} (${settled?.before ?? '?'} → ${settled?.after ?? '?'} missing evidence)`,
    `Rule candidate: ${evaluation.ruleChange.status.replaceAll('_', ' ')}; ${baseline.prematureStarts} → ${proposed.prematureStarts} premature starts across ${baseline.results.length} cases, ${proposed.unnecessaryHolds} unnecessary holds`,
    `Rehearsed decision: ${after.application.approvalRef} by ${after.application.approvedBy}; separate application: ${after.application.applicationRef}`,
    `Applied revision: ${after.application.ruleRevision}`,
    `Next run: ${after.measurement.prematureStarts} premature starts and ${after.measurement.unnecessaryHolds} unnecessary holds across ${after.measurement.results.length} new cases; ${result.nextResponses.length} follow-up proposals`,
    `Evidence lookup: ${answers.approval.length} approval and ${answers.application.length} application (see --json for source references)`,
    'Knowledge use: evaluated by pnpm exec vitest run scripts/eval/work-loop-feedback-knowledge.test.ts',
    'Next decision: review a real candidate in the catalog workflow before adoption.',
  ].join('\n');
}

if (
  isDirectScript(import.meta.url, 'work-loop-feedback.ts') ||
  isDirectScript(import.meta.url, 'work-loop-feedback.js')
) {
  void runWorkLoopFeedbackRehearsal();
}
