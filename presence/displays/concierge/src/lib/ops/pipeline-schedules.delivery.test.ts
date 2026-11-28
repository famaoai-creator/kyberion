import { expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  list: vi.fn(),
  delivery: vi.fn(),
}));

vi.mock('@agent/core/pipeline/pipeline-scheduler', async (original) => ({
  ...(await original<object>()),
  listScheduledPipelines: fixtures.list,
  listOperatorExcludedSchedules: () => [],
  isScheduledPipelineDue: () => false,
}));

vi.mock('@agent/core/chronos-delivery', () => ({
  readChronosScheduleEntryDeliveryState: fixtures.delivery,
}));

import { listOpsSchedules } from './pipeline-schedules';

it('projects schedule delivery only through the visible repository or exact tenant scope', () => {
  const shared = {
    id: 'shared',
    name: 'Shared',
    pipelinePath: 'pipelines/shared.json',
    actuator: 'system',
    trigger: { type: 'interval', intervalMs: 60_000 },
    enabled: true,
    lastStatus: 'succeeded',
  };
  const tenant = {
    ...shared,
    id: 'tenant-acme-run',
    pipelinePath: 'knowledge/confidential/acme/digest.json',
  };
  const other = {
    ...tenant,
    id: 'tenant-other-run',
    pipelinePath: 'knowledge/confidential/other/digest.json',
  };
  const personal = {
    ...shared,
    id: 'personal-run',
    pipelinePath: 'knowledge/personal/pipelines/digest.json',
    lastRunOwnerHash: 'owner-proof',
  };
  fixtures.list.mockReturnValue([shared, tenant, other, personal]);
  fixtures.delivery.mockReturnValue('confirmation_required');

  const views = listOpsSchedules(new Date('2026-11-28T00:00:00Z'), ['acme']);
  expect(views.find((entry) => entry.id === tenant.id)?.deliveryState).toBe(
    'confirmation_required'
  );
  expect(views.some((entry) => entry.id === other.id)).toBe(false);
  expect(views.find((entry) => entry.id === personal.id)?.deliveryState).toBeUndefined();
  expect(fixtures.delivery.mock.calls).toEqual([
    [shared, undefined],
    [tenant, { tier: 'confidential', scope_kind: 'tenant', tenant_slug: 'acme' }],
  ]);
});
