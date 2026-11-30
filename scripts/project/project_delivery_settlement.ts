import { loadMissionStateIncludingArchive } from '@agent/core/mission/mission-state';
import { readProjectDeliveryBudgetSummary, settleProjectDeliveryBudget } from '@agent/core/project/project-delivery-budget';
import { resolveRole, withExecutionContextAsync } from '@agent/core/authority';
import { auditChain } from '@agent/core/governance/audit-chain';
import {
  authorizeOrganizationPeople,
  verifyOrganizationPeople,
  withOrganizationPeopleMutation,
} from '@agent/core/organization/organization-people-access';
import { readSafeJsonFile } from '../lib/json-input.js';
import { resolveOrganizationPeopleCliAuthorization } from '../organization/organization_people.js';

type Scope = { tenant_slug: string; organization_id: string; project_id: string };

async function authorizeBudget(scope: Scope, mutation: boolean) {
  const authorization = await authorizeOrganizationPeople(
    resolveOrganizationPeopleCliAuthorization(scope.tenant_slug),
    scope.organization_id,
    mutation
  );
  if (
    authorization.tenantSlug !== scope.tenant_slug ||
    (authorization.allowedProjectIds !== 'all' &&
      !authorization.allowedProjectIds.includes(scope.project_id))
  )
    throw new Error(
      mutation
        ? 'Project delivery settlement is outside the authorized scope.'
        : 'Project delivery budget lookup is outside the authorized scope.'
    );
  return authorization;
}

export async function readManagedProjectDeliveryBudget(scope: Scope) {
  const authorization = await authorizeBudget(scope, false);
  await verifyOrganizationPeople(authorization);
  return readProjectDeliveryBudgetSummary(scope);
}

export async function settleManagedProjectDelivery(
  scope: Scope,
  file: string
): Promise<ReturnType<typeof settleProjectDeliveryBudget>> {
  const authorization = await authorizeBudget(scope, true);
  const receipt = readSafeJsonFile<Record<string, unknown>>(file, 'Project delivery settlement');
  for (const key of ['tenant_slug', 'organization_id', 'project_id'] as const) {
    if (Object.hasOwn(receipt, key) && receipt[key] !== scope[key])
      throw new Error('Project delivery settlement receipt differs from the authorized scope.');
  }
  const { execution_id, grant_id, principal_id, currency, actual_minor, usage_receipt_ref } = receipt;
  if (
    typeof execution_id !== 'string' ||
    typeof grant_id !== 'string' ||
    typeof principal_id !== 'string' ||
    typeof currency !== 'string' ||
    typeof actual_minor !== 'number' ||
    typeof usage_receipt_ref !== 'string'
  )
    throw new Error('Project delivery settlement requires an execution, Grant, principal, amount, currency and usage receipt.');
  return withOrganizationPeopleMutation(async () => {
    await verifyOrganizationPeople(authorization);
    const mission = loadMissionStateIncludingArchive(execution_id, { tenantSlug: scope.tenant_slug });
    if (
      !mission ||
      mission.mission_id !== execution_id ||
      mission.tier !== 'confidential' ||
      mission.tenant_slug !== scope.tenant_slug ||
      mission.organization_id !== scope.organization_id ||
      mission.relationships?.project?.project_id !== scope.project_id ||
      !['completed', 'archived', 'failed'].includes(mission.status)
    )
      throw new Error('Project delivery settlement requires a terminal Mission in the exact scope.');
    const settled = settleProjectDeliveryBudget({
      ...scope,
      execution_id,
      grant_id,
      principal_id,
      currency,
      actual_minor,
      usage_receipt_ref,
    });
    await withExecutionContextAsync(
      resolveRole() ?? 'sovereign_concierge',
      async () => auditChain.recordDurable({
        agentId: authorization.actorId,
        action: 'project-delivery-budget',
        operation: 'settle',
        result: 'completed',
        scope: { ...scope, scope_kind: 'mission', tier: 'confidential', mission_id: execution_id },
        metadata: {
          usage_receipt_ref,
          currency,
          actual_minor,
          reserved_minor: settled.reserved_minor,
          variance_minor: actual_minor - settled.reserved_minor,
        },
      }),
      undefined,
      scope.tenant_slug,
      scope.organization_id
    );
    return settled;
  });
}
