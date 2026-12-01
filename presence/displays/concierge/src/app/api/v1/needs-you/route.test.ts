import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  resolveViewer: vi.fn(),
  readHome: vi.fn(),
  hygiene: vi.fn(),
  memory: vi.fn(),
  failures: vi.fn(),
  gates: vi.fn(),
}));

vi.mock('../../../../lib/viewer-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/viewer-context')>()),
  resolveConciergeViewer: mocks.resolveViewer,
}));
vi.mock('../../../../lib/headless-projections', () => ({ readConciergeHome: mocks.readHome }));
vi.mock('../../../../lib/hygiene-server', () => ({ listHygieneInquiries: mocks.hygiene }));
// Browser-operator jobs live on disk; keep the route suite hermetic.
vi.mock('../../../../lib/operator-gates-server', () => ({
  listConciergeOperatorGates: mocks.gates,
}));
vi.mock('@agent/core/organization/tenant-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/organization/tenant-registry')>()),
  listTenantProfileSlugs: () => ['acme', 'famao-ai'],
}));
vi.mock('@agent/core/surface/needs-you-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/surface/needs-you-sources')>()),
  readNeedsYouFailures: mocks.failures,
}));
vi.mock('@agent/core/knowledge/memory-promotion-queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/knowledge/memory-promotion-queue')>()),
  listMemoryPromotionCandidates: mocks.memory,
}));

import { GET as LIST } from './route.js';
import { GET as SUMMARY } from './summary/route.js';
import { GET as CATCH_ALL } from '../[...operation]/route.js';
import {
  COMPANY_FANOUT_TTL_MS,
  invalidateCompanyFanoutCache,
  withCompanyFanoutInvalidation,
} from '../../../../lib/company-fanout-cache.js';

function viewer(tenantSlugs: string[] | 'all') {
  return {
    role: 'localadmin',
    tenantSlugs,
    organizationIds: 'all',
    projectIds: 'all',
    tierAccess: ['confidential', 'public'],
    source: 'token',
    principalId: 'human:test',
  };
}

function approval(id: string, tenant: string, groupKey = id) {
  return {
    id,
    channel: 'external-operation',
    storage_channel: 'external-operation',
    title: `Approval ${id}`,
    reason: '',
    requested_at: '2026-11-05T10:00:00.000Z',
    tenant_slug: tenant,
    organization_id: tenant,
    brief: {
      ask: { text: `Ask ${id}` },
      why: [],
      onApprove: { text: 'a' },
      onReject: { text: 'r' },
      ifSilent: { text: 's' },
      requester: { key: 'ux_a_actor_agent', params: { name: 'Planner' } },
      state: 'pending',
      groupKey,
      details: [],
    },
  };
}

function request(query = ''): NextRequest {
  return new NextRequest(`http://127.0.0.1:3272/api/v1/needs-you${query}`);
}

