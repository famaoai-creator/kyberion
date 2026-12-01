import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentExecutionScope } from '@agent/core/foundation';
import type { ProjectRecord } from '@agent/core/project/project-registry';
import {
  filterIntelligenceProjectChildren,
  filterIntelligenceProjects,
  readProjectManagementForViewer,
  readIntelligenceProjectAssets,
} from './project-management-data';

it('projects linked resources under the exact tenant, organization and Project without copying Vault refs', () => {
  const entry: ProjectRecord = {
    ...project('PRJ-A', 'acme'), status: 'active', organization_id: 'org-a', asset_ids: ['ASSET-A'],
  };
  const read = vi.fn(() => {
    expect(currentExecutionScope()).toMatchObject({
      tenantSlug: 'acme', organizationId: 'org-a', executionIdentity: { projectId: 'PRJ-A' },
    });
    return { repositories: [{ repo_id: 'R', kind: 'project-root' }], service_bindings: ['S'], vault_refs: ['V'] };
  });
  const result = readIntelligenceProjectAssets(entry, read);
  expect(result.service_bindings).toEqual(['S']);
  expect(result.repositories?.[0]?.repo_id).toBe('R');
  expect(result).not.toHaveProperty('vault_refs');
  expect(read).toHaveBeenCalledWith({ tenant_slug: 'acme', organization_id: 'org-a', project_id: 'PRJ-A' });
});

const ORIGINAL_PERSONA = process.env.KYBERION_BASE_ROLE;

afterEach(() => {
  if (ORIGINAL_PERSONA === undefined) delete process.env.KYBERION_BASE_ROLE;
  else process.env.KYBERION_BASE_ROLE = ORIGINAL_PERSONA;
});

function project(id: string, tenant: string): ProjectRecord {
  return { project_id: id, tenant_slug: tenant, tier: 'confidential' } as unknown as ProjectRecord;
}

describe('readProjectManagementForViewer', () => {
  it('rejects Phases and their seeds when only the Project ID matches', () => {
    const parent = project('PRJ-A', 'acme');
    const phase = { ...parent, track_id: 'TRK-VISIBLE' };
    const visible = { project_id: parent.project_id, track_id: phase.track_id, seed_id: 'ready' };
    const children = filterIntelligenceProjectChildren(
      [parent],
      [
        phase,
        { ...phase, track_id: 'TRK-FOREIGN', tenant_slug: 'globex' },
        { ...phase, track_id: 'TRK-OTHER-TIER', tier: 'public' },
      ] as never,
      [
        visible,
        { ...visible, track_id: 'TRK-FOREIGN', seed_id: 'foreign' },
        { ...visible, track_id: 'TRK-OTHER-TIER', seed_id: 'other-tier' },
      ] as never
    );
    expect(children).toEqual({ projectTracks: [phase], missionSeeds: [visible] });
  });
  it('publishes wait reasons only for a viewer authorized for both Project and organization', () => {
    const entry = { ...project('PRJ-A', 'acme'), organization_id: 'org-a' };
    const waits = [
      { item_id: 'item-b', predecessor_item_id: 'item-a', reason: 'acceptance_missing' },
      { item_id: 'item-d', predecessor_item_id: 'item-c', reason: 'convergence_reverted' },
    ];
    const read = vi.fn(() => ({ project: entry, lineage: {}, dependency_waits: waits }));
    const viewer = {
      role: 'localadmin',
      tenantSlugs: ['acme'],
      organizationIds: ['org-a'],
      projectIds: ['PRJ-A'],
    } as Parameters<typeof readProjectManagementForViewer>[2];
    expect(
      readProjectManagementForViewer([entry], read as never, viewer)[0]?.dependency_waits
    ).toEqual(waits);
    for (const denied of [
      { ...viewer!, tenantSlugs: ['another'] },
      { ...viewer!, organizationIds: ['org-b'] },
      { ...viewer!, projectIds: ['PRJ-B'] },
    ]) {
      expect(filterIntelligenceProjects([entry], denied)).toEqual([]);
      expect(readProjectManagementForViewer([entry], read as never, denied)).toEqual([]);
    }
    expect(read).toHaveBeenCalledOnce();
  });

  it('reads each view outside the worker project fence, bound to the project tenant', () => {
    // The server process runs as a worker; the ambient context would trip
    // assertWorkerProjectScope ([PROJECT_SCOPE_MISSING]) on every project.
    process.env.KYBERION_BASE_ROLE = 'worker';
    const seen: Array<{ id: string; role?: string; tenant?: string; worker: boolean }> = [];
    const views = readProjectManagementForViewer(
      [project('PRJ-A', 'acme'), project('PRJ-B', 'globex')],
      ((id: string) => {
        const scope = currentExecutionScope();
        seen.push({
          id,
          role: scope?.assumedRole,
          tenant: scope?.tenantSlug,
          // assertWorkerProjectScope keys off the bound persona (scopedPersona).
          worker: scope?.assumedBaseRole === 'worker',
        });
        return {
          project: { ...project(id, scope?.tenantSlug ?? ''), name: id },
          lineage: { tracks: [], tasks: [], missions: [] },
        };
      }) as never,
      { role: 'localadmin', tenantSlugs: 'all', organizationIds: 'all', projectIds: 'all' } as never
    );
    expect(views.map((view) => view.project.project_id)).toEqual(['PRJ-A', 'PRJ-B']);
    expect(seen).toEqual([
      { id: 'PRJ-A', role: 'sovereign_concierge', tenant: 'acme', worker: false },
      { id: 'PRJ-B', role: 'sovereign_concierge', tenant: 'globex', worker: false },
    ]);
  });
});
