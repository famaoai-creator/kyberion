import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { ProjectManagementView } from '@agent/core/project/project-management';
import {
  loadProjectRecord,
  projectRecordPath,
  saveProjectRecord,
} from '@agent/core/project/project-registry';
import { memberProfilePath } from '@agent/core/organization/member-registry';
import { organizationProfilePath } from '@agent/core/organization/organization-profile';
import {
  createWorkItem,
  listWorkItems,
  updateWorkItem,
} from '@agent/core/workforce/work-coordination';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { fileProjectOuterLoop } from './project_outer_loop_filing.js';
import { responsiblePartyPatch } from '../project_controller.js';

const scope = {
  tier: 'confidential',
  tenant_slug: 'acme',
  organization_id: 'ops',
  project_id: 'PRJ-FILE',
} as const;
const passthrough = <T>(_id: string, fn: () => T): T => fn();
const member = (member_id: string, tenant_slug: string = scope.tenant_slug) =>
  JSON.stringify({
    member_id,
    display_name: member_id,
    status: 'active',
    memberships: [{ tenant_slug, role: 'operator' }],
    access_registrations: [],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  });
const organizationProfile = (accountable_human_resource_id: string) =>
  JSON.stringify({
    version: '1.0.0',
    organization_id: scope.organization_id,
    name: 'Ops',
    accountable_human_resource_id,
    mission_defaults: {},
    team_defaults: {},
    llm: {},
  });

function stubbed(responsible_party_id?: string) {
  const project = {
    ...scope,
    status: 'active' as const,
    name: 'Filing',
    summary: 'File improvement work',
    ...(responsible_party_id ? { responsible_party_id } : {}),
  };
  const context = {
    tenant_slug: scope.tenant_slug,
    organization_id: scope.organization_id,
    project_id: scope.project_id,
  };
  return {
    view: vi.fn(
      () =>
        ({
          project,
          missions: [],
          archived_missions: [],
          work_items: [{ item_id: 'WI-1', status: 'blocked', context }],
        }) as unknown as ProjectManagementView
    ),
    project: () => project,
    selectedScope: scope,
    organizationParty: () => undefined,
    member: (id: string) => ({
      member_id: id.replace(/^user:/, ''),
      display_name: id,
      status: 'active' as const,
      memberships: [{ tenant_slug: scope.tenant_slug, role: 'operator' as const }],
      access_registrations: [],
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    }),
    lock: passthrough,
    now: new Date('2026-12-04T00:00:00Z'),
  };
}

