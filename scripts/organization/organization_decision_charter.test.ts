import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrganizationDecisionRecord } from '@agent/core/organization/organization-operating-model';

const gate = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  allow: true,
  roles: [] as Array<{ role: string; tenant: unknown; org: unknown }>,
}));

vi.mock('@agent/core/governance/delegated-decision-charter', () => ({
  decideUnderCharter: vi.fn((args: Record<string, unknown>) => {
    gate.calls.push(args);
    return gate.allow
      ? {
          charterId: 'chr-acme-1',
          decisionType: args.decisionType,
          responsible: 'user:owner',
          message: 'ok',
        }
      : null;
  }),
}));
vi.mock('@agent/core/authority', () => ({
  withExecutionContext: vi.fn(
    (role: string, fn: () => unknown, _m: unknown, tenant: unknown, org: unknown) => {
      gate.roles.push({ role, tenant, org });
      return fn();
    }
  ),
}));

const { approveOrganizationDecisionUnderCharter, runCharteredOrganizationDecision } =
  await import('./organization_decision_charter.js');

function decision(over: Partial<OrganizationDecisionRecord> = {}): OrganizationDecisionRecord {
  return {
    version: '1',
    decision_id: 'dec-1',
    organization_id: 'org-1',
    cadence_id: 'cad-1',
    title: 'Next quarter focus',
    decision_type: 'prioritization',
    status: 'pending_approval',
    decision_owner: 'user:owner',
    due_at: '2026-12-31T00:00:00.000Z',
    options: ['a', 'b'],
    follow_up_refs: [],
    tier: 'confidential',
    tenant_slug: 'acme',
    updated_at: '2026-12-02T00:00:00.000Z',
    ...over,
  };
}

beforeEach(() => {
  gate.calls = [];
  gate.allow = true;
  gate.roles = [];
});

describe('approveOrganizationDecisionUnderCharter', () => {
  it('decides a prioritization or review decision under the tenant charter', () => {
    expect(approveOrganizationDecisionUnderCharter(decision(), 'a')).toEqual({
      ref: 'charter:chr-acme-1',
      charterId: 'chr-acme-1',
      responsible: 'user:owner',
    });
    expect(gate.calls[0]).toMatchObject({
      decisionType: 'organization_prioritization',
      scope: { kind: 'organization', tenant_slug: 'acme' },
      intentId: 'organization:decision',
      payload: { chosen_option: 'a' },
    });
    approveOrganizationDecisionUnderCharter(decision({ decision_type: 'review' }), 'b');
    expect(gate.calls[1]).toMatchObject({ decisionType: 'organization_review' });
  });

  it('never asks a charter for authority-bearing or untyped decisions', () => {
    for (const type of ['approval', 'policy_change', 'slo_change', 'automation_boundary'] as const)
      expect(() =>
        approveOrganizationDecisionUnderCharter(decision({ decision_type: type }), 'a')
      ).toThrow('ORGANIZATION_DECISION_NOT_DELEGABLE');
    expect(() =>
      approveOrganizationDecisionUnderCharter(decision({ decision_type: undefined }), 'a')
    ).toThrow('ORGANIZATION_DECISION_NOT_DELEGABLE');
    expect(gate.calls).toEqual([]);
  });

  it('refuses without a tenant or a declared option', () => {
    expect(() =>
      approveOrganizationDecisionUnderCharter(decision({ tenant_slug: undefined }), 'a')
    ).toThrow('ORGANIZATION_DECISION_NO_TENANT');
    expect(() => approveOrganizationDecisionUnderCharter(decision(), 'z')).toThrow(
      '--chosen-option'
    );
    expect(gate.calls).toEqual([]);
  });

  it('names the human path when the charter does not decide', () => {
    gate.allow = false;
    expect(() => approveOrganizationDecisionUnderCharter(decision(), 'a')).toThrow(
      /CHARTER_DECLINED.*--request-approval/
    );
  });
});

describe('runCharteredOrganizationDecision', () => {
  const base = {
    command: 'decision transition',
    underCharter: true,
    recordStatus: 'approved',
    apply: true,
    tenantSlug: 'acme',
  };

  it('leaves every other invocation alone', () => {
    const run = vi.fn();
    expect(
      runCharteredOrganizationDecision({ ...base, underCharter: false } as never, 'org-1', run)
    ).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the transition as organization_operator bound to the tenant', () => {
    const run = vi.fn();
    expect(runCharteredOrganizationDecision(base as never, 'org-1', run)).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(gate.roles).toEqual([{ role: 'organization_operator', tenant: 'acme', org: 'org-1' }]);
  });

  it('refuses mixed or incomplete invocations before taking the role', () => {
    const run = vi.fn();
    for (const bad of [
      { command: 'decision create' },
      { recordStatus: 'rejected' },
      { apply: false },
      { approvalRef: 'terminal:x' },
      { requestApproval: true },
      { tenantSlug: undefined },
    ])
      expect(() =>
        runCharteredOrganizationDecision({ ...base, ...bad } as never, 'org-1', run)
      ).toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(gate.roles).toEqual([]);
  });
});
