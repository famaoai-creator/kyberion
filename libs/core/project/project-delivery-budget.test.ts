import { readProjectDeliveryExecutionReservation, withProjectDeliveryBudgetPlanChange } from './project-delivery-budget-store.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeExecResultAsync, safeRmSync, safeWriteFile } from '../secure-io.js';
import {
  readProjectDeliveryBudgetSummary,
  reserveProjectDeliveryBudget,
  settleProjectDeliveryBudget,
} from './project-delivery-budget.js';

const ports = vi.hoisted(() => ({ project: vi.fn(), grant: vi.fn(), resolve: vi.fn() }));
vi.mock('./project-registry.js', () => ({ loadProjectRecord: ports.project }));
vi.mock('../governance/grant-store.js', () => ({ loadGrant: ports.grant }));
vi.mock('../governance/grant-resolver.js', () => ({ resolveStandingGrant: ports.resolve }));

const tenant = 'factory-budget-test';
const organization = 'ORG-BUDGET';
const projectId = `PRJ-BUDGET-${randomUUID().toUpperCase()}`;
const now = new Date('2026-11-29T12:00:00Z');
const scope = { tenant_slug: tenant, organization_id: organization, project_id: projectId };
const budget = { currency: 'JPY', amount_minor: 1000 };
const use = { ...scope, principal_id: 'agent:delivery', paths: ['src/project.ts'] };

beforeEach(() => {
  vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
  vi.stubEnv('MISSION_ROLE', 'sovereign');
  vi.stubEnv('KYBERION_TENANT', tenant);
  ports.project.mockReturnValue({
    ...scope,
    tier: 'confidential',
    status: 'active',
    plan: {
      start_date: '2026-11-01',
      end_date: '2026-11-30',
      milestones: [],
      budget,
      resources: { nhi_ids: [use.principal_id], member_ids: [], max_parallel: 2 },
    },
  });
  ports.grant.mockReturnValue({ scope: { project_delivery: { budget } } });
  ports.resolve.mockReturnValue({ allowed: true });
});

afterEach(() => {
  safeRmSync(pathResolver.projectWorkspaceDir(projectId, 'confidential', tenant), {
    recursive: true,
    force: true,
  });
  vi.unstubAllEnvs();
});

function reserve(execution_id: string, amount_minor: number, grant_id = 'GRT-A') {
  return reserveProjectDeliveryBudget({
    tenant_slug: tenant,
    use: { ...use, grant_id },
    execution_id,
    amount_minor,
    now,
  });
}

