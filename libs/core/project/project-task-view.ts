import { hasPublishedDevelopmentRevert } from '../mission/mission-development-convergence.js';
import type { WorkGraph } from '../workforce/work-graph.js';
import type { ProjectRecord } from './project-registry.js';
import { isProjectStructureWorkItem } from '../workforce/work-item-hierarchy.js';
import { isTerminalStatus } from '../workforce/work-coordination-identity.js';
import type { ProjectBootstrapWorkItem } from './project-registry.js';
import type { WorkItem } from '../workforce/work-coordination.js';

export function projectLineageTasks(
  bootstrapTasks: ProjectBootstrapWorkItem[],
  workItems: WorkItem[],
  kickoffTaskSessionId?: string
): Array<{
  work_id: string;
  title: string;
  status: string;
  task_session_id?: string;
  role: 'work_item';
}> {
  const remaining = new Map(bootstrapTasks.map((task) => [task.work_id, task]));
  const canonicalTasks = workItems
    .filter((item) => !isProjectStructureWorkItem(item))
    .map((item) => {
      const workId = item.context?.task_id || item.item_id;
      const bootstrap = remaining.get(workId) || remaining.get(item.item_id);
      remaining.delete(workId);
      remaining.delete(item.item_id);
      return {
        work_id: workId,
        title: item.title,
        status: item.status,
        ...(bootstrap?.kind === 'task_session' && kickoffTaskSessionId
          ? { task_session_id: kickoffTaskSessionId }
          : {}),
        role: 'work_item' as const,
      };
    });
  const legacyTasks = Array.from(remaining.values(), (task) => ({
    work_id: task.work_id,
    title: task.title,
    status: task.status,
    ...(task.kind === 'task_session' && kickoffTaskSessionId
      ? { task_session_id: kickoffTaskSessionId }
      : {}),
    role: 'work_item' as const,
  }));
  return [...canonicalTasks, ...legacyTasks];
}

export function projectDependencyWaits(
  project: ProjectRecord,
  items: WorkItem[],
  graph: WorkGraph
) {
  if (project.status === 'archived') return [];
  const scoped = new Map(
    items
      .filter(
        (item) =>
          item.context?.project_id === project.project_id &&
          item.context?.tenant_slug === project.tenant_slug &&
          item.context?.organization_id === project.organization_id
      )
      .map((item) => [item.item_id, item])
  );
  const waitingItem = (id: string) => {
    const item = scoped.get(id);
    return item &&
      !isTerminalStatus(item.status) &&
      typeof item.metadata?.superseded_by !== 'string'
      ? item
      : undefined;
  };
  const publishedReverts = new Map<string, boolean>();
  const present = graph.edges.flatMap((edge) => {
    const title = waitingItem(edge.to_item_id)?.title;
    const predecessor = scoped.get(edge.from_item_id);
    const reason = edge.waiting_reason;
    if (!reason || title === undefined || !predecessor) return [];
    const mayBeReverted =
      edge.control?.condition === 'accepted_and_converged' &&
      (reason === 'convergence_missing' || reason === 'evidence_unverified');
    if (mayBeReverted && !publishedReverts.has(predecessor.item_id)) {
      publishedReverts.set(
        predecessor.item_id,
        hasPublishedDevelopmentRevert(predecessor, project.tier, (id) => scoped.get(id) ?? null)
      );
    }
    return [{
      item_id: edge.to_item_id,
      title,
      predecessor_item_id: edge.from_item_id,
      predecessor_title: predecessor.title,
      reason: mayBeReverted && publishedReverts.get(predecessor.item_id)
        ? 'convergence_reverted' as const
        : reason,
    }];
  });
  const missing = graph.diagnostics.flatMap(({ code, item_id, dependency }) => {
    if (code !== 'missing_dependency' || !item_id || !dependency) return [];
    const item = waitingItem(item_id);
    if (!item?.depends_on?.some((edge) => edge.predecessor_item_id === dependency)) return [];
    return [
      {
        item_id,
        title: item.title,
        predecessor_item_id: dependency,
        reason: 'predecessor_unavailable' as const,
      },
    ];
  });
  return [...present, ...missing];
}
