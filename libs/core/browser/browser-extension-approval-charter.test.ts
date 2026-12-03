import { beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
const site = vi.hoisted(() => ({
  charter: { scope: { kind: 'person' } } as unknown,
  asked: [] as Array<Record<string, unknown>>,
}));

vi.mock('../governance/approval-gate.js', () => ({
  enforceApprovalGate: vi.fn((params: Record<string, unknown>) => {
    gate.calls.push(params);
    return { allowed: false, status: 'pending' };
  }),
}));
vi.mock('../governance/charter-call-site.js', () => ({
  charterInputForBrowserExtension: vi.fn((input: Record<string, unknown>) => {
    site.asked.push(input);
    return site.charter;
  }),
}));
vi.mock('../scope-context.js', () => ({
  currentScope: vi.fn(() => ({ tier: 'confidential', tenant_slug: 'acme' })),
}));

const { enforceBrowserExtensionApproval } = await import('./browser-extension-bridge.js');

const run = (ops: string[]) =>
  enforceBrowserExtensionApproval({
    recording: {
      actions: ops.map((op, index) => ({ action_id: `a${index}`, op })),
    } as never,
    session: {
      origin: 'https://forms.example',
      mission_id: 'MSN-1',
      recording_id: 'rec-1',
    } as never,
    agentId: 'browser-worker',
  });

beforeEach(() => {
  gate.calls = [];
  site.asked = [];
  site.charter = { scope: { kind: 'person' } };
});

describe('enforceBrowserExtensionApproval charter', () => {
  it("offers the gate the tenant's charter for this origin and these operations", () => {
    run(['click', 'submit_form', 'delete']);
    expect(site.asked).toEqual([
      {
        scope: { kind: 'organization', tenant_slug: 'acme' },
        agentId: 'browser-worker',
        origin: 'https://forms.example',
        operations: ['submit_form', 'delete'],
      },
    ]);
    expect(gate.calls[0]).toMatchObject({
      operationId: 'browser:extension_execute',
      charter: site.charter,
    });
  });

  it('asks a human when no charter grants the run, and skips the gate with no high-risk step', () => {
    site.charter = undefined;
    run(['purchase']);
    expect(gate.calls[0]).not.toHaveProperty('charter');
    gate.calls = [];
    expect(run(['click']).status).toBe('not_required');
    expect(gate.calls).toEqual([]);
  });
});
