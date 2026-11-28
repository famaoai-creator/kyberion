import * as path from 'node:path';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { currentScope } from '@agent/core/scope-context';
import { loadPipelineRunJournal } from '@agent/core/pipeline/pipeline-run-journal';
import { pathResolver } from '@agent/core/path-resolver';
import {
  safeLstat,
  safePublishExclusiveFileSync,
  safeReadFileSnapshot,
} from '@agent/core/secure-io';
import { parseSafeJsonObjectInput } from '../lib/json-input.js';
import { verifiedPersonalFeedbackScope } from '../lib/personal-feedback-scope.js';
import { loadTaskScenario, PRODUCT_TASK_SCENARIO_DIR } from '../lib/task-scenario.js';

type Outcome = 'helpful' | 'missed';

function receiptPath(owner: string, runId: string): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(runId))
    throw new Error('[TASK_RESULT] Supply the run ID from the completion receipt');
  return pathResolver.rootResolve(
    physicalScopedPath(
      'active/shared/artifacts',
      { tier: 'personal', scope_kind: 'system', nhi_id: owner },
      'task-scenarios',
      runId,
      '.task-result.json'
    )
  );
}

function feedbackActions(scenarioId: string, runId: string) {
  const argv = ['pnpm', 'task:run', scenarioId, '--result', runId, '--outcome'];
  return { helpful: [...argv, 'helpful'], missed: [...argv, 'missed'] };
}

export function publishTaskResultReceipt(input: {
  owner: string;
  scenarioId: string;
  runId: string;
  runDirectory: string;
  artifactPaths: readonly string[];
}) {
  if (verifiedPersonalFeedbackScope()?.owner_nhi !== input.owner) return {};
  const receipt = receiptPath(input.owner, input.runId);
  if (path.dirname(receipt) !== pathResolver.rootResolve(input.runDirectory))
    throw new Error('[TASK_RESULT] Completion receipt must match its output directory');
  if (
    !input.artifactPaths.every((artifactPath) => {
      try {
        const resolved = pathResolver.rootResolve(artifactPath);
        return path.dirname(resolved) === path.dirname(receipt) && safeLstat(resolved).isFile();
      } catch {
        return false;
      }
    })
  )
    return {};
  safePublishExclusiveFileSync(
    receipt,
    JSON.stringify({
      version: 1,
      owner: input.owner,
      scenario_id: input.scenarioId,
      run_id: input.runId,
    })
  );
  return { feedback_actions: feedbackActions(input.scenarioId, input.runId) };
}

export async function evaluateTaskResult(scenarioId: string, runId: string, outcome?: Outcome) {
  const scope = verifiedPersonalFeedbackScope();
  if (!scope) throw new Error('[TASK_RESULT] Select your verified local operator identity');
  const owner = scope.owner_nhi;
  const missing = new Error('[TASK_RESULT] Completed result not found for this owner and scenario');
  let receipt: Record<string, unknown>;
  try {
    receipt = parseSafeJsonObjectInput(
      safeReadFileSnapshot(receiptPath(owner, runId), 4096).toString('utf8'),
      'TaskScenario completion receipt'
    );
  } catch {
    throw missing;
  }
  if (
    receipt.version !== 1 ||
    receipt.owner !== owner ||
    receipt.scenario_id !== scenarioId ||
    receipt.run_id !== runId
  )
    throw missing;
  try {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(scenarioId)) throw missing;
    const scenario = loadTaskScenario(path.join(PRODUCT_TASK_SCENARIO_DIR, scenarioId + '.json'));
    const tenantSlug = currentScope().tenant_slug;
    const journal = loadPipelineRunJournal(runId, undefined, { tier: 'personal', tenantSlug });
    if (
      journal.finished?.status !== 'succeeded' ||
      journal.started?.execution_authority?.nhi_id !== owner ||
      journal.started?.input_path !== scenario.repeat_run.pipeline_template
    )
      throw missing;
  } catch {
    throw missing;
  }
  const feedback = outcome
    ? (await import('@agent/core/execution-feedback')).submitExecutionFeedback(
        {
          scenario_id: `task-scenario:${scenarioId}`,
          intent_id: 'task-scenario-result',
          correlation_id: runId,
          scope,
          surface: 'terminal',
          source: 'operator',
          outcome: outcome === 'helpful' ? 'satisfied' : 'dissatisfied',
        },
        { replaceCorrelated: true }
      )
    : undefined;
  return {
    scenarioId,
    run_id: runId,
    feedback_actions: feedbackActions(scenarioId, runId),
    ...(feedback
      ? {
          feedback: {
            ...feedback,
            ...(feedback.review_argv
              ? { review_argv: [...feedback.review_argv, '--personal'] }
              : {}),
          },
        }
      : {}),
  };
}
