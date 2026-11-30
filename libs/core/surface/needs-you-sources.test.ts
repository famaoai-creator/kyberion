import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  project: vi.fn(),
  approvals: vi.fn(),
  inbox: vi.fn(),
  notifications: vi.fn(),
  memory: vi.fn(),
  hygiene: vi.fn(),
}));

vi.mock('../project/project-registry.js', () => ({ loadProjectRecord: mocks.project }));
vi.mock('../governance/approval-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/approval-store.js')>()),
  listApprovalRequests: mocks.approvals,
}));
// approval-store-reader defines these; its importers bypass the facade.
vi.mock('../governance/approval-store-reader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../governance/approval-store-reader.js')>()),
  listApprovalRequests: mocks.approvals,
}));
vi.mock('../task/deliverable-inbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../task/deliverable-inbox.js')>()),
  listInboxEntries: mocks.inbox,
}));
vi.mock('./surface-ux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./surface-ux.js')>()),
  listSurfaceNotificationsAcrossChannels: mocks.notifications,
}));
vi.mock('../knowledge/memory-promotion-queue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../knowledge/memory-promotion-queue.js')>()),
  listMemoryPromotionCandidates: mocks.memory,
}));
vi.mock('../mission/mission-hygiene.js', () => ({ collectMissionHygieneReport: mocks.hygiene }));

import { readNeedsYouFailures, readNeedsYouSources } from './needs-you-sources.js';
import { buildNeedsYouQueue } from './needs-you.js';
import { createProjectDeliverableProjection } from './ceo-surface-summary.js';
import type { DeliverableInboxEntry } from '../task/deliverable-inbox.js';

function record(id: string, scope: Record<string, string> | undefined) {
  return {
    id,
    kind: 'mission_gate',
    channel: 'external-operation',
    storageChannel: 'external-operation',
    title: `Approval required: ${id}`,
    summary: '',
    status: 'pending',
    requestedBy: 'agent:planner',
    requestedAt: '2026-11-05T10:00:00.000Z',
    ...(scope ? { scope } : {}),
  };
}

const viewer = {
  role: 'readonly' as const,
  tenantSlugs: ['famao-ai'],
  organizationIds: 'all' as const,
  projectIds: 'all' as const,
  tierAccess: ['confidential', 'public'],
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.inbox.mockReturnValue([]);
  mocks.notifications.mockReturnValue([]);
  mocks.memory.mockReturnValue([]);
  mocks.hygiene.mockReturnValue({ abandoned: [], stale: [] });
});

