import * as path from 'node:path';
import { loadStateAtPath } from '@agent/core/mission/mission-state';
import { loadProjectRecord } from '@agent/core/project/project-registry';
import { loadMissionNextTaskObjectsAtPath } from '@agent/core/mission/mission-next-task-reader';
import { assertSafeRepositoryPath, safeExistsSync } from '@agent/core/secure-io';
import type { MissionBrief } from './mission-brief.js';

export function validateMissionBriefDeliverables(
  brief: MissionBrief,
  missionId: string,
  missionDir: string
): string | undefined {
  if (!brief.deliverableIds) return undefined;

  const state = loadStateAtPath(path.join(missionDir, 'mission-state.json'));
  const projectId = state?.relationships?.project?.project_id;
  const project = projectId && brief.projectId === projectId ? loadProjectRecord(projectId) : null;
  if (
    !state ||
    state.mission_id !== missionId ||
    (brief.missionId && brief.missionId !== missionId) ||
    !project ||
    project.project_id !== projectId ||
    project.tier !== state.tier ||
    project.tenant_slug !== (state.tenant_slug || state.tenant_id) ||
    project.organization_id !==
      (state.organization_id || state.relationships?.organization?.organization_id)
  ) {
    return 'Alignment deliverables must belong to the mission’s scoped project.';
  }
  const known = new Set(project.deliverables?.map((entry) => entry.deliverable_id));
  if (brief.deliverableIds.some((id) => !known.has(id))) {
    return 'Alignment brief contains an unregistered project deliverable.';
  }

  const approved = new Set(brief.deliverableIds);
  try {
    const boardPath = assertSafeRepositoryPath(path.join(missionDir, 'NEXT_TASKS.json'), {
      allowMissingLeaf: true,
    });
    if (safeExistsSync(boardPath)) {
      const tasks = loadMissionNextTaskObjectsAtPath(boardPath, missionId);
      if (!tasks) return 'Mission task board is unavailable for deliverable validation.';
      for (const task of tasks) {
        if (typeof task.deliverable_id === 'string' && !approved.has(task.deliverable_id)) {
          return 'A mission task references a deliverable outside the alignment brief.';
        }
      }
    }
  } catch {
    return 'Mission task board is unavailable for deliverable validation.';
  }
  return undefined;
}
