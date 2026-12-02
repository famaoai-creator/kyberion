import { beforeEach, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  result: null as null | { charterId: string; decisionType: string; responsible: string },
}));

vi.mock('@agent/core/pipeline/await-decision-charter', () => ({
  decideAwaitDecisionUnderCharter: vi.fn((args: Record<string, unknown>) => {
    core.calls.push(args);
    return core.result;
  }),
}));
vi.mock('@agent/core/scope-context', () => ({
  currentScope: vi.fn(() => ({ tier: 'public', tenant_slug: 'acme' })),
}));

const { decideAwaitDecisionStepUnderCharter } = await import('./await-decision-charter-step.js');

beforeEach(() => {
  core.calls = [];
  core.result = null;
});

describe('decideAwaitDecisionStepUnderCharter', () => {
  const marked = { charter_delegable: { decision_type: 'internal_document_approval' } };

  it('never consults the charter for an unmarked step', async () => {
    expect(
      await decideAwaitDecisionStepUnderCharter({
        params: {},
        targetStepId: undefined,
        runId: 'r1',
        stepId: 's1',
      })
    ).toBeNull();
    expect(core.calls).toEqual([]);
  });

  it('never consults the charter for a step that authorizes execution', async () => {
    expect(
      await decideAwaitDecisionStepUnderCharter({
        params: marked,
        targetStepId: 'deploy',
        runId: 'r1',
        stepId: 's1',
      })
    ).toBeNull();
    expect(core.calls).toEqual([]);
  });

  it('asks the tenant charter for a marked step and returns an approved decision', async () => {
    core.result = {
      charterId: 'chr-acme-1',
      decisionType: 'internal_document_approval',
      responsible: 'user:owner',
    };
    const decision = await decideAwaitDecisionStepUnderCharter({
      params: marked,
      targetStepId: undefined,
      runId: undefined,
      stepId: 'review',
    });
    expect(core.calls[0]).toMatchObject({
      scope: { kind: 'organization', tenant_slug: 'acme' },
      runId: 'pending',
      stepId: 'review',
      authorizesExecution: false,
    });
    expect(decision).toEqual({
      status: 'approved',
      step_id: 'review',
      decided_by: 'user:owner',
      charter_id: 'chr-acme-1',
      decision_type: 'internal_document_approval',
    });
  });

  it('falls back to the human path when the charter does not decide', async () => {
    expect(
      await decideAwaitDecisionStepUnderCharter({
        params: marked,
        targetStepId: undefined,
        runId: 'r1',
        stepId: 's1',
      })
    ).toBeNull();
    expect(core.calls).toHaveLength(1);
  });
});
