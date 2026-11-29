/**
 * summarize_task_model_routing.ts — thin CLI shell (LE-03).
 *
 * The aggregation logic lives in @agent/core report-ops and is exposed
 * in-process as the `system:summarize_task_model_routing` op. This shell
 * remains for direct CLI use (`--task-events/--supervisor-events/--output/--json`).
 */

import { parseArgs } from 'node:util';
import { OwnerScopeError } from '@agent/core/owner-scope';
import {
  buildTaskRoutingSamples,
  runTaskModelRoutingSummary,
  summarizeTaskRouting,
  writeTaskRoutingSummary,
  type TaskRoutingSample,
  type TaskRoutingSummaryRow,
  type TaskModelRoutingSummaryResult,
} from '@agent/core/report-ops';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

export {
  buildTaskRoutingSamples,
  summarizeTaskRouting,
  writeTaskRoutingSummary,
  type TaskRoutingSample,
  type TaskRoutingSummaryRow,
};

export const TASK_MODEL_ROUTING_USAGE = [
  'Usage: pnpm kyberion reasoning stats [--mission-id <id>] [--json] [--output <path>]',
  'Show routed attempts visible in the active scope. Select a mission to include the role-quality history used by its router.',
  'Use --task-events <path> or --supervisor-events <path> for diagnostics on a matching tier and tenant storage floor. Select a mission for its managed streams.',
  'Use --json for individual attempts, attempt IDs, configured and provider-reported models, and metric coverage.',
].join('\n');

