import * as path from 'node:path';
import { runtimeStatePath } from '../foundation/runtime-state-roots.js';
import { storagePartitionSegments } from '../storage-layout.js';
import type { MissionState } from './mission-types.js';
import { sha256Hex } from '../foundation/hash.js';

/** Canonical repository-relative address of the task's isolated development checkout. */
export function missionDevelopmentWorkspaceRelativePath(
  state: Pick<MissionState, 'mission_id' | 'tier' | 'tenant_slug'>,
  taskId: string
): string {
  const namespace = storagePartitionSegments({
    kind: 'tier',
    tier: state.tier,
    ...(state.tenant_slug ? { tenant: state.tenant_slug } : {}),
  });
  const suffix = sha256Hex(JSON.stringify([state.mission_id, taskId])).slice(0, 16);
  return path.posix.join(
    runtimeStatePath('task.workspacesRoot').physicalPath,
    ...namespace,
    'development',
    `development-${suffix}`
  );
}
