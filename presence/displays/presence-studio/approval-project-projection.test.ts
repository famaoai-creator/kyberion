import { describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '@agent/core/project/project-registry';
import { inferProjectIdForApprovalRecord } from './approval-project-projection.js';

const project: ProjectRecord = {
  project_id: 'PROJ-A', tier: 'confidential', tenant_slug: 'acme', organization_id: 'org-a',
  name: 'Delivery', summary: 'Delivery project', status: 'active',
  asset_ids: ['ASSET-SERVICE'], active_missions: ['MSN-DELIVERY'],
};
const scope = {
  tier: 'confidential', tenant_slug: 'acme', organization_id: 'org-a',
} as const;

describe('approval Project projection', () => {
  it('uses the approval Project after inline references have been removed', () => {
    expect(inferProjectIdForApprovalRecord({
      scope: { ...scope, scope_kind: 'project', project_id: project.project_id },
    }, () => [project])).toBe(project.project_id);
  });

  it('refuses differing tenant, organization or tier before linking a Mission', () => {
    const approval = { scope: { ...scope, scope_kind: 'mission' as const, mission_id: 'MSN-DELIVERY' } };
    expect(inferProjectIdForApprovalRecord(approval, () => [project])).toBe(project.project_id);
    for (const other of [
      { ...project, tenant_slug: 'other' },
      { ...project, organization_id: 'other' },
      { ...project, tier: 'public' as const },
    ]) expect(inferProjectIdForApprovalRecord(approval, () => [other])).toBeUndefined();
  });

  it('does not look up a Project from an unscoped request', () => {
    const read = vi.fn(() => [project]);
    expect(inferProjectIdForApprovalRecord({}, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});
