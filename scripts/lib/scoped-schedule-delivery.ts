import { createHash } from 'node:crypto';
import { getRegisteredEnvText } from '@agent/core/foundation/env';
import { currentScopeEnvelope, runtimeScopeIdentity } from '@agent/core/scope-envelope';
import { readChronosScheduleEntryDeliveryState } from '@agent/core/chronos-delivery';
import type { ScheduledPipeline } from '@agent/core/pipeline/pipeline-scheduler';
import type { EventScopeInput } from '@agent/core/event-scope';
import { loadScopedPipelineResult } from './scoped-pipeline-result.js';

type DeliveryState = ReturnType<typeof readChronosScheduleEntryDeliveryState>;

export function projectScheduledPipelineStatus(entry: ScheduledPipeline): ScheduledPipeline & {
  deliveryState?: DeliveryState;
} {
  if (!entry.lastRunId) return entry;
  if (entry.lastStatus !== 'succeeded' && entry.lastStatus !== 'suspended') return entry;

  let scope: EventScopeInput | undefined;
  let status: ScheduledPipeline['lastStatus'] = entry.lastStatus;
  try {
    const selected = currentScopeEnvelope()?.identity ?? runtimeScopeIdentity();
    if (selected.tier === 'personal') {
      const owner = getRegisteredEnvText('KYBERION_NHI_ID')?.trim();
      if (!owner || createHash('sha256').update(owner).digest('hex') !== entry.lastRunOwnerHash)
        return entry;
      if (
        selected.tenant_slug ||
        selected.organization_id ||
        selected.project_id ||
        selected.mission_id
      )
        return entry;
      scope = { tier: 'personal', scope_kind: 'system', nhi_id: owner };
    } else {
      const { journal, scope: stored } = loadScopedPipelineResult(entry.lastRunId);
      if (journal.finished?.status === 'failed' || journal.finished?.status === 'succeeded')
        status = journal.finished.status;
      scope = stored.tenant_slug
        ? { tier: stored.tier, scope_kind: 'tenant', tenant_slug: stored.tenant_slug }
        : undefined;
      if (
        stored.organization_id ||
        stored.project_id ||
        stored.mission_id ||
        stored.task_id ||
        stored.session_id
      )
        return entry;
    }
    if (status === 'failed' || (!entry.lastRunRequiresDelivery && !entry.deliver_to))
      return { ...entry, lastStatus: status };
    const deliveryState = readChronosScheduleEntryDeliveryState(entry, scope);
    return { ...entry, lastStatus: status, deliveryState };
  } catch {
    return entry;
  }
}
