import type { WorkItemTenantRegistration } from '../workforce/work-coordination-identity.js';
import {
  createWorkItemIfAbsent,
  getWorkItem,
  listWorkItems,
  updateWorkItem,
} from '../workforce/work-coordination.js';
import type { ProjectRecord } from './project-registry.js';
import { createLogger } from '../logger.js';
import { listProjectTracksForProject, type ProjectTrackRecord } from './project-track-registry.js';

import {
  attachProjectWorkRoot,
  isProjectPhaseWorkItem,
  projectPhaseWorkItemId,
  projectWorkRootId,
} from '../workforce/work-item-hierarchy.js';

/** Attach existing top-level items in this exact scope during explicit reconciliation. */
export function reconcileProjectWorkHierarchy(project: ProjectRecord, rootDir?: string): void {
  if (!project.plan) return;
  reconcileProjectWorkRoot(project, rootDir);
  const root = getWorkItem(projectWorkRootId(project.project_id), { rootDir });
  if (!root) throw new Error(`Project WorkItem root is missing: ${project.project_id}`);
  for (const phase of listProjectTracksForProject(project.project_id, { rootDir })) {
    if (phase.tier === project.tier && phase.tenant_slug === project.tenant_slug)
      reconcileProjectPhaseWorkItem(project, phase, rootDir);
  }
  for (const item of listWorkItems({ projectId: project.project_id }, { rootDir })) {
    const linked = attachProjectWorkRoot(item, () => root);
    if (linked === item) continue;
    updateWorkItem({
      itemId: item.item_id,
      expectedVersion: item.version,
      parentItemId: root.item_id,
      rootDir,
    });
  }
}

/** Reconcile the WorkItem that anchors a bounded project's hierarchy. */
const logger = createLogger('project-work-root');

/**
 * The root WorkItem is a projection of an already committed Project record:
 * a projection failure is reported for repair, never as a failed Project change.
 */
export function reconcileCommittedProjectWorkRoot(project: ProjectRecord, rootDir?: string): void {
  try {
    reconcileProjectWorkRoot(project, rootDir);
  } catch (error) {
    logger.warn(
      `Project WorkItem root not reconciled for ${project.project_id} — ${error instanceof Error ? error.message : String(error)} | next: the Project change is saved; resolve the conflicting root WorkItem, then run 'pnpm project reconcile ${project.project_id} --apply' | evidence: project-root:${project.project_id}`
    );
  }
}

export function reconcileProjectWorkRoot(
  project: ProjectRecord,
  rootDir?: string,
  registration?: WorkItemTenantRegistration
): void {
  if (!project.plan) return;

  const itemId = projectWorkRootId(project.project_id);
  const projection = {
    title: project.name,
    description: project.summary,
    startDate: project.plan.start_date,
    dueDate: project.plan.end_date,
  };
  const existing = getWorkItem(itemId, { rootDir });
  if (!existing) {
    createWorkItemIfAbsent(
      {
        ...projection,
        itemId,
        rootDir,
        projectId: project.project_id,
        sourceRef: itemId,
        context: {
          project_id: project.project_id,
          tenant_slug: project.tenant_slug,
          organization_id: project.organization_id,
          work_shape: 'solution_project',
        },
      },
      registration
    );
    return;
  }
  if (
    existing.source_ref !== itemId ||
    existing.parent_item_id ||
    existing.context?.work_shape !== 'solution_project' ||
    existing.context.project_id !== project.project_id ||
    existing.context.tenant_slug !== project.tenant_slug ||
    existing.context.organization_id !== project.organization_id
  ) {
    throw new Error(
      `Project WorkItem root conflicts with the project scope: ${project.project_id}`
    );
  }
  if (
    existing.title !== projection.title ||
    existing.description !== projection.description ||
    existing.start_date !== projection.startDate ||
    existing.due_date !== projection.dueDate
  ) {
    updateWorkItem({ ...projection, itemId, expectedVersion: existing.version, rootDir });
  }
}

function reconcileProjectPhaseWorkItem(
  project: ProjectRecord,
  phase: ProjectTrackRecord,
  rootDir?: string
): void {
  const itemId = projectPhaseWorkItemId(project.project_id, phase.track_id);
  const existing = getWorkItem(itemId, { rootDir });
  const projection = { title: phase.name, description: phase.summary };
  if (!existing) {
    createWorkItemIfAbsent({
      ...projection,
      itemId,
      rootDir,
      projectId: project.project_id,
      sourceRef: itemId,
      parentItemId: projectWorkRootId(project.project_id),
      context: {
        project_id: project.project_id,
        tenant_slug: project.tenant_slug,
        organization_id: project.organization_id,
        work_shape: 'solution_project',
      },
    });
    return;
  }
  if (
    !isProjectPhaseWorkItem(existing) ||
    existing.context?.tenant_slug !== project.tenant_slug ||
    existing.context?.organization_id !== project.organization_id
  ) {
    throw new Error(`Phase WorkItem conflicts with the project scope: ${phase.track_id}`);
  }
  if (existing.title !== projection.title || existing.description !== projection.description)
    updateWorkItem({ ...projection, itemId, expectedVersion: existing.version, rootDir });
}
