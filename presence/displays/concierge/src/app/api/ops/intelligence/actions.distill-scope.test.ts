import { NextRequest } from 'next/server';
import type { ProjectRecord } from '@agent/core/project/project-registry';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  resolveLegacy: vi.fn(),
  update: vi.fn(),
  promote: vi.fn(),
  notify: vi.fn(),
  assetReferences: vi.fn(),
  managementAuth: vi.fn(),
}));
vi.mock('../../../../lib/ops/distill-candidate-scope', () => ({
  resolveReuseProposalForViewer: mocks.resolve,
  resolveDistillCandidateForViewer: mocks.resolveLegacy,
  DistillCandidateAmbiguityError: class extends Error {},
}));
vi.mock('../../../../lib/ops/intelligence-primitives', () => ({
  updateFacadeProposal: mocks.update,
  savePromotedMemoryRecord: mocks.promote,
  enqueueSurfaceNotification: mocks.notify,
}));
vi.mock('@agent/core/information-assets/catalog', () => ({
  listManagedProjectAssetReferences: mocks.assetReferences,
}));
vi.mock('../../../../lib/management-server', () => ({
  managementAuthorization: mocks.managementAuth,
}));
vi.mock('./intelligence-observation-data', () => ({
  buildLearnedNotificationText: () => '',
  resolveProjectRootPath: (project: ProjectRecord) => project.repositories?.[0]?.root_path ?? null,
}));
vi.mock('./intelligence-control-data', () => ({}));
import { INTELLIGENCE_ACTION_HANDLERS, projectRootForAction } from './actions';
import { DistillCandidateAmbiguityError } from '../../../../lib/ops/distill-candidate-scope';
import { parseChronosIntelligenceInput } from './intelligence-input';
const scope = {
  tier: 'confidential' as const,
  tenant_slug: 'acme',
  organization_id: 'org-a',
  project_id: 'proj-a',
  provenance_refs: ['recording:one'],
};
// D8: the proposal is a queue row decided on this page (`decided_via: concierge`).
const row = {
  candidate_id: 'DSC-TEST',
  title: 'private title',
  scope,
  status: 'proposed',
  record_kind: 'mission_seed',
  decided_via: 'concierge',
};
const spec = { recordKind: 'mission_seed' };
const { record_kind: _kind, decided_via: _via, ...promotedView } = row;
const resolvedViewer = {
  context: {
    role: 'localadmin' as const,
    source: 'token' as const,
    tenantSlugs: ['acme'],
    organizationIds: ['org-a'],
    projectIds: ['proj-a'],
    tierAccess: ['public' as const, 'confidential' as const],
  },
};
const run = (decision: 'archive' | 'promote' = 'archive') =>
  INTELLIGENCE_ACTION_HANDLERS.distill_candidate_decision(
    { action: 'distill_candidate_decision', candidateId: 'DSC-TEST', decision, tenant: 'acme' },
    resolvedViewer,
    'distill_candidate_decision'
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolve.mockReturnValue(row);
  mocks.resolveLegacy.mockReturnValue(null);
  mocks.update.mockImplementation((_spec, _id, patch) => ({ ...row, ...patch }));
  mocks.promote.mockReturnValue({ logicalPath: 'knowledge/confidential/acme/approved.md' });
});
describe('scoped distill decision', () => {
  it('archives with exact server-resolved scope without publishing its private title', async () => {
    expect((await run()).status).toBe(200);
    expect(mocks.resolve).toHaveBeenCalledWith('DSC-TEST', resolvedViewer.context, 'acme');
    expect(mocks.update).toHaveBeenCalledWith(spec, 'DSC-TEST', { status: 'archived' }, { scope });
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('notifies public proposals without admitting scoped content', async () => {
    const legacy = { ...row, scope: { tier: 'public' as const } };
    mocks.resolve.mockReturnValue(legacy);
    mocks.update.mockReturnValue({ ...legacy, status: 'archived' });
    expect((await run()).status).toBe(200);
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.notify.mock.calls[0][0]).not.toHaveProperty('scope');
  });
  it('promotes through the existing canonical publication guard and updates same scope', async () => {
    expect((await run('promote')).status).toBe(200);
    expect(mocks.promote).toHaveBeenCalledWith(promotedView, {
      executionRole: 'chronos_gateway',
    });
    expect(mocks.update).toHaveBeenCalledWith(
      spec,
      'DSC-TEST',
      { status: 'promoted', promoted_ref: 'knowledge/confidential/acme/approved.md' },
      { scope }
    );
  });
  it('keeps legacy records read-only history', async () => {
    mocks.resolve.mockReturnValue(null);
    mocks.resolveLegacy.mockReturnValue({ ...row, record_kind: undefined });
    expect((await run()).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('refuses proposals another facade decides', async () => {
    mocks.resolve.mockReturnValue({
      ...row,
      record_kind: 'background_review',
      decided_via: 'pnpm background-review',
    });
    const response = await run('promote');
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('pnpm background-review');
    expect(mocks.promote).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('does not mutate or notify when invisible', async () => {
    mocks.resolve.mockReturnValue(null);
    expect((await run()).status).toBe(404);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('returns conflict for ambiguous ids without writing', async () => {
    mocks.resolve.mockImplementation(() => {
      throw new DistillCandidateAmbiguityError('ambiguous');
    });
    expect((await run()).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each([{ owner_nhi: 'user:reviewer' }, { allowed_audience: ['user:reviewer'] }])(
    'does not widen restricted notifications %j',
    async (restriction) => {
      const restricted = { ...row, scope: { ...scope, ...restriction } };
      mocks.resolve.mockReturnValue(restricted);
      mocks.update.mockReturnValue({ ...restricted, status: 'archived' });
      expect((await run()).status).toBe(200);
      expect(mocks.notify).not.toHaveBeenCalled();
    }
  );
  it('does not notify or report success if the exact-scope update disappears', async () => {
    mocks.update.mockReturnValue(null);
    expect((await run()).status).toBe(409);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('preserves canonical promotion rejection without updating or notifying', async () => {
    mocks.promote.mockImplementation(() => {
      throw new Error('[LEARNING_APPROVAL_REQUIRED]');
    });
    await expect(run('promote')).rejects.toThrow('[LEARNING_APPROVAL_REQUIRED]');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('rejects client-supplied scope rather than trusting it', () => {
    expect(() =>
      parseChronosIntelligenceInput({
        action: 'distill_candidate_decision',
        candidateId: 'DSC-TEST',
        decision: 'archive',
        scope,
      })
    ).toThrow();
  });
});

describe('repository Asset for Project actions', () => {
  it('resolves the Asset in the Project scope through the authenticated owner path', async () => {
    const request = new NextRequest('http://localhost/api/ops/intelligence');
    const project = {
      project_id: 'PRJ-SEARCH',
      tenant_slug: 'acme',
      organization_id: 'org-a',
      tier: 'confidential',
      asset_ids: ['ASSET-REPO'],
    } as ProjectRecord;
    const authorization = { actorId: 'human:owner' };
    mocks.managementAuth.mockReturnValue(authorization);
    mocks.assetReferences.mockResolvedValue({
      repositories: [{ kind: 'project-root', root_path: 'src/search' }],
    });
    expect(await projectRootForAction(project, request)).toBe('src/search');
    expect(mocks.managementAuth).toHaveBeenCalledWith(request, 'acme');
    expect(mocks.assetReferences).toHaveBeenCalledWith(authorization, {
      tenant_slug: 'acme',
      organization_id: 'org-a',
      project_id: 'PRJ-SEARCH',
    });
  });

  it('refuses a linked root when the viewer cannot authorize the Asset read', async () => {
    const project = {
      project_id: 'PRJ-SEARCH',
      tenant_slug: 'acme',
      organization_id: 'org-a',
      tier: 'confidential',
      asset_ids: ['ASSET-REPO'],
      repositories: [{ kind: 'project-root', root_path: 'src/legacy' }],
    } as ProjectRecord;
    mocks.managementAuth.mockImplementationOnce(() => { throw new Error('unauthorized'); });
    mocks.assetReferences.mockClear();
    await expect(
      projectRootForAction(project, new NextRequest('http://localhost/api/ops/intelligence'))
    ).rejects.toThrow('unauthorized');
    expect(mocks.assetReferences).not.toHaveBeenCalled();
  });
});
