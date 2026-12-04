import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { ProjectManagementView } from '@agent/core/project/project-management';
import { projectRecordPath } from '@agent/core/project/project-registry';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync, safeWriteFile } from '@agent/core/secure-io';
import { previewProjectOuterLoop } from './project_outer_loop_preview.js';

const scope = { tier: 'confidential', tenant_slug: 'acme', project_id: 'PRJ-LOOP' } as const;

function fixture(status: ProjectManagementView['project']['status'] = 'active') {
  const project = { ...scope, status, name: 'Loop', summary: 'Improve operations' };
  const context = { tenant_slug: scope.tenant_slug, project_id: scope.project_id };
  const view = vi.fn(
    () =>
      ({
        project,
        missions: [],
        archived_missions: [],
        work_items: [
          { item_id: 'WI-1', status: 'blocked', context },
          { item_id: 'WI-2', status: 'review', context },
          { item_id: 'WI-OTHER', status: 'blocked', context: { ...context, tenant_slug: 'other' } },
          {
            item_id: 'WI-ORG',
            status: 'blocked',
            context: { ...context, organization_id: 'other' },
          },
          {
            item_id: 'WI-MISSION',
            status: 'blocked',
            context: { ...context, mission_id: 'hidden' },
          },
          { item_id: 'WI-LEGACY', status: 'review', project_id: scope.project_id },
        ],
      }) as unknown as ProjectManagementView
  );
  return {
    view,
    project: () => project,
    selectedScope: scope,
    now: new Date('2026-11-22T00:00:00Z'),
  };
}