describe('default needs-you reader (MCP)', () => {
  it('projects scoped project criteria and withholds acceptance while evidence is missing', () => {
    mocks.approvals.mockReturnValue([]);
    const scope = {
      tier: 'confidential',
      tenant_slug: 'famao-ai',
      project_id: 'PRJ-SEARCH',
      organization_id: 'org',
    };
    const submission = {
      ...scope,
      scope,
      entry_id: 'inbox-search',
      deliverable_id: 'DEL-SEARCH',
      phase_id: 'TRK-SEARCH',
      title: 'Improve search',
      summary: '',
      artifact_paths: ['artifact:report'],
      updated_at: '2026-11-05T10:00:00Z',
      status: 'unread',
    };
    mocks.project.mockReturnValue({
      ...scope,
      deliverables: [
        {
          deliverable_id: 'DEL-SEARCH',
          accepting_actor_id: 'user:owner',
          outcome: { success_criteria: ['Matches archive', 'Respects custody'] },
        },
      ],
    });
    mocks.inbox.mockReturnValue([
      {
        ...submission,
        criterion_evidence: [{ criterion: 'Matches archive', evidence_refs: ['artifact:check'] }],
      },
    ]);
    const [item] = buildNeedsYouQueue(readNeedsYouSources(viewer), { viewer });
    expect(item?.outcome?.project_deliverable?.phase_id).toBe('TRK-SEARCH');
    expect(item?.outcome?.project_deliverable?.criteria).toEqual([
      { criterion: 'Matches archive', evidence_refs: ['artifact:check'] },
      { criterion: 'Respects custody', evidence_refs: [] },
    ]);
    expect(item?.actions).not.toContain('approve');
    expect(item?.actions).toContain('request_changes');
    expect(mocks.project).toHaveBeenCalledTimes(1);
    const visible = readNeedsYouSources(viewer);
    for (const [actor, expected] of [['user:owner', true], ['user:other', false]] as const) {
      const [entry] = mocks.inbox();
      const project_deliverable = createProjectDeliverableProjection(() => actor)(entry as DeliverableInboxEntry);
      expect(project_deliverable?.can_review).toBe(expected);
      const [projected] = buildNeedsYouQueue({
        ...visible,
        outcomes: [{ ...visible.outcomes[0], project_deliverable }],
      }, { viewer });
      expect(projected.actions.includes('request_changes')).toBe(expected);
      expect(projected.actions.includes('reject')).toBe(expected);
    }

    mocks.project.mockClear();
    const otherProjectViewer = { ...viewer, projectIds: ['PRJ-OTHER'] };
    expect(readNeedsYouSources(otherProjectViewer).outcomes).toEqual([]);
    expect(mocks.project).not.toHaveBeenCalled();
  });

  it('preserves owner and audience through the actual source-to-queue assembly', () => {
    mocks.approvals.mockReturnValue([]);
    const base = {
      source_type: 'mission',
      source_ref: 'mission:owner',
      proposed_memory_kind: 'heuristic',
      summary: 'owned',
      evidence_refs: [],
      sensitivity_tier: 'confidential',
      ratification_required: false,
      status: 'queued',
      queued_at: '2026-11-05T10:00:00Z',
    };
    mocks.memory.mockReturnValue([
      { ...base, candidate_id: 'own', scope: { tier: 'public', owner_nhi: 'owner' } },
      { ...base, candidate_id: 'other', scope: { tier: 'public', owner_nhi: 'other' } },
      {
        ...base,
        candidate_id: 'shared',
        scope: {
          tier: 'public',
          owner_nhi: 'other',
          allowed_audience: ['peer'],
        },
      },
    ]);
    mocks.inbox.mockReturnValue([
      {
        entry_id: 'owned-outcome',
        title: 'Outcome',
        summary: '',
        artifact_paths: [],
        status: 'unread',
        updated_at: '2026-11-05T10:00:00Z',
        owner_nhi: 'owner',
      },
    ]);
    mocks.notifications.mockReturnValue([
      {
        id: 'owned-failure',
        status: 'failed',
        surface: 'presence',
        title: 'Failure',
        created_at: '2026-11-05T10:00:00Z',
        scope: { tier: 'confidential', owner_nhi: 'owner' },
      },
    ]);
    const owner = { ...viewer, principalId: 'owner', includeUntenanted: false };
    const data = readNeedsYouSources(owner);
    const queue = buildNeedsYouQueue(data, { viewer: owner });
    expect(queue.map((item) => item.reason).sort()).toEqual(['failure', 'knowledge', 'review']);
    expect(queue.every((item) => item.owner_nhi === 'owner')).toBe(true);
    expect(buildNeedsYouQueue(data, { viewer: owner, narrowing: { tenant: 'famao-ai' } })).toEqual(
      []
    );
    const peer = { ...owner, principalId: 'peer' };
    const shared = buildNeedsYouQueue(readNeedsYouSources(peer), { viewer: peer });
    expect(shared).toHaveLength(1);
    expect(shared[0]?.knowledge?.id).toBe('shared');
    const stranger = { ...owner, principalId: 'stranger', tenantSlugs: 'all' as const };
    expect(buildNeedsYouQueue(readNeedsYouSources(stranger), { viewer: stranger })).toEqual([]);
  });
  it('admits owner and audience knowledge by authenticated identity, never all-tenant scope', () => {
    mocks.approvals.mockReturnValue([]);
    const candidate = {
      candidate_id: 'owned',
      source_type: 'mission',
      source_ref: 'mission:owned',
      proposed_memory_kind: 'heuristic',
      summary: 'owned',
      evidence_refs: [],
      sensitivity_tier: 'public',
      ratification_required: false,
      status: 'queued',
      queued_at: '2026-11-05T10:00:00Z',
      scope: { tier: 'public', owner_nhi: 'owner' },
    };
    mocks.memory.mockReturnValue([candidate]);
    expect(readNeedsYouSources({ ...viewer, principalId: 'owner' }).knowledge).toHaveLength(1);
    expect(
      readNeedsYouSources({ ...viewer, principalId: 'owner', organizationIds: ['org-a'] }).knowledge
    ).toHaveLength(0);
    expect(
      readNeedsYouSources({ ...viewer, principalId: 'owner', projectIds: ['project-a'] }).knowledge
    ).toHaveLength(0);
    mocks.memory.mockReturnValue([
      { ...candidate, scope: { ...candidate.scope, allowed_audience: ['peer'] } },
    ]);
    expect(readNeedsYouSources({ ...viewer, principalId: 'owner' }).knowledge).toHaveLength(0);
    expect(readNeedsYouSources({ ...viewer, principalId: 'peer' }).knowledge).toHaveLength(1);
    expect(readNeedsYouSources({ ...viewer, tenantSlugs: 'all' }).knowledge).toHaveLength(0);
  });
  it('admits only approvals in the viewer tenant and tier, never personal ones', () => {
    mocks.approvals.mockReturnValue([
      record('mine', { tenant_slug: 'famao-ai', tier: 'confidential' }),
      record('other', { tenant_slug: 'acme', tier: 'confidential' }),
      record('personal', { tier: 'personal' }),
      record('unscoped', undefined),
      record('public', { tier: 'public' }),
    ]);
    const data = readNeedsYouSources(viewer);
    expect(data.approvals.map((item) => item.id).sort()).toEqual(['mine', 'public']);
    expect(mocks.approvals).toHaveBeenCalledWith({ status: 'pending' });
  });

  it('reads only open deliverable entries of the viewer tenant', () => {
    mocks.approvals.mockReturnValue([]);
    mocks.inbox.mockReturnValue([
      {
        entry_id: 'e1',
        title: 't',
        summary: '',
        artifact_paths: [],
        status: 'unread',
        updated_at: '',
        created_at: '',
        tenant_slug: 'famao-ai',
      },
      {
        entry_id: 'e2',
        title: 't',
        summary: '',
        artifact_paths: [],
        status: 'unread',
        updated_at: '',
        created_at: '',
        tenant_slug: 'acme',
      },
    ]);
    expect(readNeedsYouSources(viewer).outcomes.map((item) => item.entry_id)).toEqual(['e1']);
  });

  it('keeps the queue readable when one store fails', () => {
    mocks.approvals.mockImplementation(() => {
      throw new Error('store down');
    });
    const data = readNeedsYouSources(viewer);
    expect(data.approvals).toEqual([]);
    expect(data.outcomes).toEqual([]);
  });
});