describe('project-wide delivery budget', () => {
  it('reads only the reservation for the exact Project and execution', () => {
    expect(readProjectDeliveryExecutionReservation(scope, 'run-one')).toBeUndefined();
    reserve('run-one', 250);
    expect(readProjectDeliveryExecutionReservation(scope, 'run-other')).toBeUndefined();
    expect(readProjectDeliveryExecutionReservation(scope, 'run-one')).toMatchObject({
      execution_id: 'run-one', currency: budget.currency, reserved_minor: 250,
    });
    expect(() => readProjectDeliveryExecutionReservation({
      ...scope, organization_id: 'ORG-OTHER',
    }, 'run-one')).toThrow(/exact bounded Project scope/);
  });
  it('refuses a zero reservation before Project delivery can run', () => {
    expect(() => reserve('run-zero', 0)).toThrow(/positive budget reservation/);
  });

  it('rejects a currency change before invoking a Project update with an existing ledger', () => {
    const project = ports.project();
    const plan = { ...project.plan, budget: { ...budget, currency: 'USD' } };
    const update = vi.fn();
    withProjectDeliveryBudgetPlanChange(projectId, { plan }, update);
    expect(update).toHaveBeenCalledOnce();
    reserve('run-one', 900);
    expect(() => withProjectDeliveryBudgetPlanChange(projectId, { plan }, update))
      .toThrow(/currency differs/);
    expect(() => withProjectDeliveryBudgetPlanChange(projectId, { plan: undefined }, update))
      .toThrow(/must keep its plan/);
    expect(update).toHaveBeenCalledOnce();
    withProjectDeliveryBudgetPlanChange(projectId, { plan: project.plan }, update);
    expect(update).toHaveBeenCalledTimes(2);
  });
  it('refuses a plan update when the existing ledger belongs to a different organization', () => {
    const reservation = reserve('run-one', 600);
    const file = path.join(
      pathResolver.projectWorkspaceDir(projectId, 'confidential', tenant),
      'state',
      'delivery-budget.json'
    );
    safeWriteFile(file, JSON.stringify({
      ...scope,
      organization_id: 'ORG-OTHER',
      currency: budget.currency,
      executions: [reservation],
    }));
    const update = vi.fn();
    expect(() => withProjectDeliveryBudgetPlanChange(projectId, {
      plan: ports.project().plan,
    }, update)).toThrow(/ledger is inconsistent/);
    expect(update).not.toHaveBeenCalled();
  });

  it('settles historical reservations in their recorded currency after the plan changes', () => {
    const reservation = reserve('run-one', 900);
    const project = ports.project();
    ports.project.mockReturnValue({
      ...project,
      plan: { ...project.plan, budget: { ...budget, currency: 'USD' } },
    });
    expect(() => reserve('run-two', 100)).toThrow(/currency differs/);
    expect(settleProjectDeliveryBudget({
      ...scope,
      execution_id: reservation.execution_id,
      grant_id: reservation.grant_id,
      principal_id: reservation.principal_id,
      currency: budget.currency,
      actual_minor: 800,
      usage_receipt_ref: 'usage:original-currency',
    })).toMatchObject({ settled_minor: 800 });
  });

  it('shares one cap across executions and Grant identities', () => {
    expect(reserve('run-one', 600)).toEqual(reserve('run-one', 600));
    expect(() => reserve('run-one', 601)).toThrow(/conflicts/);
    expect(() => reserve('run-two', 401, 'GRT-B')).toThrow(/exhausted/);
    expect(reserve('run-two', 400, 'GRT-B').reserved_minor).toBe(400);
  });

  it('denies an existing execution on its next turn if the current Grant cap falls below commitments', () => {
    reserve('run-one', 600);
    reserve('run-two', 300, 'GRT-B');
    ports.grant.mockReturnValue({
      scope: { project_delivery: { budget: { ...budget, amount_minor: 800 } } },
    });
    expect(() => reserve('run-one', 600)).toThrow(/exhausted/);
  });

  it('keeps the project closed to new commitments if its ledger is unreadable', () => {
    reserve('run-one', 600);
    const stateDir = path.join(
      pathResolver.projectWorkspaceDir(projectId, 'confidential', tenant),
      'state'
    );
    safeWriteFile(path.join(stateDir, 'delivery-budget.json'), '{');
    expect(() => reserve('run-two', 400, 'GRT-B')).toThrow();
  });

  it('reconciles actual cost exactly once and checks the Grant again at reservation', () => {
    reserve('run-one', 900);
    ports.resolve.mockReturnValue({ allowed: false });
    expect(() => reserve('run-one', 900)).toThrow(/active Grant/);
    const settlement = {
      ...scope,
      execution_id: 'run-one',
      grant_id: 'GRT-A',
      principal_id: use.principal_id,
      currency: budget.currency,
      actual_minor: 500,
      usage_receipt_ref: 'usage:provider-invoice-01',
    };
    expect(() => settleProjectDeliveryBudget({ ...settlement, usage_receipt_ref: '' }))
      .toThrow(/usage receipt reference/);
    expect(() => settleProjectDeliveryBudget({ ...settlement, currency: 'USD' })).toThrow(
      /currency differs/
    );
    expect(settleProjectDeliveryBudget(settlement)).toEqual(
      settleProjectDeliveryBudget(settlement)
    );
    expect(() => settleProjectDeliveryBudget({ ...settlement, actual_minor: 400 })).toThrow(
      /conflicts/
    );
    ports.resolve.mockReturnValue({ allowed: true });
    expect(() => reserve('run-one', 900)).toThrow(/Settled Project delivery execution/);
    expect(reserve('run-two', 500).reserved_minor).toBe(500);
    expect(readProjectDeliveryBudgetSummary(scope)).toEqual({
      currency: 'JPY',
      unsettled_commitment_minor: '500',
      settled_minor: '500',
      remaining_minor: '0',
    });
    expect(() => settleProjectDeliveryBudget({ ...settlement, execution_id: 'run-two' }))
      .toThrow(/already used for another/);
    expect(() => settleProjectDeliveryBudget({ ...settlement, usage_receipt_ref: 'usage:other' }))
      .toThrow(/conflicts/);
    expect(() => reserve('run-three', 1)).toThrow(/exhausted/);
  });

  it('binds a usage receipt to only one reservation across competing processes', async () => {
    reserve('delivery-a', 400);
    reserve('delivery-b', 400);
    const receipt = {
      ...scope,
      grant_id: 'GRT-A',
      principal_id: use.principal_id,
      currency: budget.currency,
      actual_minor: 100,
      usage_receipt_ref: 'usage:race-invoice',
    };
    const registry = await vi.importActual<typeof import('./project-registry.js')>('./project-registry.js');
    const recordPath = registry.projectRecordPath(projectId);
    registry.saveProjectRecord({ ...ports.project(), name: 'Budget race', summary: 'Fixture' });
    const settleInChild = async (execution_id: string) => {
      const result = await safeExecResultAsync(process.execPath, [
        '--import', './scripts/ts-loader.mjs', '--input-type=module', '-e',
        `import { settleProjectDeliveryBudget } from './libs/core/project/project-delivery-budget.js';
         settleProjectDeliveryBudget(${JSON.stringify({ ...receipt, execution_id })});`,
      ], {
        cwd: pathResolver.rootDir(),
        env: {
          KYBERION_ROOT: pathResolver.rootDir(),
          KYBERION_BASE_ROLE: 'sovereign',
          MISSION_ROLE: 'sovereign',
          KYBERION_TENANT: tenant,
        },
      });
      return { execution_id, ...result };
    };
    const results = await Promise.all(['delivery-a', 'delivery-b'].map(settleInChild))
      .finally(() => safeRmSync(recordPath, { force: true }));
    const winners = results.filter((result) => result.status === 0);
    expect(winners, JSON.stringify(results)).toHaveLength(1);
    expect(results.find((result) => result.status !== 0)?.stderr)
      .toContain('Usage receipt was already used for another delivery execution.');
    expect(settleProjectDeliveryBudget({ ...receipt, execution_id: winners[0].execution_id }))
      .toMatchObject({ settled_minor: 100 });
    expect(reserve('delivery-c', 500).reserved_minor).toBe(500);
    expect(() => reserve('delivery-d', 1)).toThrow(/exhausted/);
  }, 30_000);

  it('keeps commitments covered until historical settlements have unique evidence', () => {
    const original = reserve('run-one', 900);
    const stateDir = path.join(
      pathResolver.projectWorkspaceDir(projectId, 'confidential', tenant),
      'state'
    );
    const file = path.join(stateDir, 'delivery-budget.json');
    const historical = { ...original, settled_minor: 500 };
    const writeLedger = (executions: unknown[]) =>
      safeWriteFile(file, JSON.stringify({ ...scope, currency: budget.currency, executions }));
    writeLedger([historical]);
    expect(() => reserve('run-two', 101)).toThrow(/exhausted/);

    const usage_receipt_ref = 'usage:legacy-invoice';
    settleProjectDeliveryBudget({
      ...scope,
      execution_id: original.execution_id,
      grant_id: original.grant_id,
      principal_id: original.principal_id,
      currency: budget.currency,
      actual_minor: historical.settled_minor,
      usage_receipt_ref,
    });
    expect(reserve('run-two', 500).reserved_minor).toBe(500);

    const settled = { ...historical, usage_receipt_ref };
    writeLedger([settled, { ...settled, execution_id: 'run-other' }]);
    expect(() => reserve('run-three', 1)).toThrow(/ledger is inconsistent/);
    writeLedger([{ ...original, usage_receipt_ref }]);
    expect(() => reserve('run-three', 1)).toThrow(/ledger is inconsistent/);
  });

  it('records a proven overrun and holds later executions even under another Grant', () => {
    const reservation = reserve('run-one', 900);
    expect(settleProjectDeliveryBudget({
      ...scope,
      execution_id: reservation.execution_id,
      grant_id: reservation.grant_id,
      principal_id: reservation.principal_id,
      currency: budget.currency,
      actual_minor: 1_100,
      usage_receipt_ref: 'usage:overrun-invoice',
    })).toMatchObject({ reserved_minor: 900, settled_minor: 1_100 });
    expect(() => reserve('run-two', 1, 'GRT-B')).toThrow(/exhausted/);
  });
});
