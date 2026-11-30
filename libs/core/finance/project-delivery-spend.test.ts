import { beforeEach, describe, expect, it, vi } from 'vitest';
import { aggregateMetricsForEnforcement, type EnforcementRowView } from '../analysis/metrics.js';
import { assertProjectDeliveryRecordedSpend } from './project-delivery-spend.js';

vi.mock('../analysis/metrics.js', () => ({ aggregateMetricsForEnforcement: vi.fn() }));

const input = { tenantSlug: 'acme', organizationId: 'ops', missionId: 'MSN-DELIVERY', reservedMinor: 100 };
const usage: EnforcementRowView = {
  mission_id: input.missionId, tenant_slug: input.tenantSlug,
  organization_id: input.organizationId, cost_status: 'actual', cost_usd: 0.5,
  interactive_cli: false,
};
function metricRows(rows: EnforcementRowView[], withheld = 0, torn = false) {
  vi.mocked(aggregateMetricsForEnforcement).mockImplementation((options) => {
    const measures: Record<string, number> = { spentUsd: 0, unknown: 0 };
    for (const row of rows) options.accumulate(row, (key, value) => { measures[key] += value; });
    if (torn) options.onMalformed?.(1, undefined);
    return { measures, rows: rows.length, withheld_partitions: withheld, unknown_cost_rows: 0 };
  });
}

describe('Project delivery recorded spend', () => {
  beforeEach(() => vi.clearAllMocks());

  it('counts across days and ignores other Mission rows', () => {
    const yesterday = { ...usage, timestamp: '2026-11-29T06:00:00Z' };
    const today = { ...usage, timestamp: '2026-11-30T06:00:00Z' };
    metricRows([yesterday, { ...today, mission_id: 'MSN-OTHER', cost_usd: 100 }]);
    expect(() => assertProjectDeliveryRecordedSpend(input)).not.toThrow();
    expect(aggregateMetricsForEnforcement).toHaveBeenCalledWith(expect.objectContaining({
      read: { tenants: ['acme'] }, strict: true,
    }));
    metricRows([yesterday, today]);
    expect(() => assertProjectDeliveryRecordedSpend(input)).toThrow(/reached/);
    expect(() => assertProjectDeliveryRecordedSpend({ ...input, completedTurn: true })).not.toThrow();
    metricRows([yesterday, today, today]);
    expect(() => assertProjectDeliveryRecordedSpend({ ...input, completedTurn: true })).toThrow(/reached/);
  });

  it('holds when a same-Mission charge has incomplete scope or amount', () => {
    for (const row of [
      { ...usage, organization_id: 'different' },
      { ...usage, cost_status: 'unknown' as const, cost_usd: null },
    ]) {
      metricRows([row]);
      expect(() => assertProjectDeliveryRecordedSpend(input)).toThrow(/cannot verify/);
    }
    metricRows([], 1);
    expect(() => assertProjectDeliveryRecordedSpend(input)).toThrow(/cannot verify/);
    metricRows([], 0, true);
    expect(() => assertProjectDeliveryRecordedSpend(input)).toThrow(/cannot verify/);
  });
});
