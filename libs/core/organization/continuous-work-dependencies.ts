import { deriveMissionOwnershipItemId } from '../mission/mission-ownership-item.js';
import type { WorkDependency } from '../workforce/work-coordination-types.js';
import { resolveContinuousDependencyDeliverable, type ContinuousWorkPlan } from './continuous-work-plan.js';

interface ContinuousMissionDependency {
  key: string;
  mission_id: string;
  work_dependency: WorkDependency;
}

/** Compile an admitted plan's Mission keys to stable WorkItem dependency descriptors. */
export function compileContinuousMissionDependencies(
  plan: ContinuousWorkPlan,
  missionIds: Record<string, string>
): Map<string, ContinuousMissionDependency[]> {
  const missions = new Map(plan.missions.map((mission) => [mission.key, mission]));
  return new Map(
    plan.missions.map((mission) => [
      mission.key,
      (mission.depends_on ?? []).map((key) => {
        const predecessor = missions.get(key);
        const missionId = missionIds[key];
        if (!predecessor || !missionId) throw new Error('Continuous dependency target is missing');
        return {
          key,
          mission_id: missionId,
          work_dependency: {
            predecessor_item_id: deriveMissionOwnershipItemId(missionId),
            deliverable_id: resolveContinuousDependencyDeliverable(predecessor),
            condition: predecessor.development ? 'accepted_and_converged' : 'accepted',
          },
        };
      }),
    ])
  );
}
