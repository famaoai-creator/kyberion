import { workEffectOwnership } from './work-effect-ownership.js';
import { WorkCoordinationError } from './work-coordination-error.js';
import { isProjectStructureWorkItem, workItemProjectId } from './work-item-hierarchy.js';
import type { WorkDependency, WorkItem, WorkItemStatus } from './work-coordination-types.js';

export interface WorkGraphNode {
  item_id: string;
  task_id: string;
  title: string;
  status: WorkItemStatus;
  dependencies: string[];
  dependency_item_ids: string[];
  project_id: string;
  parent_item_id?: string;
  assignee_peer_id?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkGraphEdge {
  from_item_id: string;
  to_item_id: string;
  dependency: string;
  control?: WorkDependency;
  waiting_reason?: WorkDependencyWaitReason;
}

export type WorkGraphDiagnosticCode =
  'duplicate_task_id' | 'missing_dependency' | 'cycle' | 'blocked_dependency';

export interface WorkGraphDiagnostic {
  code: WorkGraphDiagnosticCode;
  message: string;
  item_id?: string;
  dependency?: string;
}

export interface WorkGraph {
  project_id: string;
  nodes: WorkGraphNode[];
  edges: WorkGraphEdge[];
  ready_item_ids: string[];
  blocked_item_ids: string[];
  diagnostics: WorkGraphDiagnostic[];
  valid: boolean;
}

function taskIdForItem(item: WorkItem): string {
  const metadataTaskId = item.metadata?.task_id;
  if (typeof metadataTaskId === 'string' && metadataTaskId.trim()) return metadataTaskId.trim();
  const match = /^mission:[^:]+:(.+)$/.exec(item.source_ref);
  return match?.[1] || item.item_id;
}

function taskGraphKey(item: WorkItem, taskId: string): string {
  const missionId = item.context?.mission_id ?? /^mission:([^:]+):/.exec(item.source_ref)?.[1];
  return JSON.stringify([
    workItemProjectId(item),
    item.context?.tenant_slug,
    item.context?.organization_id,
    missionId,
    taskId,
  ]);
}

export function dependenciesForItem(item: WorkItem): string[] {
  if (item.depends_on) return item.depends_on.map((edge) => edge.predecessor_item_id);
  const canonical = (item.dependencies || [])
    .map(String)
    .map((value) => value.trim())
    .filter(Boolean);
  if (canonical.length > 0) return [...new Set(canonical)];
  // Compatibility for items created before dependencies became a first-class
  // WorkItem field. New writes always populate `dependencies`; this fallback
  // lets the graph remain safe while legacy records are migrated.
  const metadata = item.metadata?.dependencies;
  return Array.isArray(metadata)
    ? [
        ...new Set(
          metadata
            .map(String)
            .map((value) => value.trim())
            .filter(Boolean)
        ),
      ]
    : [];
}

export type WorkDependencyWaitReason =
  'predecessor_incomplete' | 'acceptance_missing' | 'convergence_missing' | 'evidence_unverified';

export function workDependencyWaitReason(
  edge: WorkDependency,
  predecessor?: WorkItem | null
): WorkDependencyWaitReason | undefined {
  if (edge.condition !== 'accepted' && edge.condition !== 'accepted_and_converged')
    return 'evidence_unverified';
  if (
    !predecessor ||
    (predecessor.status !== 'done' && predecessor.status !== 'archived') ||
    typeof predecessor.metadata?.superseded_by === 'string' ||
    workEffectOwnership(predecessor)?.state === 'held'
  )
    return 'predecessor_incomplete';
  const handoff = edge.handoff;
  if (!handoff?.acceptance_ref || !handoff.evidence_refs.length) return 'acceptance_missing';
  if (
    edge.condition === 'accepted_and_converged' &&
    (!handoff.merge_commit || !handoff.convergence_ref)
  )
    return 'convergence_missing';
  return undefined;
}

export function workDependencySatisfied(
  edge: WorkDependency,
  predecessor?: WorkItem | null
): boolean {
  return workDependencyWaitReason(edge, predecessor) === undefined;
}

export function workDependencyPredecessorInScope(
  dependent: WorkItem,
  predecessor?: WorkItem | null
) {
  return predecessor && workItemProjectId(predecessor) === workItemProjectId(dependent) &&
    predecessor?.context?.tenant_slug === dependent.context?.tenant_slug &&
    predecessor?.context?.organization_id === dependent.context?.organization_id
    ? predecessor
    : undefined;
}

/** Validate authored links before persistence. Missing predecessors remain unclaimable. */
export function assertWorkDependencyTopology(
  current: WorkItem,
  lookup: (id: string) => WorkItem | null
): void {
  if (!current.depends_on?.length) return;
  const pending = current.depends_on.map((edge) => edge.predecessor_item_id);
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === current.item_id)
      throw new WorkCoordinationError('validation_error', 'Work dependency would introduce a cycle');
    if (visited.has(id)) continue;
    visited.add(id);
    const previous = lookup(id);
    if (!previous) continue;
    if (!workDependencyPredecessorInScope(current, previous))
      throw new WorkCoordinationError('validation_error', 'Work dependency crosses Project scope');
    for (const edge of previous.depends_on ?? []) pending.push(edge.predecessor_item_id);
  }
}

