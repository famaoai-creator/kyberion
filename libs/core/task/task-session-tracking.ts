import { createHash } from 'node:crypto';
import { resolveIdentityContext } from '../authority.js';
import { currentScope } from '../scope-context.js';
import {
  createWorkItemIfAbsent,
  getWorkItem,
  type WorkItem,
} from '../workforce/work-coordination.js';
import {
  listTaskSessions,
  loadTaskSession,
  updateTaskSession,
  type TaskSession,
} from './task-session.js';

function trackingScope(context: TaskSession['project_context']) {
  const scope = currentScope();
  const tenant = resolveIdentityContext().tenantSlug;
  if (
    context?.tenant_slug !== tenant ||
    (context?.tier === 'confidential' && !tenant) ||
    (scope.organization_id && context?.organization_id !== scope.organization_id) ||
    (scope.project_id && context?.project_id !== scope.project_id)
  ) {
    throw new Error('Task session unavailable in current scope');
  }
  return {
    tenant_slug: tenant,
    organization_id: context?.organization_id,
    project_id: context?.project_id,
  };
}

function sessionTrackingScope(session: TaskSession) {
  if (!session.project_context?.tier || !session.project_context.scope_verified) {
    throw new Error(
      'Task session has no verified tracking scope. Start a new session in the intended scope.'
    );
  }
  return trackingScope(session.project_context);
}

export function describeTrackedTaskSession(sessionId: string, itemId?: string) {
  const session = loadTaskSession(sessionId);
  if (!session || (itemId && session.work_item_id !== itemId)) {
    throw new Error('Task session unavailable in current scope');
  }
  return describeSession(session);
}

function describeSession(session: TaskSession) {
  sessionTrackingScope(session);
  return {
    session_id: session.session_id,
    work_item_id: session.work_item_id,
    session_status: session.status,
    surface: session.surface,
    correlation_id: session.correlation_id,
    updated_at: session.updated_at,
    next_action: ['completed', 'failed', 'released'].includes(session.status)
      ? 'review_session_result'
      : 'continue_in_original_surface',
  };
}

export function listTrackedTaskSessionStatuses(itemId: string) {
  return listTaskSessions()
    .filter((session) => session.work_item_id === itemId)
    .flatMap((session) => {
      try {
        requireTaskSessionWorkItem(itemId, session.project_context);
        return [describeSession(session)];
      } catch {
        return [];
      }
    });
}

/** An Issue reference is for tracking. Execution still uses the session's own policy. */
export function requireTaskSessionWorkItem(
  itemId: string,
  context: TaskSession['project_context']
): WorkItem {
  const scope = trackingScope(context);
  const item = getWorkItem(itemId);
  const itemProject = item?.context?.project_id;
  if (
    !item ||
    item.parent_item_id ||
    item.context?.mission_id ||
    item.context?.tenant_slug !== scope.tenant_slug ||
    item.context?.organization_id !== scope.organization_id ||
    (itemProject === 'default' ? undefined : itemProject) !== scope.project_id
  ) {
    throw new Error('Issue unavailable in current task session scope');
  }
  return item;
}

export function trackTaskSession(sessionId: string, itemId?: string): string {
  const session = updateTaskSession(sessionId, (current) => {
    const scope = sessionTrackingScope(current);
    const sourceRef = `task-session:${current.session_id}`;
    const trackingId = `witem-task-session-${createHash('sha256').update(sourceRef).digest('hex')}`;
    // Recover the Issue if the process stopped after creating it but before saving the session.
    const recovered = current.work_item_id ? null : getWorkItem(trackingId);
    if (recovered && (recovered.source !== 'local' || recovered.source_ref !== sourceRef)) {
      throw new Error('Task session tracking Issue has conflicting provenance');
    }
    const linkedId = current.work_item_id || recovered?.item_id;
    if (linkedId && itemId && linkedId !== itemId) {
      throw new Error('Task session already tracks a different Issue');
    }
    const existingId = linkedId || itemId;
    if (existingId) {
      const item = requireTaskSessionWorkItem(existingId, current.project_context);
      return current.work_item_id ? null : { work_item_id: item.item_id };
    }
    const item = createWorkItemIfAbsent({
      itemId: trackingId,
      sourceRef,
      title: `Follow up Task Session ${current.session_id}`,
      description: 'Review the linked Task Session to continue the work.',
      status: current.status === 'completed' ? 'done' : 'ready',
      projectId: scope.project_id,
      context: { ...scope, work_shape: 'routine_operation' },
    });
    return { work_item_id: item.item_id };
  });
  if (!session?.work_item_id) throw new Error('Task session unavailable in current scope');
  return session.work_item_id;
}