type Report = TaskModelRoutingSummaryResult;
function formatReport(report: Report): string {
  const { scope, rows, quality } = report;
  const scopeLabel = [
    `Scope ${scope.tier}/${scope.tenant_slug ?? 'shared'}`,
    scope.organization_id && `organization ${scope.organization_id}`,
    scope.project_id && `project ${scope.project_id}`,
    scope.mission_id && `mission ${scope.mission_id}`,
    scope.task_id && `task ${scope.task_id}`,
    scope.session_id && `session ${scope.session_id}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [scopeLabel];
  if (!rows.length)
    lines.push(
      'No routed task attempts or issue records are visible in this scope. Check the displayed scope and mission ID.'
    );
  for (const row of rows) {
    const known = row.observed_models;
    const open = row.attempts - row.completed - row.failed;
    const average = (mean: number | null, n: number) =>
      mean === null ? 'unknown (n=0)' : `${mean} (n=${n})`;
    lines.push(
      '',
      `${row.team_role} / ${row.planned_tier} — ${row.attempts} attempts (${row.completed} completed, ${row.failed} failed, ${open} open), ${row.issued_only} issue-only`,
      `  Planned models: ${row.planned_models.join(', ') || 'unknown'}`,
      `  Provider-reported models: ${row.actual_models.join(', ') || 'unknown'} · identified on ${known}/${row.attempts} attempts`,
      `  Mean duration (ms): ${average(row.avg_duration_ms, row.measurement_counts.duration_ms)} · Mean rework: ${average(row.avg_rework_count, row.attempts)}`,
      `  Mean tokens: input ${average(row.avg_input_tokens, row.measurement_counts.input_tokens)}, output ${average(row.avg_output_tokens, row.measurement_counts.output_tokens)}, total ${average(row.avg_total_tokens, row.measurement_counts.total_tokens)} · estimated on ${row.estimated_usage_samples} attempts`
    );
  }
  if (report.quality_unavailable_reason === 'session_lineage_unavailable') {
    lines.push(
      '',
      'Role quality is unavailable for this session because the recorded outcomes and ratings have no session ID.'
    );
  } else if (!quality) {
    lines.push('', 'For role-quality scores, run pnpm kyberion reasoning stats --mission-id <id>.');
  } else {
    const entries = Object.entries(quality.by_model_role);
    const historyLabel =
      quality.history_scope === 'task'
        ? `mission ${quality.mission_id} · task ${quality.task_id}`
        : quality.history_scope === 'mission'
          ? `mission ${quality.mission_id}`
          : `all history in ${quality.tier}/${quality.tenant_slug ?? 'shared'}`;
    lines.push(
      '',
      `Role quality — ${historyLabel} · comparison needs ${quality.minimum_samples} observations per model and role`
    );
    if (!entries.length) lines.push('No outcomes or ratings recorded in this history.');
    for (const [pair, bucket] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      const total = bucket.samples + bucket.feedback_samples;
      const threshold = bucket.enough_evidence
        ? 'sample threshold met'
        : `${quality.minimum_samples - total} more needed for comparison`;
      const rating = bucket.feedback_samples
        ? `${bucket.average_rating.toFixed(2)}/5 from ${bucket.feedback_samples} ${bucket.feedback_samples === 1 ? 'rating' : 'ratings'}`
        : 'no ratings';
      lines.push(
        `  ${pair} · ${bucket.samples} outcomes (${bucket.success} done, ${bucket.review} review, ${bucket.blocked} blocked) · ${rating} · quality ${bucket.quality_score.toFixed(2)} · ${threshold}`
      );
    }
    if (entries.length)
      lines.push('Selection also checks the allowed models and the required score improvement.');
    else
      lines.push(
        `To rate a result: pnpm kyberion model feedback --mission-id ${quality.mission_id} --model-id <provider-reported-model> --team-role <role> --rating <1-5>`
      );
  }
  return lines.join('\n');
}

export function main(argv: string[] = []): { output?: unknown; help?: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'mission-id': { type: 'string' },
        'task-events': { type: 'string' },
        'supervisor-events': { type: 'string' },
        output: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'string' && !value.trim()) throw Error(`--${key} requires a value`);
    }
  } catch (error) {
    throw new ScriptExitError(2, (error as Error).message, false, undefined, {
      code: 'INVALID_ARGUMENT',
      category: 'invalid_input',
      retryable: false,
      next_action: 'Run pnpm kyberion reasoning stats --help for the supported options.',
    });
  }
  if (values.help) return { help: TASK_MODEL_ROUTING_USAGE };
  let report: Report;
  try {
    report = runTaskModelRoutingSummary({
      mission_id: values['mission-id'],
      task_events_path: values['task-events'],
      supervisor_events_path: values['supervisor-events'],
      output_path: values.output,
    });
  } catch (error) {
    if (error instanceof OwnerScopeError)
      throw new ScriptExitError(2, error.message, false, undefined, {
        code: error.code,
        category:
          error.code === 'OWNER_NOT_FOUND'
            ? 'not_found'
            : error.code === 'SCOPE_CONTRADICTS_OWNER'
              ? 'permission_denied'
              : 'invalid_input',
        retryable: false,
        next_action: error.remedy,
      });
    if (
      error instanceof Error &&
      error.message.startsWith('[REPORT_OPS_RESOURCE] requested event stream was not found')
    )
      throw new ScriptExitError(2, error.message, false, undefined, {
        code: 'EVENT_STREAM_NOT_FOUND',
        category: 'not_found',
        retryable: false,
        next_action:
          'Check the diagnostic file path or omit the override to read the managed event streams.',
      });
    if (
      error instanceof Error &&
      (error.message.startsWith('[MODEL_PERFORMANCE_SCOPE]') ||
        error.message.startsWith('[SCOPE_CONTEXT_INVALID]'))
    )
      throw new ScriptExitError(1, error.message, false, undefined, {
        code: 'MODEL_PERFORMANCE_SCOPE',
        category: 'permission_denied',
        retryable: false,
        next_action:
          'Check pnpm scope and use the managed streams and output location for the selected mission.',
      });
    throw error;
  }
  if (report.output_path)
    return {
      output: values.json
        ? { output_path: report.output_path, scope: report.scope }
        : `Task model routing summary written to ${report.output_path}`,
    };
  return { output: values.json ? report : formatReport(report) };
}

export const runSummarizeTaskModelRouting = defineScript({
  name: 'reasoning stats',
  flags: ['json'],
  run: ({ argv, json, print }) => {
    const result = main(argv);
    if (result.help) print(json ? result : result.help);
    else if (result.output !== undefined) print(result.output);
    return result;
  },
});

if (
  isDirectScript(import.meta.url, 'summarize_task_model_routing.ts') ||
  isDirectScript(import.meta.url, 'summarize_task_model_routing.js')
)
  void runSummarizeTaskModelRouting();
