import type { ProjectPlan } from '../project/project-plan.js';
import {
  currentScopeEnvelope,
  envelopeNarrowRequestErrors,
  getMintedEnvelope,
} from '../scope-envelope.js';
import { verifyNhiActor } from '../agent/nhi-actor-verification.js';
import { resolveScopeContext } from '../scope-context.js';
import type { WorkItem } from './work-coordination-types.js';
import { WorkCoordinationError } from './work-coordination-error.js';

export function assertProjectWorkResource(
  item: WorkItem,
  resources: ProjectPlan['resources'],
  handoffRecipient?: string
): void {
  if (!resources.member_ids.length && !resources.nhi_ids.length) return;
  const active = currentScopeEnvelope();
  const minted = active ? getMintedEnvelope(active.mint_ref) : undefined;
  const runtime = active
    ? minted && envelopeNarrowRequestErrors(active, minted).length === 0
      ? active.identity
      : undefined
    : resolveScopeContext();
  const context = item.context;
  if (
    runtime &&
    runtime.tenant_slug === context?.tenant_slug &&
    runtime.organization_id === context?.organization_id &&
    (!runtime.project_id || runtime.project_id === context?.project_id)
  ) {
    const member =
      active && runtime.viewer_principal?.startsWith('user:')
        ? runtime.viewer_principal.slice(5)
        : undefined;
    if (
      member &&
      resources.member_ids.includes(member) &&
      (!handoffRecipient || runtime.viewer_principal === handoffRecipient)
    )
      return;
    const agent = runtime.nhi_id;
    if (
      agent &&
      resources.nhi_ids.includes(agent) &&
      (!handoffRecipient || agent === handoffRecipient) &&
      (minted || verifyNhiActor(agent).verdict === 'registered')
    )
      return;
  }
  throw new WorkCoordinationError(
    'validation_error',
    'Execution principal is outside the Project resource plan.',
    { item_id: item.item_id, project_work_constraint: 'principal' }
  );
}
