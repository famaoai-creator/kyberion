import { describe, expect, it } from 'vitest';
import { getWorkItem, createWorkItem } from '../workforce/work-coordination.js';
import {
  createTaskSession,
  loadTaskSession,
  saveTaskSession,
  updateTaskSession,
} from './task-session.js';
import { requireTaskSessionWorkItem, trackTaskSession } from './task-session-tracking.js';

function startSession() {
  const session = createTaskSession({
    surface: 'terminal',
    taskType: 'analysis',
    projectContext: { tier: 'personal', scope_verified: true },
    goal: { summary: 'Private draft', success_condition: 'Record the review findings' },
  });
  saveTaskSession(session);
  return session;
}

describe('optional Task Session tracking', () => {
  it('rejects a legacy surface session whose stored scope is unverified', () => {
    const session = createTaskSession({
      surface: 'slack',
      taskType: 'analysis',
      projectContext: { tier: 'personal' },
      goal: { summary: 'Draft', success_condition: 'Review' },
    });
    saveTaskSession(session);
    expect(() => trackTaskSession(session.session_id)).toThrow('no verified tracking scope');
  });
  it('starts standalone and tracks the same session on repeated requests', () => {
    const session = startSession();
    expect(loadTaskSession(session.session_id)?.work_item_id).toBeUndefined();
    const itemId = trackTaskSession(session.session_id);
    expect(trackTaskSession(session.session_id)).toBe(itemId);
    expect(loadTaskSession(session.session_id)).toMatchObject({
      work_item_id: itemId,
      status: session.status,
      control: session.control,
    });
    expect(getWorkItem(itemId)).toMatchObject({
      source_ref: `task-session:${session.session_id}`,
      status: 'ready',
    });
    expect(getWorkItem(itemId)?.title).not.toContain(session.goal.summary);
  });

  it('reuses a selected Issue and rejects relinking to a different Issue', () => {
    const session = startSession();
    const issue = createWorkItem({ title: 'Existing Issue', description: 'Review' });
    const other = createWorkItem({ title: 'Other Issue', description: 'Review' });
    expect(trackTaskSession(session.session_id, issue.item_id)).toBe(issue.item_id);
    expect(() => trackTaskSession(session.session_id, other.item_id)).toThrow('different Issue');
    expect(loadTaskSession(session.session_id)?.work_item_id).toBe(issue.item_id);
  });

  it('recovers after Issue creation succeeds but saving the link is interrupted', () => {
    const session = startSession();
    const itemId = trackTaskSession(session.session_id);
    updateTaskSession(session.session_id, { work_item_id: undefined });
    expect(trackTaskSession(session.session_id)).toBe(itemId);
    expect(loadTaskSession(session.session_id)?.work_item_id).toBe(itemId);
  });

  it('rejects tracking across scope or through a mission task', () => {
    const session = startSession();
    const tenant = createWorkItem({
      title: 'Tenant Issue',
      description: 'Review',
      context: { tenant_slug: 'other-tenant' },
    });
    const mission = createWorkItem({
      title: 'Mission Issue',
      description: 'Review',
      context: { mission_id: 'MSN-OTHER' },
    });
    expect(() => requireTaskSessionWorkItem(tenant.item_id, session.project_context)).toThrow(
      'unavailable'
    );
    expect(() => trackTaskSession(session.session_id, mission.item_id)).toThrow('unavailable');
    expect(loadTaskSession(session.session_id)?.work_item_id).toBeUndefined();
  });
});
