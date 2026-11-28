import { afterEach, expect, it, vi } from 'vitest';
import { withExecutionContext } from '@agent/core/authority';
import { listInboxEntries } from '@agent/core/deliverable-inbox';
import { pathResolver } from '@agent/core/path-resolver';
import { physicalScopedPath } from '@agent/core/physical-namespace';
import { safeExistsSync, safeRmSync } from '@agent/core/secure-io';
import type { LoadedDotCharter } from '@agent/core/dot/dot-charter';

const fixture = vi.hoisted(() => ({
  add: vi.fn(),
  binding: vi.fn(() => 'owner-proof'),
  events: vi.fn(),
  actions: vi.fn(),
  results: vi.fn(),
}));

vi.mock('@agent/core/dot/dot-key-results', () => ({
  runAsDotCharter: (_charter: unknown, run: () => unknown) => run(),
}));
vi.mock('@agent/core/dot/dot-event-intake', () => ({
  DOT_ASK_EVENT_TYPE: 'operator.ask',
  dotAskRequesterBinding: fixture.binding,
  dotEventVisibleToCharter: () => true,
  readDotInboundEvents: fixture.events,
}));
vi.mock('@agent/core/dot/dot-admission-identity', () => ({
  dotAdmissionScopeHash: () => 'scope-proof',
}));
vi.mock('@agent/core/dot/dot-action-ledger', () => ({ observeDotActions: fixture.actions }));
vi.mock('@agent/core/dot/dot-executor', async (original) => ({
  ...(await original<object>()),
  readDotWorkResults: fixture.results,
}));
vi.mock('@agent/core/deliverable-inbox', async (original) => {
  const actual = await original<typeof import('@agent/core/deliverable-inbox')>();
  fixture.add.mockImplementation(actual.addInboxEntry);
  return { ...actual, addInboxEntry: fixture.add };
});
vi.mock('@agent/core/organization/member-registry', () => ({
  resolveMemberByPrincipal: () => ({
    member_id: 'intake-notification-fixture',
    memberships: [{ tenant_slug: 'acme' }],
  }),
}));

import { DOT_INTAKE_NOTIFICATION_STEP } from './dot_intake_notification_step.js';

const owner = 'user:intake-notification-fixture';
const scope = { tier: 'personal' as const, owner_nhi: owner };
const fixturePath = pathResolver.rootResolve(
  physicalScopedPath('active/shared/inbox', { tier: 'personal', nhi_id: owner })
);
let fixtureOwned = false;

afterEach(() => {
  vi.unstubAllEnvs();
  if (fixtureOwned)
    withExecutionContext(
      'surface_runtime',
      () => {
        if (safeExistsSync(fixturePath)) safeRmSync(fixturePath, { recursive: true });
      },
      'sovereign'
    );
});

it('publishes one stable owner-only identity for a correlated intake work result', async () => {
  vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
  vi.stubEnv('KYBERION_NHI_ID', owner);
  fixtureOwned = withExecutionContext(
    'surface_runtime',
    () => !safeExistsSync(fixturePath),
    'sovereign'
  );
  expect(fixtureOwned).toBe(true);
  const active = [
    {
      charter: { dot_id: 'acme-dot', scope: { tier: 'confidential', tenant_slug: 'acme' } },
    },
  ] as LoadedDotCharter[];
  const now = new Date('2026-11-28T13:55:00Z');
  const event = {
    type: 'operator.ask',
    target_dot_id: 'acme-dot',
    event_id: 'evt_fixture',
    requester_binding: 'owner-proof',
  };
  fixture.actions.mockReturnValue({
    integrity: 'complete',
    actions: [
      {
        action_ref: 'action-fixture',
        work_item_id: 'work-fixture',
        admission: { scope_hash: 'scope-proof', operation_key: 'event:evt_fixture' },
      },
    ],
  });
  const result = {
    action_ref: 'action-fixture',
    work_item_id: 'work-fixture',
    status: 'done',
    completed_at: now.toISOString(),
    summary: 'private source text',
  };
  fixture.events.mockReturnValue([{ ...event, requester_binding: 'other' }]);
  fixture.results.mockReturnValue([result]);
  await DOT_INTAKE_NOTIFICATION_STEP.run(now, active);
  expect(fixture.add).not.toHaveBeenCalled();

  fixture.events.mockReturnValue([event]);
  fixture.results.mockReturnValue([{ ...result, awaiting_approval: true }]);
  await DOT_INTAKE_NOTIFICATION_STEP.run(now, active);
  expect(fixture.add).not.toHaveBeenCalled();

  fixture.results.mockReturnValue([result]);
  await DOT_INTAKE_NOTIFICATION_STEP.run(now, active);
  await DOT_INTAKE_NOTIFICATION_STEP.run(now, active);
  expect(fixture.add).toHaveBeenCalledTimes(2);
  const [notice] = fixture.add.mock.calls[0]!;
  expect(fixture.add.mock.calls[1]?.[0]).toEqual(notice);
  expect(notice).toMatchObject({
    ifAbsent: true,
    scope,
    summary: expect.stringContaining('dot intake acme-dot evt_fixture'),
  });
  expect(notice.summary).not.toContain(result.summary);
  const stored = withExecutionContext(
    'surface_runtime',
    () => listInboxEntries({ ownerNhi: owner }),
    'sovereign'
  );
  const matching = stored.filter((entry) => entry.entry_id === notice.entryId);
  expect(matching).toHaveLength(1);
  expect(matching[0]).toMatchObject({ entry_id: notice.entryId, summary: notice.summary, scope });
  expect(
    withExecutionContext(
      'surface_runtime',
      () => listInboxEntries({ limit: 200 }),
      'sovereign'
    ).some((entry) => entry.entry_id === notice.entryId)
  ).toBe(false);
});
