import { resolveRole, withExecutionContext } from '@agent/core/authority';
import { createStandardYargs } from '@agent/core/cli-utils';
import {
  activeModelPerformanceScope,
  recordModelRoleFeedback,
} from '@agent/core/reasoning/model-performance-index';
import { loadMissionStateIncludingArchive } from '@agent/core/mission/mission-state';
import { defineScript, isDirectScript } from './lib/harness.js';

export async function main(args: string[] = []) {
  const argv = await createStandardYargs(['node', 'model_feedback', ...args])
    .option('model-id', { type: 'string', demandOption: true })
    .option('team-role', { type: 'string', demandOption: true })
    .option('rating', { type: 'number', demandOption: true })
    .option('mission-id', { type: 'string' })
    .option('task-id', { type: 'string' })
    .option('comment', { type: 'string' })
    .option('source', {
      type: 'string',
      choices: ['user', 'operator'] as const,
      default: 'user',
    })
    .strict()
    .parse();

  const source = argv.source as 'user' | 'operator';
  if (
    source === 'operator' &&
    !new Set(['ecosystem_architect', 'mission_controller']).has(resolveRole() || '')
  ) {
    throw new Error(
      'operator feedback requires MISSION_ROLE=mission_controller or ecosystem_architect'
    );
  }

  const current = activeModelPerformanceScope();
  if (
    current.mission_id &&
    argv['mission-id'] &&
    current.mission_id.toUpperCase() !== argv['mission-id'].toUpperCase()
  ) {
    throw new Error('Feedback mission contradicts the active mission scope.');
  }
  const missionId = argv['mission-id'] || current.mission_id;
  const mission = missionId
    ? loadMissionStateIncludingArchive(missionId, { tenantSlug: current.tenant_slug })
    : undefined;
  const tenant = mission?.tenant_slug || mission?.tenant_id;
  if (
    missionId &&
    (!mission ||
      (mission.tenant_slug && mission.tenant_id && mission.tenant_slug !== mission.tenant_id) ||
      mission.mission_id.toUpperCase() !== missionId.toUpperCase() ||
      tenant !== current.tenant_slug)
  ) {
    throw new Error('The requested mission is unavailable in the active tenant scope.');
  }
  if (
    mission &&
    (mission.tier !== current.tier ||
      (current.organization_id &&
        current.organization_id !==
          (mission.organization_id || mission.relationships?.organization?.organization_id)) ||
      (current.project_id && current.project_id !== mission.relationships?.project?.project_id))
  ) {
    throw new Error('Feedback mission is outside the active tier, organization, or project.');
  }
  if (current.task_id && argv['task-id'] && current.task_id !== argv['task-id']) {
    throw new Error('Feedback task contradicts the active task scope.');
  }
  const taskId = argv['task-id'] || current.task_id;
  const scope = mission
    ? {
        tier: mission.tier,
        ...(tenant ? { tenant_slug: tenant } : {}),
        mission_id: mission.mission_id,
      }
    : current;
  const writeFeedback = () =>
    recordModelRoleFeedback(
      {
        modelId: String(argv['model-id']),
        teamRole: String(argv['team-role']),
        rating: Number(argv.rating),
        ...(missionId ? { missionId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(argv.comment ? { comment: String(argv.comment) } : {}),
        source,
      },
      scope
    );
  // Personal owner feedback uses the caller's personal authority. Mission-bound
  // writes can use the narrow current-mission grant on the feedback journal.
  return scope.tier === 'personal' && !current.mission_id
    ? writeFeedback()
    : withExecutionContext('surface_runtime', writeFeedback, undefined, scope.tenant_slug);
}

export const runModelFeedback = defineScript({
  name: 'model-feedback',
  flags: [],
  run: async ({ argv, print }) => {
    const feedback = await main(argv);
    print(feedback);
    return feedback;
  },
});

if (
  isDirectScript(import.meta.url, 'model_feedback.ts') ||
  isDirectScript(import.meta.url, 'model_feedback.js')
)
  void runModelFeedback();
