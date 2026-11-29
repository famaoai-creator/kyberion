import { resolveRole, withExecutionContext } from '@agent/core/authority';
import { parseArgs } from 'node:util';
import {
  ModelRoleFeedbackValidationError,
  activeModelPerformanceScope,
  prepareModelRoleFeedback,
  recordModelRoleFeedback,
  resolveModelReportMissionOwner,
  resolveObservedModelId,
} from '@agent/core/reasoning/model-performance-index';
import { OwnerScopeError, SHARED_TENANT } from '@agent/core/owner-scope';
import { defineScript, isDirectScript, ScriptExitError } from './lib/harness.js';

const USAGE = [
  'Usage: pnpm kyberion model feedback --model-id <id> --team-role <role> --rating <1-5> [--mission-id <id>] [--task-id <id>] [--comment <text>] [--source user|operator] [--dry-run] [--json]',
  'Rate a provider-reported model on work performed in the active scope. Use an integer from 1 (lowest) to 5 (highest).',
  '--dry-run previews the rating and destination without recording it. Use --mission-id to associate it with a mission you can access.',
].join('\n');

function invalidArgument(message: string): never {
  throw new ScriptExitError(2, message, false, undefined, {
    code: 'INVALID_ARGUMENT',
    category: 'invalid_input',
    retryable: false,
    next_action:
      'Run pnpm kyberion model feedback --help to see the accepted flags and rating range.',
  });
}
function scopeError(message: string): never {
  throw new ScriptExitError(1, message, false, undefined, {
    code: 'MODEL_FEEDBACK_SCOPE',
    category: 'permission_denied',
    retryable: false,
    next_action:
      'Check pnpm scope and select the same tenant, tier and mission as the work being rated.',
  });
}

export async function main(args: string[] = []) {
  try {
    return evaluateFeedback(args);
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
    if (error instanceof ModelRoleFeedbackValidationError) invalidArgument(error.message);
    if (
      error instanceof Error &&
      (error.message.startsWith('[MODEL_PERFORMANCE_SCOPE]') ||
        error.message.startsWith('[SCOPE_CONTEXT_INVALID]'))
    )
      scopeError(error.message);
    throw error;
  }
}

