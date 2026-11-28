import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  loadExecutionFeedbackStore,
  resolveExecutionFeedbackPath,
} from '@agent/core/execution-feedback';
import { memoryPromotionQueuePath } from '@agent/core/memory-promotion-queue';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { createPipelineRunJournal } from '@agent/core/pipeline/pipeline-run-journal';
import { safeMkdir, safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import {
  handleImprovements,
  improvementsArgsFromArgv,
} from '../operator/operator-home-secondary-actions.js';
import { main as runPipeline } from '../run_pipeline.js';
import { evaluateTaskResult, publishTaskResultReceipt } from './task_result_feedback.js';

const identity = vi.hoisted(() => ({ owner: '', agent: false }));
vi.mock('@agent/core/governance/cli-operator-principal', () => ({
  detectCliAgentPrincipal: () => identity.agent,
  resolveCliOperatorIdentity: () => ({ principalId: identity.owner }),
}));

it('checks the owner journal, records feedback, and replaces a rating in the private store', async () => {
  const runId = randomUUID();
  const owner = `user:task-evaluation-${runId}`;
  const other = `user:other-${runId}`;
  const scope = { tier: 'personal', owner_nhi: owner, promotion_policy: 'same_scope' } as const;
  const journalScope = { tier: 'personal' } as const;
  const ownerArtifacts = physicalScopedPath('active/shared/artifacts', {
    tier: 'personal',
    scope_kind: 'system',
    nhi_id: owner,
  });
  const runDirectory = path.posix.join(ownerArtifacts, 'task-scenarios', runId);
  const artifact = path.posix.join(runDirectory, 'reply-draft.md');
  const scenario = 'sales-inbound-response';
  let journalPath: string | undefined;
  identity.owner = owner;
  vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
  vi.stubEnv('KYBERION_NHI_ID', owner);
  try {
    safeMkdir(runDirectory, { recursive: true });
    safeWriteFile(artifact, '# Fixture draft');
    const result = publishTaskResultReceipt({
      owner,
      scenarioId: scenario,
      runId,
      runDirectory,
      artifactPaths: [artifact],
    });
    expect(result.feedback_actions?.helpful).toContain(runId);
    await expect(evaluateTaskResult(scenario, runId, 'helpful')).rejects.toThrow(
      'Completed result not found'
    );

    const journal = createPipelineRunJournal(
      runId,
      {
        pipeline_id: scenario,
        input_path: 'knowledge/product/pipeline-templates/sales-inbound-response.json',
        step_ids: [],
      },
      undefined,
      journalScope
    );
    journalPath = journal.path;
    await expect(evaluateTaskResult(scenario, runId, 'helpful')).rejects.toThrow(
      'Completed result not found'
    );
    journal.append('run_finished', { status: 'succeeded' });

    await evaluateTaskResult(scenario, runId);
    expect(loadExecutionFeedbackStore(scope).entries).toHaveLength(0);
    vi.stubEnv('KYBERION_NHI_ID', other);
    await expect(evaluateTaskResult(scenario, runId, 'helpful')).rejects.toThrow(
      'verified local operator'
    );
    vi.stubEnv('KYBERION_NHI_ID', owner);
    identity.agent = true;
    await expect(evaluateTaskResult(scenario, runId, 'helpful')).rejects.toThrow(
      'verified local operator'
    );
    identity.agent = false;
    await expect(evaluateTaskResult('other-scenario', runId, 'helpful')).rejects.toThrow(
      'Completed result not found'
    );

    const first = await evaluateTaskResult(scenario, runId, 'missed');
    expect(first.feedback?.receipt).toMatchObject({ subject_ref: runId, outcome: 'dissatisfied' });
    const reviewArgv = first.feedback?.review_argv;
    expect(reviewArgv?.at(-1)).toBe('--personal');
    const review = reviewArgv?.[4];
    expect(review).toBeTruthy();
    const output = vi.fn();
    handleImprovements(
      () => '',
      improvementsArgsFromArgv({ review, personal: true, json: true }),
      output
    );
    expect(JSON.parse(output.mock.calls[0][0]).scope_disposition).toBe('canonical');
    identity.agent = true;
    expect(() => handleImprovements(() => '', { review, personal: true })).toThrow(
      'verified local operator identity'
    );
    identity.agent = false;
    await evaluateTaskResult(scenario, runId, 'helpful');
    expect(loadExecutionFeedbackStore(scope).entries).toMatchObject([
      { scenario_id: `task-scenario:${scenario}`, correlation_id: runId, outcome: 'satisfied' },
    ]);
    expect(loadExecutionFeedbackStore({ ...scope, owner_nhi: other }).entries).toHaveLength(0);
  } finally {
    if (journalPath) safeRmSync(journalPath, { force: true });
    safeRmSync(ownerArtifacts, { recursive: true, force: true });
    safeRmSync(path.dirname(resolveExecutionFeedbackPath(scope)), { recursive: true, force: true });
    safeRmSync(memoryPromotionQueuePath(scope), { force: true });
    vi.unstubAllEnvs();
  }
});

it('opens and rates a completed personal Pipeline using its actual journal and feedback store', async () => {
  const runId = randomUUID();
  const owner = `user:pipeline-evaluation-${runId}`;
  const other = `user:other-pipeline-${runId}`;
  const scope = { tier: 'personal', owner_nhi: owner, promotion_policy: 'same_scope' } as const;
  identity.owner = owner;
  vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
  vi.stubEnv('KYBERION_TIER', 'personal');
  vi.stubEnv('KYBERION_NHI_ID', owner);
  let journalPath: string | undefined;
  try {
    const journal = createPipelineRunJournal(
      runId,
      { pipeline_id: 'personal-report', input_path: 'pipelines/baseline-check.json', step_ids: [] },
      undefined,
      { tier: 'personal' }
    );
    journalPath = journal.path;
    const output = vi.fn();
    const args = ['--result', runId];
    await runPipeline(args, output);
    expect(output.mock.lastCall?.[0]).toMatchObject({
      status: 'running',
      evaluation_eligibility: 'run_pending',
    });
    journal.append('run_finished', { status: 'succeeded' });
    await runPipeline([...args, '--outcome', 'missed'], output);
    expect(output.mock.lastCall?.[0].feedback.review_argv.at(-1)).toBe('--personal');
    await runPipeline([...args, '--outcome', 'helpful'], output);
    expect(loadExecutionFeedbackStore(scope).entries).toMatchObject([
      { scenario_id: 'pipeline:personal-report', correlation_id: runId, outcome: 'satisfied' },
    ]);
    identity.owner = other;
    vi.stubEnv('KYBERION_NHI_ID', other);
    await expect(runPipeline([...args, '--outcome', 'missed'], vi.fn())).rejects.toThrow(
      'Run not found in the selected scope'
    );
    expect(loadExecutionFeedbackStore({ ...scope, owner_nhi: other }).entries).toHaveLength(0);
    vi.stubEnv('KYBERION_NHI_ID', owner);
  } finally {
    if (journalPath) safeRmSync(journalPath, { force: true });
    safeRmSync(path.dirname(resolveExecutionFeedbackPath(scope)), { recursive: true, force: true });
    safeRmSync(memoryPromotionQueuePath(scope), { force: true });
    identity.owner = '';
    vi.unstubAllEnvs();
  }
});