export function assertWorkDependenciesReady(
  current: WorkItem,
  lookup: (itemId: string) => WorkItem | null,
  verify?: (edge: WorkDependency, predecessor: WorkItem) => boolean,
  resolve?: (edge: WorkDependency, predecessor: WorkItem) => WorkDependency
): void {
  const unmet = current.depends_on?.find((edge) => {
    const predecessor = workDependencyPredecessorInScope(current, lookup(edge.predecessor_item_id));
    if (!predecessor) return true;
    try {
      const resolved = resolve?.(edge, predecessor) ?? edge;
      return (
        !workDependencySatisfied(resolved, predecessor) ||
        (verify !== undefined && !verify(resolved, predecessor))
      );
    } catch {
      // Failure to read evidence is a dependency hold, including for lease renewal.
      return true;
    }
  });
  if (unmet) {
    throw new WorkCoordinationError(
      'validation_error',
      `Work dependency is awaiting ${unmet.condition}: ${unmet.predecessor_item_id}`,
      { blocked_predecessor_item_id: unmet.predecessor_item_id }
    );
  }
}

/** Build a deterministic graph view from canonical WorkItems (never from NEXT_TASKS.json). */
export function buildWorkGraph(
  items: ReadonlyArray<WorkItem>,
  projectId = '',
  verify?: (item: WorkItem, edge: WorkDependency, predecessor: WorkItem) => boolean,
  resolve?: (item: WorkItem, edge: WorkDependency, predecessor: WorkItem) => WorkDependency
): WorkGraph {
  const scoped = items.filter((item) => !projectId || workItemProjectId(item) === projectId);
  const byItemId = new Map(scoped.map((item) => [item.item_id, item]));
  const byTaskId = new Map<string, WorkItem>();
  const diagnostics: WorkGraphDiagnostic[] = [];

  for (const item of scoped) {
    const taskId = taskIdForItem(item);
    const key = taskGraphKey(item, taskId);
    const previous = byTaskId.get(key);
    if (previous && previous.item_id !== item.item_id) {
      diagnostics.push({
        code: 'duplicate_task_id',
        message: `Duplicate task id: ${taskId}`,
        item_id: item.item_id,
      });
    } else {
      byTaskId.set(key, item);
    }
  }

  const nodes: WorkGraphNode[] = scoped.map((item) => ({
    item_id: item.item_id,
    task_id: taskIdForItem(item),
    title: item.title,
    status: item.status,
    dependencies: dependenciesForItem(item),
    dependency_item_ids: [],
    project_id: workItemProjectId(item),
    ...(item.parent_item_id && byItemId.has(item.parent_item_id)
      ? { parent_item_id: item.parent_item_id }
      : {}),
    ...(item.assignee_peer_id ? { assignee_peer_id: item.assignee_peer_id } : {}),
    ...(item.metadata ? { metadata: { ...item.metadata } } : {}),
  }));
  const edges: WorkGraphEdge[] = [];
  const successors = new Map<string, string[]>();
  const waitingForHandoff = new Set<string>();

  for (const node of nodes) {
    const item = byItemId.get(node.item_id)!;
    const controls = new Map(item.depends_on?.map((edge) => [edge.predecessor_item_id, edge]));
    for (const dependency of node.dependencies) {
      const control = controls.get(dependency);
      const predecessor = control
        ? workDependencyPredecessorInScope(item, byItemId.get(dependency))
        : (workDependencyPredecessorInScope(item, byItemId.get(dependency)) ??
          byTaskId.get(taskGraphKey(item, dependency)));
      const resolved = control && predecessor ? resolve?.(item, control, predecessor) ?? control : control;
      let waiting = resolved ? workDependencyWaitReason(resolved, predecessor) : undefined;
      if (resolved && predecessor && !waiting && verify && !verify(item, resolved, predecessor))
        waiting = 'evidence_unverified';
      if (waiting) waitingForHandoff.add(node.item_id);
      if (!predecessor) {
        diagnostics.push({
          code: 'missing_dependency',
          message: `Missing dependency: ${dependency}`,
          item_id: node.item_id,
          dependency,
        });
        continue;
      }
      node.dependency_item_ids.push(predecessor.item_id);
      edges.push({
        from_item_id: predecessor.item_id,
        to_item_id: node.item_id,
        dependency,
        ...(control ? { control } : {}),
        ...(waiting ? { waiting_reason: waiting } : {}),
      });
      const existing = successors.get(predecessor.item_id);
      if (existing) existing.push(node.item_id);
      else successors.set(predecessor.item_id, [node.item_id]);
      if (predecessor.status === 'blocked') {
        diagnostics.push({
          code: 'blocked_dependency',
          message: `Blocked dependency: ${dependency}`,
          item_id: node.item_id,
          dependency,
        });
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  for (const node of nodes) {
    if (visited.has(node.item_id)) continue;
    const stack = [{ itemId: node.item_id, nextChild: 0 }];
    visiting.add(node.item_id);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const child = successors.get(frame.itemId)?.[frame.nextChild++];
      if (child === undefined) {
        visiting.delete(frame.itemId);
        visited.add(frame.itemId);
        stack.pop();
      } else if (visiting.has(child)) {
        diagnostics.push({
          code: 'cycle',
          message: `Dependency cycle includes ${child}`,
          item_id: child,
        });
      } else if (!visited.has(child)) {
        visiting.add(child);
        stack.push({ itemId: child, nextChild: 0 });
      }
    }
  }

  const ready_item_ids = nodes
    .filter((node) => {
      if (isProjectStructureWorkItem(byItemId.get(node.item_id))) return false;
      if (node.status !== 'ready' && node.status !== 'backlog') return false;
      if (node.dependency_item_ids.length !== node.dependencies.length) return false;
      if (byItemId.get(node.item_id)?.depends_on) return !waitingForHandoff.has(node.item_id);
      return node.dependency_item_ids.every((dependencyId) => {
        const dependency = byItemId.get(dependencyId);
        return dependency?.status === 'done' || dependency?.status === 'archived';
      });
    })
    .map((node) => node.item_id);
  const blocked_item_ids = nodes
    .filter(
      (node) =>
        node.status === 'blocked' ||
        waitingForHandoff.has(node.item_id) ||
        node.dependency_item_ids.some((id) => byItemId.get(id)?.status === 'blocked')
    )
    .map((node) => node.item_id);

  return {
    project_id: projectId || (scoped[0] ? workItemProjectId(scoped[0]) : ''),
    nodes,
    edges,
    ready_item_ids,
    blocked_item_ids,
    diagnostics,
    valid: diagnostics.length === 0,
  };
}

export function workGraphNode(graph: WorkGraph, itemId: string): WorkGraphNode | undefined {
  return graph.nodes.find((node) => node.item_id === itemId);
}
