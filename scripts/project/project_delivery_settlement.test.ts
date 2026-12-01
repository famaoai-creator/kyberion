import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  authorize: vi.fn(),
  verify: vi.fn(),
  audit: vi.fn(),
  read: vi.fn(),
  mission: vi.fn(),
  settle: vi.fn(),
  summary: vi.fn(),
}));
vi.mock('@agent/core/mission/mission-state', () => ({ loadMissionStateIncludingArchive: ports.mission }));
vi.mock('@agent/core/project/project-delivery-budget', () => ({ settleProjectDeliveryBudget: ports.settle, readProjectDeliveryBudgetSummary: ports.summary }));
vi.mock('@agent/core/governance/audit-chain', () => ({ auditChain: { recordDurable: ports.audit } }));
vi.mock('@agent/core/authority', async (importOriginal) => ({
  ...await importOriginal<typeof import('@agent/core/authority')>(),
  withExecutionContextAsync: (_role: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('@agent/core/organization/organization-people-access', () => ({
  authorizeOrganizationPeople: ports.authorize,
  verifyOrganizationPeople: ports.verify,
  withOrganizationPeopleMutation: (run: () => Promise<unknown>) => run(),
}));
vi.mock('../lib/json-input.js', () => ({ readSafeJsonFile: ports.read }));
vi.mock('../organization/organization_people.js', () => ({
  resolveOrganizationPeopleCliAuthorization: () => ({ actorId: 'user:owner' }),
}));
import { readManagedProjectDeliveryBudget, settleManagedProjectDelivery } from './project_delivery_settlement.js';

const scope = { tenant_slug: 'acme', organization_id: 'ORG-ACME', project_id: 'PRJ-ACME' };
const invoice = {
  execution_id: 'MSN-DELIVERY',
  grant_id: 'GRT-01',
  principal_id: 'agent:delivery',
  currency: 'JPY',
  actual_minor: 800,
  usage_receipt_ref: 'usage:invoice-01',
};
const terminal = {
  ...scope,
  tier: 'confidential',
  mission_id: invoice.execution_id,
  status: 'completed',
  relationships: { project: { project_id: scope.project_id } },
};

beforeEach(() => {
  vi.resetAllMocks();
  ports.authorize.mockResolvedValue({ actorId: 'user:owner', tenantSlug: scope.tenant_slug, allowedProjectIds: 'all' });
  ports.read.mockReturnValue(invoice);
  ports.mission.mockReturnValue(terminal);
  ports.settle.mockReturnValue({ reserved_minor: 700, settled_minor: invoice.actual_minor });
});

describe('Project delivery budget settlement', () => {
  it('reads only the authorized Project budget and rechecks the viewer before reading', async () => {
    const summary = { currency: 'JPY', unsettled_commitment_minor: '200', settled_minor: '400' };
    ports.summary.mockReturnValue(summary);
    await expect(readManagedProjectDeliveryBudget(scope)).resolves.toEqual(summary);
    expect(ports.verify).toHaveBeenCalledOnce();
    expect(ports.summary).toHaveBeenCalledExactlyOnceWith(scope);
    ports.authorize.mockResolvedValue({ tenantSlug: scope.tenant_slug, allowedProjectIds: [] });
    await expect(readManagedProjectDeliveryBudget(scope)).rejects.toThrow(/budget lookup is outside the authorized scope/);
    expect(ports.summary).toHaveBeenCalledOnce();
  });

  it('settles a scoped terminal Mission and audits the receipt', async () => {
    expect(await settleManagedProjectDelivery(scope, 'fixture.json')).toEqual({
      reserved_minor: 700,
      settled_minor: 800,
    });
    expect(ports.verify).toHaveBeenCalledOnce();
    expect(ports.settle).toHaveBeenCalledWith({ ...scope, ...invoice });
    expect(ports.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'user:owner',
        action: 'project-delivery-budget',
        operation: 'settle',
        scope: { ...scope, scope_kind: 'mission', tier: 'confidential', mission_id: invoice.execution_id },
        metadata: expect.objectContaining({
          usage_receipt_ref: invoice.usage_receipt_ref,
          reserved_minor: 700,
          variance_minor: 100,
        }),
      })
    );
  });

  it.each(['tenant_slug', 'organization_id', 'project_id'] as const)(
    'rejects a settlement receipt naming a different %s',
    async (key) => {
      ports.read.mockReturnValue({ ...invoice, ...scope, [key]: 'other' });
      await expect(settleManagedProjectDelivery(scope, 'fixture.json'))
        .rejects.toThrow('receipt differs from the authorized scope');
      expect(ports.settle).not.toHaveBeenCalled();
    }
  );

  it.each([{ ...terminal, status: 'paused' }, { ...terminal, tenant_slug: 'other' }])(
    'refuses an unclosed or foreign Mission', async (mission) => {
      ports.mission.mockReturnValue(mission);
      await expect(settleManagedProjectDelivery(scope, 'fixture.json')).rejects.toThrow(/terminal Mission/);
      expect(ports.settle).not.toHaveBeenCalled();
    }
  );

  it('retries the exact settlement if the audit write fails after the ledger update', async () => {
    ports.audit.mockImplementationOnce(() => { throw new Error('audit unavailable'); });
    await expect(settleManagedProjectDelivery(scope, 'fixture.json')).rejects.toThrow('audit unavailable');
    expect(ports.settle).toHaveBeenCalledTimes(1);
    await expect(settleManagedProjectDelivery(scope, 'fixture.json')).resolves.toMatchObject({
      settled_minor: invoice.actual_minor,
    });
    expect(ports.verify).toHaveBeenCalledTimes(2);
    expect(ports.settle.mock.calls).toEqual([[{ ...scope, ...invoice }], [{ ...scope, ...invoice }]]);
    expect(ports.audit).toHaveBeenCalledTimes(2);
  });

  it('refuses a viewer without the Project grant before reading the receipt', async () => {
    ports.authorize.mockResolvedValue({ tenantSlug: scope.tenant_slug, allowedProjectIds: [] });
    await expect(settleManagedProjectDelivery(scope, 'fixture.json')).rejects.toThrow(/authorized scope/);
    expect(ports.read).not.toHaveBeenCalled();
  });
});