beforeEach(() => {
  // Pin "now" near the fixture requested_at (2026-11-05T10:00Z): overdue is
  // computed against the real clock (NEEDS_YOU_OVERDUE_AFTER_MS = 3 days), so
  // an unpinned test silently flips as wall time advances.
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
  invalidateCompanyFanoutCache();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.hygiene.mockReturnValue([]);
  mocks.memory.mockReturnValue([]);
  mocks.failures.mockReturnValue([]);
  mocks.gates.mockReturnValue([]);
  // A reader that returns too much: the builder must still drop what the viewer cannot see.
  mocks.readHome.mockReturnValue({
    approval_queue: [
      approval('f1', 'famao-ai', 'same'),
      approval('f2', 'famao-ai', 'same'),
      approval('a1', 'acme'),
    ],
    outcome_feed: [],
    exception_feed: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/v1/needs-you/summary', () => {
  it('counts within the server-resolved viewer scope, folded groups once', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai']) });
    const response = await SUMMARY(request('/summary'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      ok: true,
      total: 1,
      overdue: 0,
      oldestWaitingSince: '2026-11-05T10:00:00.000Z',
      byReason: { approval: 1, decision: 0, review: 0, knowledge: 0, clarification: 0, failure: 0 },
      byGateKind: { approval_pending: 1 },
    });
    expect(mocks.readHome.mock.calls[0]![0].tenantSlugs).toEqual(['famao-ai']);
  });

  it('a client tenant narrows the viewer', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai', 'acme']) });
    const body = await (await SUMMARY(request('/summary?tenant=acme'))).json();
    expect(body.total).toBe(1);
    expect(mocks.readHome.mock.calls[0]![0].tenantSlugs).toEqual(['acme']);
  });

  it('a client tenant outside the viewer never widens it', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai']) });
    const response = await SUMMARY(request('/summary?organization_id=acme-org&tenant=famao-ai'));
    // An org inside an all-org viewer narrows: no item names it, so nothing is left.
    expect((await response.json()).total).toBe(0);
    mocks.resolveViewer.mockReturnValue({
      context: { ...viewer(['famao-ai']), organizationIds: ['famao-ai'] },
    });
    const denied = await SUMMARY(request('/summary?organization_id=acme'));
    expect(denied.status).toBe(403);
    expect(mocks.readHome).toHaveBeenCalledTimes(1);
  });

  it('passes an unauthenticated request through as 401 without reading anything', async () => {
    mocks.resolveViewer.mockReturnValue({
      response: NextResponse.json({ ok: false }, { status: 401 }),
    });
    const response = await SUMMARY(request('/summary'));
    expect(response.status).toBe(401);
    expect(mocks.readHome).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/needs-you — browser-operator gates (APPR-05)', () => {
  const gates = [
    {
      job_id: 'BOD-11111111-1111-4111-8111-111111111111',
      status: 'awaiting_human_actuation',
      title: 'Check the donation page',
      detail: 'captcha_challenge (widget)',
      kind: 'captcha',
      resume_command:
        'pnpm kyberion browser delegate handoff resume BOD-11111111-1111-4111-8111-111111111111 --observation "captcha solved"',
      updated_at: '2026-11-05T11:00:00.000Z',
    },
    {
      job_id: 'BOD-22222222-2222-4222-8222-222222222222',
      status: 'question',
      title: 'Ask which region',
      detail: 'Which region?',
      updated_at: '2026-11-05T11:30:00.000Z',
    },
  ];

  it('lists paused jobs as needs-you items for the system / all-company view, once each', async () => {
    mocks.gates.mockReturnValue(gates);
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const body = await (await LIST(request('?reason=clarification'))).json();
    // The personal view reads four views; each job still counts once.
    expect(body.items.map((item: { id: string }) => item.id).sort()).toEqual([
      'operator-gate:BOD-11111111-1111-4111-8111-111111111111',
      'operator-gate:BOD-22222222-2222-4222-8222-222222222222',
    ]);
    const captcha = body.items.find(
      (item: { operator_gate: { kind?: string } }) => item.operator_gate.kind === 'captcha'
    );
    expect(captcha.actions).toEqual(['later']);
    expect(captcha.operator_gate.resume_command).toMatch(/handoff resume/);
    const summary = await (await SUMMARY(request('/summary'))).json();
    expect(summary.byReason.clarification).toBe(2);
    // BR-P2-07 / APPR-04: the same gates by structured kind, for the shell banner.
    expect(summary.byGateKind).toMatchObject({ handoff_pending: 1, human_actuation: 1 });
  });

  it('projects a confirm gate as browser_operator_confirm in the summary', async () => {
    mocks.gates.mockReturnValue([
      {
        job_id: 'BOD-33333333-3333-4333-8333-333333333333',
        status: 'awaiting_confirm',
        title: 'Submit the form',
        detail: 'Confirm required',
        approval_request_id: 'APR-confirm',
        updated_at: '2026-11-05T11:45:00.000Z',
      },
    ]);
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const summary = await (await SUMMARY(request('/summary'))).json();
    expect(summary.byGateKind.browser_operator_confirm).toBe(1);
    // The two stored approvals plus the confirm gate (an approval-class item).
    expect(summary.byReason.approval).toBe(3);
  });

  it('keeps untenanted jobs out of a single-company viewer', async () => {
    mocks.gates.mockReturnValue(gates);
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai']) });
    const body = await (await SUMMARY(request('/summary'))).json();
    expect(body.byReason.clarification).toBe(0);
  });
});

describe('GET /api/v1/needs-you', () => {
  it('returns the contract shape with the folded group and its true count', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const body = await (await LIST(request('?reason=approval&limit=1'))).json();
    expect(body.ok).toBe(true);
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(1);
    expect(body.nextCursor).toBe('1');
    const all = await (await LIST(request('?reason=approval'))).json();
    const folded = all.items.find((item: { group_size: number }) => item.group_size > 1);
    expect(folded.group_size).toBe(2);
    expect(folded.group).toHaveLength(1);
  });

  it('the personal view aggregates each allowed company through a narrowed viewer', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const body = await (await SUMMARY(request('/summary'))).json();
    // Four views read the same records; each record still counts once.
    expect(body.total).toBe(2);
    expect(mocks.readHome.mock.calls.map(([view]) => view.tenantSlugs)).toEqual([
      [],
      ['acme'],
      ['famao-ai'],
      [],
    ]);
    expect(mocks.readHome.mock.calls[3]![0].includeUntenanted).toBe(true);
  });

  it('the personal view reuses the per-company homes briefly, until a needs-you mutation', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    expect((await (await SUMMARY(request('/summary'))).json()).total).toBe(2);
    expect(mocks.readHome).toHaveBeenCalledTimes(4);
    // The inbox polls list + summary: the second read within the TTL is cached.
    await LIST(request());
    expect(mocks.readHome).toHaveBeenCalledTimes(4);
    expect(COMPANY_FANOUT_TTL_MS).toBeLessThanOrEqual(10_000);
    // A decision lands (the route handlers are wrapped): the decided approval
    // is gone from the store and must not come back from the cache.
    mocks.readHome.mockReturnValue({
      approval_queue: [approval('a1', 'acme')],
      outcome_feed: [],
      exception_feed: [],
    });
    await withCompanyFanoutInvalidation(async () => 'decided')();
    expect((await (await SUMMARY(request('/summary'))).json()).total).toBe(1);
    expect(mocks.readHome).toHaveBeenCalledTimes(8);
  });

  it('never shares a cached fan-out read between viewers', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    await SUMMARY(request('/summary'));
    mocks.resolveViewer.mockReturnValue({
      context: { ...viewer('all'), principalId: 'human:someone-else' },
    });
    await SUMMARY(request('/summary'));
    expect(mocks.readHome).toHaveBeenCalledTimes(8);
  });

  it('a company selection is never served from the fan-out cache', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai', 'acme']) });
    await SUMMARY(request('/summary?tenant=acme'));
    await SUMMARY(request('/summary?tenant=acme'));
    expect(mocks.readHome).toHaveBeenCalledTimes(2);
  });

  it('reads company-less failures only in the view that admits untenanted records', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    await SUMMARY(request('/summary'));
    // The failure reader gets the server-resolved includeUntenanted through
    // the authorization context; the company views never carry it.
    expect(mocks.failures.mock.calls.map(([context]) => context.includeUntenanted)).toEqual([
      undefined,
      undefined,
      undefined,
      true,
    ]);
  });

  it('the personal view draws from its own, smaller rate-limit bucket', async () => {
    mocks.resolveViewer.mockReturnValue({
      context: { ...viewer('all'), principalId: 'human:needs-you-rate-limit' },
    });
    const { NEEDS_YOU_PERSONAL_RATE_LIMIT } = await import('../../../../lib/needs-you-server.js');
    for (let index = 0; index < NEEDS_YOU_PERSONAL_RATE_LIMIT; index += 1) {
      expect((await SUMMARY(request('/summary'))).status).toBe(200);
    }
    const reads = mocks.readHome.mock.calls.length;
    const limited = await LIST(request());
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, error_code: 'rate_limited' });
    expect(limited.headers.get('Retry-After')).toBeTruthy();
    expect(mocks.readHome.mock.calls.length).toBe(reads);
    // A company selection reads one view and is not held by that bucket.
    expect((await SUMMARY(request('/summary?tenant=acme'))).status).toBe(200);
  });

  it('rejects an unknown filter value', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const response = await LIST(request('?reason=everything'));
    expect(response.status).toBe(400);
  });

  it('ignores query keys the operation does not declare (review L3)', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer('all') });
    const response = await LIST(request('?reason=approval&_=1730800000'));
    expect(response.status).toBe(200);
  });

  it('a selected company keeps only items tagged with it, as MCP does (review M4)', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai', 'acme']) });
    mocks.failures.mockReturnValue([
      {
        id: 'f-untagged',
        title: 'Broke',
        text: '',
        surface: 'presence',
        created_at: '2026-11-05T10:00:00.000Z',
      },
      {
        id: 'f-acme',
        title: 'Broke',
        text: '',
        surface: 'presence',
        created_at: '2026-11-05T10:00:00.000Z',
        tenant_slug: 'acme',
      },
    ]);
    const body = await (await LIST(request('?tenant=acme&reason=failure'))).json();
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['failure:f-acme']);
  });

  it('the v1 catch-all answers needs-you with the same count (review L1)', async () => {
    mocks.resolveViewer.mockReturnValue({ context: viewer(['famao-ai']) });
    const direct = await (await SUMMARY(request('/summary'))).json();
    const viaCatchAll = await (
      await CATCH_ALL(request('/summary'), {
        params: Promise.resolve({ operation: ['needs-you', 'summary'] }),
      })
    ).json();
    expect(viaCatchAll).toEqual(direct);
  });
});