describe('project Outer Loop preview', () => {
  it('adds a candidate for a failing scheduled dependency and keeps admission held', () => {
    const deps = fixture();
    const ref = 'knowledge/confidential/acme/pipelines/check.json';
    const schedules = vi.fn(() => [
      {
        schedule_id: 'check',
        pipeline_ref: ref,
        relationship: 'scheduled_dependency' as const,
        registration: 'enabled',
        execution_eligibility: 'chronos_policy_unobserved',
        last_result: 'failed' as const,
        timing_due: false,
        potentially_due: false,
        status: 'failing',
        last_run_at: null,
      },
    ]);
    const report = previewProjectOuterLoop(scope.project_id, {
      ...deps,
      project: () => ({ ...deps.project(), pipeline_refs: [ref] }),
      schedules,
    });
    expect(schedules).toHaveBeenCalledWith(
      expect.objectContaining(scope),
      [ref],
      expect.anything()
    );
    expect(report.admission.status).toBe('held');
    expect(report.candidates).toContainEqual(
      expect.objectContaining({
        rule_id: 'failing_pipeline_schedules',
        evidence_refs: ['schedule:check'],
      })
    );
  });
  it('reads a real standalone Project record in an isolated workspace', () => {
    const rootDir = pathResolver.sharedTmp('project-loop-preview-' + randomUUID());
    const project = {
      project_id: 'PRJ-PREVIEW',
      tier: 'public',
      status: 'active',
      name: 'Preview',
      summary: 'Project without an organization.',
    } as const;
    try {
      safeWriteFile(projectRecordPath(project.project_id, rootDir), JSON.stringify(project));
      expect(
        previewProjectOuterLoop(project.project_id, {
          rootDir,
          selectedScope: { tier: 'public', project_id: project.project_id },
        })
      ).toMatchObject({ status: 'observation_only', policy_scope: 'unbound', candidates: [] });
    } finally {
      safeRmSync(rootDir, { recursive: true, force: true });
    }
  });
  it('observes an organization-less project and keeps admission held', () => {
    expect(previewProjectOuterLoop(scope.project_id, fixture())).toMatchObject({
      scope,
      status: 'observation_only',
      policy_scope: 'tenant',
      admission: {
        status: 'held',
        reason: 'project_responsibility_binding_required',
        required: ['project_responsibility_binding'],
        filing: 'held',
        execution: { status: 'held', required: ['applicable_budget', 'operation_approval_policy'] },
      },
      candidates: [
        { rule_id: 'blocked_work', count: 1, evidence_refs: ['workitem:WI-1'] },
        { rule_id: 'waiting_review', count: 1, evidence_refs: ['workitem:WI-2'] },
      ],
    });
  });

  const activeMember = (
    tenant: string = scope.tenant_slug,
    status: 'active' | 'suspended' = 'active'
  ) =>
    vi.fn((id: string) => ({
      member_id: id.replace(/^user:/, ''),
      display_name: id,
      status,
      memberships: [{ tenant_slug: tenant, role: 'operator' as const }],
      access_registrations: [],
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    }));

  it('resolves the responsible party from the project before its organization', () => {
    const deps = fixture();
    const organizationParty = vi.fn(() => 'user:org-lead');
    const member = activeMember();
    const own = previewProjectOuterLoop(scope.project_id, {
      ...deps,
      project: () => ({ ...deps.project(), responsible_party_id: 'user:project-lead' }),
      organizationParty,
      member,
    });
    expect(own.admission).toMatchObject({
      status: 'filing',
      filing: 'ready',
      responsible_party: { party_id: 'user:project-lead', source: 'project' },
      execution: { status: 'held' },
    });
    expect(organizationParty).not.toHaveBeenCalled();
    expect(
      previewProjectOuterLoop(scope.project_id, { ...deps, organizationParty, member }).admission
    ).toMatchObject({
      filing: 'ready',
      responsible_party: { party_id: 'user:org-lead', source: 'organization' },
    });
  });

  it.each([
    ['agent:me', 'not_human_principal'],
    ['kyberion://agent/acme/helper', 'not_human_principal'],
    ['human:operator', 'not_human_principal'],
    ['user:ghost', 'not_active_member'],
  ])(
    'holds filing for a project override %s that is not an active human member',
    (party, problem) => {
      const deps = fixture();
      const organizationParty = vi.fn(() => 'user:org-lead');
      const report = previewProjectOuterLoop(scope.project_id, {
        ...deps,
        project: () => ({ ...deps.project(), responsible_party_id: party }),
        organizationParty,
        member: () => null,
      });
      expect(report.admission).toMatchObject({
        status: 'held',
        reason: 'project_responsible_party_unresolved',
        filing: 'held',
        unresolved_party: { party_id: party, source: 'project', problem },
      });
      // An invalid override never silently falls back to the organization.
      expect(organizationParty).not.toHaveBeenCalled();
    }
  );

  it('holds filing for an organization party that is suspended or outside the tenant', () => {
    const deps = fixture();
    for (const member of [activeMember('other'), activeMember(scope.tenant_slug, 'suspended')])
      expect(
        previewProjectOuterLoop(scope.project_id, {
          ...deps,
          organizationParty: () => 'user:org-lead',
          member,
        }).admission
      ).toMatchObject({
        status: 'held',
        reason: 'project_responsible_party_unresolved',
        unresolved_party: {
          party_id: 'user:org-lead',
          source: 'organization',
          problem: 'not_active_member',
        },
      });
  });

  it('still counts real work whose metadata forges the loop tag', () => {
    const deps = fixture();
    const context = { tenant_slug: scope.tenant_slug, project_id: scope.project_id };
    const forged = { project_outer_loop: { rule_id: 'blocked_work' } };
    const view = vi.fn(() => ({
      ...deps.view(),
      work_items: [
        { item_id: 'WI-FORGED', status: 'blocked', context, metadata: forged },
        {
          item_id: 'WI-WRONG-RULE',
          status: 'blocked',
          context,
          source_ref: `project-outer-loop:${scope.project_id}:waiting_review`,
          metadata: forged,
        },
        {
          item_id: 'WI-FILED',
          status: 'blocked',
          context,
          source_ref: `project-outer-loop:${scope.project_id}:blocked_work`,
          metadata: forged,
        },
      ],
    })) as unknown as typeof deps.view;
    const report = previewProjectOuterLoop(scope.project_id, { ...deps, view });
    expect(report.observed_work_items).toBe(2);
    expect(report.candidates).toEqual([
      expect.objectContaining({
        rule_id: 'blocked_work',
        evidence_refs: ['workitem:WI-FORGED', 'workitem:WI-WRONG-RULE'],
      }),
    ]);
  });

  it('refuses a foreign selection before collecting any work', () => {
    const deps = fixture();
    expect(() =>
      previewProjectOuterLoop(scope.project_id, {
        ...deps,
        selectedScope: { ...scope, tenant_slug: 'other' },
      })
    ).toThrow('matching');
    expect(deps.view).not.toHaveBeenCalled();
  });

  it('waits when a project is paused', () => {
    expect(previewProjectOuterLoop(scope.project_id, fixture('paused'))).toMatchObject({
      status: 'awaiting_active_project',
      candidates: [],
    });
  });
});