describe('readNeedsYouFailures (review M2)', () => {
  function failure(index: number, extra: Record<string, unknown> = {}) {
    return {
      status: 'failed',
      surface: 'presence',
      title: `Broke ${index}`,
      created_at: `2026-11-05T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
      scope: { tenant_slug: 'famao-ai', tier: 'confidential' },
      ...extra,
    };
  }

  it('is uncapped and gives different id-less failures different, stable ids', () => {
    const notifications = Array.from({ length: 25 }, (_, index) => failure(index));
    mocks.notifications.mockReturnValue(notifications);
    const first = readNeedsYouFailures(viewer);
    expect(first).toHaveLength(25);
    expect(new Set(first.map((item) => item.id)).size).toBe(25);
    mocks.notifications.mockReturnValue([...notifications].reverse());
    const again = readNeedsYouFailures(viewer);
    expect(new Set(again.map((item) => item.id))).toEqual(new Set(first.map((item) => item.id)));
  });

  it('admits the personal tier only for an authenticated caller', () => {
    mocks.notifications.mockReturnValue([
      failure(1, { scope: { tenant_slug: 'famao-ai', tier: 'personal' } }),
    ]);
    const owner = { ...viewer, tierAccess: ['personal', 'confidential', 'public'] };
    expect(readNeedsYouFailures(owner)).toHaveLength(0);
    expect(readNeedsYouFailures(owner, { includePersonal: true })).toHaveLength(1);
  });

  it('admits untenanted and legacy unscoped failures only for a viewer that admits untenanted records', () => {
    mocks.notifications.mockReturnValue([
      failure(1, { scope: { tier: 'confidential' } }),
      {
        status: 'failed',
        surface: 'presence',
        title: 'Legacy',
        created_at: '2026-11-05T11:00:00Z',
      },
      failure(2, { scope: { tenant_slug: 'other-co', tier: 'confidential' } }),
    ]);
    const system = { ...viewer, tenantSlugs: [] as string[] };
    expect(readNeedsYouFailures(system)).toHaveLength(0);
    const admitted = readNeedsYouFailures({ ...system, includeUntenanted: true });
    expect(admitted.map((item) => item.title).sort()).toEqual(['Broke 1', 'Legacy']);
    // Never widens the tenant set: another company's failure stays out.
    expect(admitted.some((item) => item.tenant_slug === 'other-co')).toBe(false);
  });
});