function evaluateFeedback(args: string[]) {
  let argv;
  try {
    ({ values: argv } = parseArgs({
      args,
      options: {
        'model-id': { type: 'string' },
        'team-role': { type: 'string' },
        rating: { type: 'string' },
        'mission-id': { type: 'string' },
        'task-id': { type: 'string' },
        comment: { type: 'string' },
        source: { type: 'string', default: 'user' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
    for (const [key, val] of Object.entries(argv)) {
      if (typeof val === 'string' && !val.trim()) throw Error(`--${key} requires a value`);
    }
  } catch (error) {
    invalidArgument((error as Error).message);
  }
  if (argv.help) return { help: USAGE };
  const modelId = argv['model-id'],
    teamRole = argv['team-role'];
  if (!modelId || !teamRole || argv.rating === undefined)
    invalidArgument('Provide --model-id, --team-role and --rating.');
  const rating = Number(argv.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5)
    invalidArgument('--rating must be an integer from 1 to 5.');
  const source = argv.source;
  if (source !== 'user' && source !== 'operator')
    invalidArgument('--source must be user or operator.');
  if (
    source === 'operator' &&
    !new Set(['ecosystem_architect', 'mission_controller']).has(resolveRole() || '')
  ) {
    throw new ScriptExitError(
      1,
      'Operator ratings require the mission controller or ecosystem architect role.',
      false,
      undefined,
      {
        code: 'MODEL_FEEDBACK_AUTHORITY',
        category: 'permission_denied',
        retryable: false,
        next_action:
          'Use --source user for your own rating, or record the operator rating under its authorized role.',
      }
    );
  }

  const current = activeModelPerformanceScope();
  if (
    current.mission_id &&
    argv['mission-id'] &&
    current.mission_id.toUpperCase() !== argv['mission-id'].toUpperCase()
  ) {
    scopeError('Feedback mission contradicts the active mission scope.');
  }
  const requestedMission = argv['mission-id'] || current.mission_id;
  const mission = requestedMission
    ? resolveModelReportMissionOwner(requestedMission, {
        tenant: current.tenant_slug ?? SHARED_TENANT,
        tier: current.tier,
      })
    : undefined;
  const tenant = mission?.tenant === SHARED_TENANT ? undefined : mission?.tenant;
  if (mission && tenant !== current.tenant_slug) {
    scopeError('The requested mission is unavailable in the active tenant scope.');
  }
  if (
    mission &&
    (mission.tier !== current.tier ||
      (current.organization_id && current.organization_id !== mission.organization_id) ||
      (current.project_id && current.project_id !== mission.project_id))
  ) {
    scopeError('Feedback mission is outside the active tier, organization, or project.');
  }
  if (current.task_id && argv['task-id'] && current.task_id !== argv['task-id']) {
    scopeError('Feedback task contradicts the active task scope.');
  }
  const taskId = argv['task-id'] || current.task_id;
  const missionId = mission?.owner.id;
  const scope = mission
    ? {
        tier: mission.tier,
        ...(tenant ? { tenant_slug: tenant } : {}),
        mission_id: mission.owner.id,
      }
    : current;
  const input = {
    modelId,
    teamRole,
    rating,
    source,
    ...(missionId ? { missionId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(argv.comment ? { comment: argv.comment } : {}),
  } as const;
  const destination = {
    tier: scope.tier,
    ...(scope.tenant_slug ? { tenant_slug: scope.tenant_slug } : {}),
    ...(missionId ? { mission_id: missionId } : {}),
    ...(taskId ? { task_id: taskId } : {}),
  };
  const inRegistry = Boolean(resolveObservedModelId(modelId));
  if (argv['dry-run']) {
    const proposed = prepareModelRoleFeedback(input, scope);
    return {
      status: 'preview' as const,
      scope: destination,
      model_in_registry: inRegistry,
      model_id: proposed.model_id,
      team_role: proposed.team_role,
      rating: proposed.rating,
      source: proposed.source,
      ...(taskId ? { task_id: taskId } : {}),
      ...(proposed.comment ? { comment: proposed.comment } : {}),
    };
  }
  const writeFeedback = () => recordModelRoleFeedback(input, scope);
  const receipt =
    scope.tier === 'personal' && !current.mission_id
      ? writeFeedback()
      : withExecutionContext('surface_runtime', writeFeedback, undefined, scope.tenant_slug);
  return {
    ...receipt,
    status: 'recorded' as const,
    scope: destination,
    model_in_registry: inRegistry,
  };
}

export const runModelFeedback = defineScript({
  name: 'model feedback',
  flags: ['json', 'dry-run'],
  run: async ({ argv, json, print }) => {
    const feedback = await main(argv);
    if (json) print(feedback);
    else if ('help' in feedback) print(feedback.help);
    else {
      const scope = `${feedback.scope.tier}/${feedback.scope.tenant_slug ?? 'shared'}`;
      const action = feedback.status === 'recorded' ? 'Recorded' : 'Preview';
      const lines = [
        `${action}: ${feedback.rating}/5 for ${feedback.model_id} as ${feedback.team_role} (${feedback.source}) · scope ${scope}${feedback.scope.mission_id ? ' · mission ' + feedback.scope.mission_id : ''}${feedback.scope.task_id ? ' · task ' + feedback.scope.task_id : ''}.`,
      ];
      if (!feedback.model_in_registry)
        lines.push(
          'This model ID has no unambiguous match in the model registry for automatic routing.'
        );
      if (feedback.status === 'preview')
        lines.push('Submit the rating by running the same command without --dry-run.');
      if (feedback.status === 'recorded' && feedback.scope.mission_id)
        lines.push(
          `Inspect the role history: pnpm kyberion reasoning stats --mission-id ${feedback.scope.mission_id}`
        );
      print(lines.join('\n'));
    }
    return feedback;
  },
});

if (
  isDirectScript(import.meta.url, 'model_feedback.ts') ||
  isDirectScript(import.meta.url, 'model_feedback.js')
)
  void runModelFeedback();
