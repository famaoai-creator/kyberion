import { aggregateMetricsForEnforcement } from '../analysis/metrics.js';

/** Apply the reservation to recorded USD spend over the entire execution. */
export function assertProjectDeliveryRecordedSpend(input: {
  tenantSlug: string;
  organizationId: string;
  missionId: string;
  reservedMinor: number;
  completedTurn?: boolean;
}): void {
  let malformed = false;
  const totals = aggregateMetricsForEnforcement({
    enforcer: 'spend_guard',
    ledger: 'execution_metrics',
    read: { tenants: [input.tenantSlug] },
    measures: ['spentUsd', 'unknown'] as const,
    strict: true,
    onMalformed: () => { malformed = true; },
    accumulate: (row, add) => {
      if (row.mission_id !== input.missionId || !row.cost_status) return;
      if (row.tenant_slug !== input.tenantSlug || row.organization_id !== input.organizationId ||
        row.cost_status === 'unknown') {
        add('unknown', 1);
        return;
      }
      if (typeof row.cost_usd === 'number' && row.cost_usd >= 0) {
        add('spentUsd', row.cost_usd);
      } else if (row.cost_status !== 'included') {
        add('unknown', 1);
      }
    },
  });
  if (malformed || totals.measures.unknown || totals.withheld_partitions)
    throw new Error('Project delivery cannot verify recorded Mission spend.');
  const capUsd = input.reservedMinor / 100;
  if (totals.measures.spentUsd > capUsd || (!input.completedTurn && totals.measures.spentUsd >= capUsd))
    throw new Error('Recorded Mission spend reached the Project delivery reservation.');
}
