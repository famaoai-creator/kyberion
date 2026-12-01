import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  accept: vi.fn(),
  list: vi.fn(),
  resolveViewer: vi.fn(),
  resolveSelectedViewer: vi.fn(),
  decideBy: vi.fn(),
  execution: vi.fn((_role: string, fn: () => unknown, ..._scope: unknown[]) => fn()),
}));

vi.mock('../../../../lib/company-fanout-cache', () => ({
  withCompanyFanoutInvalidation: (handler: unknown) => handler,
}));
vi.mock('@agent/core/deliverable-inbox', async (original) => ({
  ...(await original<typeof import('@agent/core/deliverable-inbox')>()),
  acceptInboxEntryWithHumanReceipt: mocks.accept,
  listInboxEntries: mocks.list,
  markInboxEntry: vi.fn(),
}));
vi.mock('@agent/core/authority', () => ({
  withExecutionContext: mocks.execution,
}));
vi.mock('../../../../lib/api-guard', () => ({ requireConciergeMutationAccess: () => null }));
vi.mock('../../../../lib/viewer-context', () => ({
  resolveConciergeViewer: mocks.resolveViewer,
  conciergeErrorResponse: (error: unknown) => {
    throw error;
  },
}));
vi.mock('../../../../lib/selected-tenant', () => ({
  resolveConciergeSelectedViewer: mocks.resolveSelectedViewer,
}));
vi.mock('../../../../lib/personal-approval-server', () => ({
  withConciergePersonalInbox: vi.fn(),
}));
vi.mock('../../../../lib/front-desk-member', () => ({
  conciergeDecisionDenied: () => null,
  resolveConciergeDecidedBy: mocks.decideBy,
}));

import { ProjectDeliverableDecisionError } from '@agent/core/deliverable-inbox';
import { POST } from './route';

const scope = {
  tier: 'confidential',
  tenant_slug: 'company',
  organization_id: 'org',
  project_id: 'PRJ-SEARCH',
};
const viewer = {
  tierAccess: ['confidential'],
  tenantSlugs: ['company'],
  organizationIds: ['org'],
  projectIds: ['PRJ-SEARCH'],
};
const entry = { entry_id: 'INBOX-1', deliverable_id: 'DEL-SEARCH', scope, tenant_slug: 'company' };

function accept() {
  return POST(
    new NextRequest('http://localhost/api/outcomes/INBOX-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'accepted' }),
    }),
    { params: Promise.resolve({ id: 'INBOX-1' }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveViewer.mockReturnValue({ context: viewer });
  mocks.resolveSelectedViewer.mockReturnValue({ context: viewer, selection: { mode: 'tenant' } });
  mocks.list.mockReturnValue([entry]);
  mocks.decideBy.mockReturnValue({ id: 'user:owner' });
  mocks.accept.mockReturnValue({ ...entry, status: 'accepted' });
});

describe('project deliverable acceptance route', () => {
  it('passes the verified member and exact scope to acceptance', async () => {
    expect((await accept()).status).toBe(200);
    expect(mocks.execution).toHaveBeenNthCalledWith(
      2, 'sovereign_concierge', expect.any(Function), undefined, scope.tenant_slug,
      scope.organization_id, { projectId: scope.project_id, missionId: undefined, taskId: undefined }
    );
    expect(mocks.accept).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'user:owner', scope, entryId: 'INBOX-1' })
    );
  });

  it('requires a resolved member', async () => {
    mocks.decideBy.mockReturnValue(null);
    expect((await accept()).status).toBe(403);
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.execution).toHaveBeenCalledTimes(1);
  });

  it('accepts a visible company deliverable from the personal aggregate inbox', async () => {
    mocks.resolveSelectedViewer.mockReturnValue({
      viewer,
      context: { ...viewer, tenantSlugs: [] },
      selection: { mode: 'personal' },
    });
    expect((await accept()).status).toBe(200);
    expect(mocks.accept).toHaveBeenCalledWith(expect.objectContaining({ scope, actorId: 'user:owner' }));
  });

  it('conceals an out-of-scope company deliverable in the personal aggregate inbox', async () => {
    mocks.resolveSelectedViewer.mockReturnValue({
      viewer: { ...viewer, tenantSlugs: ['other'] },
      context: { ...viewer, tenantSlugs: [] },
      selection: { mode: 'personal' },
    });
    expect((await accept()).status).toBe(404);
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.execution).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['requirements', 409, 'api.outcome_requirements'],
    ['accepting_party', 403, 'api.outcome_accepting_party'],
    ['scope', 404, 'api.outcome_not_found'],
    ['closed', 409, 'api.outcome_already_accepted'],
  ] as const)('maps %s without returning internal details', async (reason, status, code) => {
    mocks.accept.mockImplementationOnce(() => {
      throw new ProjectDeliverableDecisionError(reason, 'internal detail');
    });
    const response = await accept();
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, code });
    expect(body.error).not.toContain('internal detail');
  });

  it('conceals a deliverable from a viewer outside its selected project', async () => {
    mocks.resolveSelectedViewer.mockReturnValue({
      context: { ...viewer, projectIds: ['PRJ-ELSEWHERE'] },
      selection: { mode: 'tenant' },
    });
    expect((await accept()).status).toBe(404);
    expect(mocks.accept).not.toHaveBeenCalled();
  });
});
