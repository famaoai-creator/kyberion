import type { FactoryDeliveryEnvelope } from '../governance/factory-delivery-envelope.js';
import * as path from 'node:path';
import { withLockSync } from '../foundation/lock-utils.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync } from '../secure-io.js';
import { writeJson } from '../foundation/json.js';
import { loadProjectRecord } from './project-registry.js';
import type { ProjectPlan } from './project-plan.js';
import { projectOperationalStateDir } from './project-operational-state-registry.js';
import { sha256Hex } from '../foundation/hash.js';

export interface ProjectDeliveryBudgetScope {
  tenant_slug: string;
  organization_id: string;
  project_id: string;
}

export interface ProjectDeliveryBudgetReservation {
  execution_id: string;
  grant_id: string;
  principal_id: string;
  reserved_minor: number;
  dispatch_envelope?: FactoryDeliveryEnvelope;
  settled_minor?: number;
  usage_receipt_ref?: string;
}

interface BudgetRecord extends ProjectDeliveryBudgetScope {
  currency: string;
  executions: ProjectDeliveryBudgetReservation[];
}

const schemaPath = pathResolver.knowledge('product/schemas/project-delivery-budget.schema.json');

function budgetLockId(scope: ProjectDeliveryBudgetScope): string {
  return (
    'project-delivery-budget-' +
    sha256Hex(JSON.stringify([scope.tenant_slug, scope.organization_id, scope.project_id]))
  );
}

function budgetCatalog(scope: ProjectDeliveryBudgetScope) {
  return defineCatalog<BudgetRecord>({
    id: 'project-delivery-budget',
    path: path.join(
      projectOperationalStateDir(scope.project_id, 'confidential', scope.tenant_slug),
      'delivery-budget.json'
    ),
    schema: schemaPath,
  });
}

function assertBudgetLedger(ledger: BudgetRecord, scope: ProjectDeliveryBudgetScope): void {
  const receipts = ledger.executions.flatMap((row) =>
    row.usage_receipt_ref ? [row.usage_receipt_ref] : []
  );
  if (
    ledger.project_id !== scope.project_id ||
    ledger.organization_id !== scope.organization_id ||
    ledger.tenant_slug !== scope.tenant_slug ||
    new Set(ledger.executions.map((row) => row.execution_id)).size !== ledger.executions.length ||
    new Set(receipts).size !== receipts.length ||
    ledger.executions.some((row) => row.usage_receipt_ref && row.settled_minor === undefined)
  )
    throw new Error(
      'Project delivery budget ledger is inconsistent with the Project scope or receipts.'
    );
}

/** Locate the persisted reservation from inside a deferred dispatch process. */
export function readProjectDeliveryExecutionReservation(
  scope: ProjectDeliveryBudgetScope,
  executionId: string
) {
  if (!safeExistsSync(budgetCatalog(scope).path())) return undefined;
  return withProjectDeliveryBudget(scope, (ledger) => {
    const reservation = ledger.executions.find((row) => row.execution_id === executionId);
    return reservation ? { ...reservation, currency: ledger.currency } : undefined;
  });
}

/** Fence the Project update and its rollback against the first budget reservation. */
export function withProjectDeliveryBudgetPlanChange<T>(
  projectId: string,
  patch: { plan?: ProjectPlan },
  update: () => T
): T {
  if (!Object.hasOwn(patch, 'plan')) return update();
  const project = loadProjectRecord(projectId);
  if (project?.tier !== 'confidential' || !project.organization_id || !project.tenant_slug)
    return update();
  const scope = {
    project_id: project.project_id,
    tenant_slug: project.tenant_slug,
    organization_id: project.organization_id,
  };
  return withLockSync(budgetLockId(scope), () => {
    const catalog = budgetCatalog(scope);
    if (safeExistsSync(catalog.path())) {
      if (!patch.plan)
        throw new Error('A Project with a delivery budget ledger must keep its plan.');
      const ledger = catalog.load();
      assertBudgetLedger(ledger, scope);
      if (ledger.currency !== patch.plan.budget.currency)
        throw new Error('Project plan currency differs from its existing delivery budget ledger.');
    }
    return update();
  });
}

export function withProjectDeliveryBudget<T>(
  scope: ProjectDeliveryBudgetScope,
  mutate: (
    ledger: BudgetRecord,
    save: () => void,
    plan: ProjectPlan | undefined,
    status: string
  ) => T
): T {
  return withLockSync(budgetLockId(scope), () => {
    const project = loadProjectRecord(scope.project_id);
    if (
      project?.project_id !== scope.project_id ||
      project.tier !== 'confidential' ||
      project.tenant_slug !== scope.tenant_slug ||
      project.organization_id !== scope.organization_id
    )
      throw new Error('An exact bounded Project scope is required for delivery budgeting.');
    const catalog = budgetCatalog(scope);
    const file = catalog.path();
    const ledger: BudgetRecord | undefined = safeExistsSync(file)
      ? catalog.load()
      : project.plan
        ? { ...scope, currency: project.plan.budget.currency, executions: [] }
        : undefined;
    if (!ledger) throw new Error('Project has no delivery budget ledger or approved plan.');
    assertBudgetLedger(ledger, scope);
    return mutate(
      ledger,
      () => writeJson(file, catalog.validate(ledger, file)),
      project.plan,
      project.status
    );
  });
}