describe('project Outer Loop filing', () => {
  it('files nothing while no responsible party resolves', () => {
    const create = vi.fn();
    const list = vi.fn(() => []);
    const report = fileProjectOuterLoop(scope.project_id, { ...stubbed(), create, list });
    expect(report.admission).toMatchObject({ status: 'held', filing: 'held' });
    expect(report.filing).toEqual({ status: 'held', items: [] });
    expect(create).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('refuses a scope mismatch before filing', () => {
    const create = vi.fn();
    expect(() =>
      fileProjectOuterLoop(scope.project_id, {
        ...stubbed('user:lead'),
        selectedScope: { ...scope, organization_id: 'other' },
        create,
      })
    ).toThrow('matching');
    expect(create).not.toHaveBeenCalled();
  });

  it('files a backlog item with typed context assigned to the resolved party', () => {
    const create = vi.fn((input: Parameters<typeof createWorkItem>[0]) => ({
      item_id: 'WI-FILED',
      ...input,
    })) as unknown as typeof createWorkItem;
    const report = fileProjectOuterLoop(scope.project_id, {
      ...stubbed('user:lead'),
      create,
      list: () => [],
    });
    expect(report.filing).toEqual({
      status: 'filed',
      items: [{ rule_id: 'blocked_work', disposition: 'filed', work_item_id: 'WI-FILED' }],
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'backlog',
        assigneeUserId: 'user:lead',
        projectId: scope.project_id,
        sourceRef: 'project-outer-loop:PRJ-FILE:blocked_work',
        context: {
          tenant_slug: 'acme',
          organization_id: 'ops',
          project_id: 'PRJ-FILE',
          work_shape: 'routine_operation',
        },
      })
    );
    expect(create).toHaveBeenCalledWith(expect.not.objectContaining({ labels: expect.anything() }));
  });

  it('files from the organization profile, deduplicates open items and never starts them', () => {
    const rootDir = pathResolver.sharedTmp('project-loop-filing-' + randomUUID());
    const project = {
      ...scope,
      status: 'active',
      name: 'Filing',
      summary: 'Project inheriting its organization responsibility.',
    } as const;
    try {
      safeWriteFile(projectRecordPath(project.project_id, rootDir), JSON.stringify(project));
      safeWriteFile(
        organizationProfilePath(scope.tenant_slug, scope.organization_id, rootDir),
        organizationProfile('user:ops-lead')
      );
      safeWriteFile(memberProfilePath('ops-lead', { rootDir }), member('ops-lead'));
      const context = {
        tenant_slug: scope.tenant_slug,
        organization_id: scope.organization_id,
        project_id: scope.project_id,
      };
      createWorkItem({
        title: 'Stuck change',
        description: 'Waiting on a vendor.',
        status: 'blocked',
        projectId: scope.project_id,
        context,
        rootDir,
      });
      const deps = { rootDir, selectedScope: scope, lock: passthrough };

      const first = fileProjectOuterLoop(scope.project_id, deps);
      expect(first.admission).toMatchObject({
        filing: 'ready',
        responsible_party: { party_id: 'user:ops-lead', source: 'organization' },
      });
      expect(first.filing.items).toEqual([
        expect.objectContaining({ rule_id: 'blocked_work', disposition: 'filed' }),
      ]);
      const filedId = first.filing.items[0].work_item_id;
      const filed = listWorkItems({}, { rootDir }).find((item) => item.item_id === filedId)!;
      expect(filed).toMatchObject({
        status: 'backlog',
        assignee_user_id: 'user:ops-lead',
        context: { ...context, work_shape: 'routine_operation' },
      });
      expect(filed.lease_id).toBeUndefined();
      expect(filed.claimed_by_peer_id).toBeUndefined();
      expect(filed.attempts ?? []).toEqual([]);

      // Re-running reuses the open item; the filed item is not itself observed as work.
      const second = fileProjectOuterLoop(scope.project_id, deps);
      expect(second.observed_work_items).toBe(1);
      expect(second.filing.items).toEqual([
        { rule_id: 'blocked_work', disposition: 'existing', work_item_id: filedId },
      ]);
      expect(listWorkItems({}, { rootDir })).toHaveLength(2);

      // Once the responsible party closes it, a recurrence is filed again.
      updateWorkItem({ itemId: filedId, status: 'done', rootDir });
      const third = fileProjectOuterLoop(scope.project_id, deps);
      expect(third.filing.items[0]).toMatchObject({ disposition: 'filed' });
      expect(third.filing.items[0].work_item_id).not.toBe(filedId);
    } finally {
      safeRmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('holds when the organization profile only carries the onboarding placeholder', () => {
    const rootDir = pathResolver.sharedTmp('project-loop-filing-' + randomUUID());
    try {
      safeWriteFile(
        projectRecordPath(scope.project_id, rootDir),
        JSON.stringify({ ...scope, status: 'active', name: 'Filing', summary: 'Placeholder.' })
      );
      safeWriteFile(
        organizationProfilePath(scope.tenant_slug, scope.organization_id, rootDir),
        organizationProfile('human:operator')
      );
      const report = fileProjectOuterLoop(scope.project_id, {
        rootDir,
        selectedScope: scope,
        lock: passthrough,
      });
      expect(report.admission).toMatchObject({ status: 'held', filing: 'held' });
      expect(listWorkItems({}, { rootDir })).toEqual([]);
    } finally {
      safeRmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('holds when the organization party is not an active member of the tenant', () => {
    const rootDir = pathResolver.sharedTmp('project-loop-filing-' + randomUUID());
    try {
      safeWriteFile(
        projectRecordPath(scope.project_id, rootDir),
        JSON.stringify({ ...scope, status: 'active', name: 'Filing', summary: 'Outsider.' })
      );
      safeWriteFile(
        organizationProfilePath(scope.tenant_slug, scope.organization_id, rootDir),
        organizationProfile('user:outsider')
      );
      safeWriteFile(memberProfilePath('outsider', { rootDir }), member('outsider', 'elsewhere'));
      const report = fileProjectOuterLoop(scope.project_id, {
        rootDir,
        selectedScope: scope,
        lock: passthrough,
      });
      expect(report.admission).toMatchObject({
        status: 'held',
        reason: 'project_responsible_party_unresolved',
        unresolved_party: { party_id: 'user:outsider', problem: 'not_active_member' },
      });
      expect(listWorkItems({}, { rootDir })).toEqual([]);
    } finally {
      safeRmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('validates the override on update and clears it back to the organization', async () => {
    await expect(
      responsiblePartyPatch(['--responsible-party', 'agent:me'], scope.project_id)
    ).rejects.toThrow('human principal');
    await expect(
      responsiblePartyPatch(
        ['--responsible-party', 'user:lead', '--clear-responsible-party'],
        scope.project_id
      )
    ).rejects.toThrow('either');
    const clear = await responsiblePartyPatch(['--clear-responsible-party'], scope.project_id);
    expect(clear).toEqual({ responsible_party_id: undefined });

    // The facade merges the patch over the record; the cleared key is not persisted.
    const rootDir = pathResolver.sharedTmp('project-loop-filing-' + randomUUID());
    try {
      const record = {
        ...scope,
        status: 'active' as const,
        name: 'Filing',
        summary: 'Cleared override.',
        responsible_party_id: 'user:lead',
      };
      saveProjectRecord({ ...record, ...clear }, { rootDir });
      const saved = loadProjectRecord(scope.project_id, { rootDir })!;
      expect(saved).not.toHaveProperty('responsible_party_id');
      const organizationParty = vi.fn(() => 'user:org-lead');
      const report = fileProjectOuterLoop(scope.project_id, {
        ...stubbed(),
        project: () => saved,
        organizationParty,
        create: vi.fn(() => ({ item_id: 'WI-ORG' })) as never,
        list: () => [],
      });
      expect(report.admission).toMatchObject({
        filing: 'ready',
        responsible_party: { party_id: 'user:org-lead', source: 'organization' },
      });
    } finally {
      safeRmSync(rootDir, { recursive: true, force: true });
    }
  });
});
