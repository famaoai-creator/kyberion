import * as path from 'node:path';
import { loadMissionNextTaskObjectsAtPath } from '@agent/core/mission/mission-next-task-reader';
import { pathResolver } from '@agent/core/path-resolver';
import { assertSafeRepositoryPath, safeLstat } from '@agent/core/secure-io';
import type { AlignmentDecisionReport } from '../mission/mission_alignment_decision.js';

export function resolveTaskDeliverable(
  alignment: AlignmentDecisionReport | undefined,
  taskId: string,
  deliverableId: string
): { taskId: string; artifactPath: string } {
  if (!alignment?.satisfied || !alignment.briefPath) {
    throw new Error('--task-id requires --mission-id with an approved Mission Brief');
  }
  const missionDir = path.dirname(path.dirname(alignment.briefPath));
  const board = loadMissionNextTaskObjectsAtPath(
    path.join(missionDir, 'NEXT_TASKS.json'),
    alignment.missionId
  );
  const matching = board?.filter((task) => task.task_id === taskId) ?? [];
  const task = matching.length === 1 ? matching[0] : undefined;
  if (task?.deliverable_id !== deliverableId) {
    throw new Error('The selected task must reference this project deliverable.');
  }
  const output = typeof task.deliverable === 'string' ? task.deliverable.trim() : '';
  const absolute = path.resolve(missionDir, output);
  const relative = path.relative(missionDir, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('The selected task must declare a mission-owned output path.');
  }
  const safePath = assertSafeRepositoryPath(absolute, { allowMissingLeaf: false });
  if (!safeLstat(safePath).isFile()) throw new Error('The task output must be a regular file.');
  const artifactPath = pathResolver.toRepoRelative(safePath);
  return { taskId, artifactPath };
}
