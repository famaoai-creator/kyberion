import { describe, expect, it, vi } from 'vitest';
import { runDecisionKnowledge } from './decision-knowledge.js';

const mocks = vi.hoisted(() => ({ scope: vi.fn(), ledger: vi.fn(), agendas: vi.fn() }));
vi.mock('@agent/core/scope-context', () => ({ currentScope: mocks.scope }));
vi.mock('@agent/core/decision-ledger', () => ({
  isValidCaseId: () => true,
  readLedger: mocks.ledger,
}));
vi.mock('@agent/core/customer-decision', () => ({
  agendaContentHash: ({ hash }: { hash: string }) => hash,
  listAgendas: mocks.agendas,
}));
vi.mock('./common.js', () => ({
  asLedgerWriter: (_tenant: string, read: () => unknown) => read(),
  requireOpt: (options: Record<string, string>, key: string) => options[key],
  tenantOf: ({ tenant }: { tenant: string }) => tenant,
  usageError: (message: string) => new Error(message),
}));

describe('customer decision evidence', () => {
  it('returns current and historical decisions only with matching visible agenda evidence', () => {
    const scope = {
      tier: 'confidential',
      tenant_slug: 'example',
      mission_id: 'mission-a',
      project_id: 'project-a',
    };
    mocks.scope.mockReturnValue(scope);
    const record = {
      id: 'D-0001',
      case_id: 'case-a',
      item: 'service',
      key: 'mode',
      state: 'decided',
      status: 'active',
      value: 'fixed',
      decided_at: '2026-11-30T00:00:00Z',
      decided_by: { kind: 'human', id: 'user:owner' },
      basis: [{ ref: 'agenda:agenda-a', version: 'hash' }],
    };
    const agenda = {
      agenda_id: 'agenda-a',
      tenant_slug: 'example',
      case_id: 'case-a',
      project_id: 'project-a',
      hash: 'hash',
    };
    mocks.agendas.mockReturnValue([agenda]);
    mocks.ledger.mockReturnValue([record]);
    const query = { case: 'case-a', item: 'service', key: 'mode' };
    expect(runDecisionKnowledge(query)).toMatchObject({
      status: 'found',
      answer: {
        state: 'current',
        evidence: [{ sourceRef: 'agenda:agenda-a', version: 'hash' }],
      },
    });
    mocks.ledger.mockReturnValue([{ ...record, status: 'superseded' }]);
    expect(runDecisionKnowledge({ case: 'case-a', decision: record.id })).toMatchObject({
      status: 'found',
      answer: { state: 'superseded' },
    });
    expect(runDecisionKnowledge(query)).toEqual({ status: 'unavailable' });
    mocks.ledger.mockReturnValue([record]);

    mocks.agendas.mockReturnValue([{ ...agenda, hash: 'different' }]);
    expect(runDecisionKnowledge(query)).toEqual({ status: 'unavailable' });
    mocks.agendas.mockReturnValue([agenda]);
    mocks.scope.mockReturnValue({ ...scope, project_id: 'project-b' });
    expect(runDecisionKnowledge(query)).toEqual({ status: 'unavailable' });
    mocks.ledger.mockClear();
    expect(() => runDecisionKnowledge({ ...query, tenant: 'other' })).toThrow('active scope');
    expect(mocks.ledger).not.toHaveBeenCalled();
  });
});
