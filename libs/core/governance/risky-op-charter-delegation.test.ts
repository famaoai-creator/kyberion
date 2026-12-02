import { beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
const charterSite = vi.hoisted(() => ({
  available: true,
  throws: false,
  asked: [] as Array<{ type: string; scope: unknown }>,
}));

vi.mock('./approval-gate.js', () => ({
  enforceApprovalGate: vi.fn((params: Record<string, unknown>) => {
    gate.calls.push(params);
    return { allowed: true };
  }),
}));
vi.mock('./charter-call-site.js', () => ({
  charterInputForDelegatedDecision: vi.fn((type: string, input: { scope: unknown }) => {
    charterSite.asked.push({ type, scope: input.scope });
    if (charterSite.throws) throw new Error('unreadable charter state');
    return charterSite.available
      ? { scope: input.scope, action: { decision_type: type } }
      : undefined;
  }),
}));
vi.mock('../scope-context.js', () => ({ currentScope: vi.fn(() => ({ tier: 'public' })) }));

const { requireApprovalForOp, CHARTER_DELEGABLE_RISKY_OPS } =
  await import('./risky-op-approval-implementation.js');
const { RISKY_OPS } = await import('../contracts/risky-op-ids.js');

beforeEach(() => {
  gate.calls = [];
  charterSite.available = true;
  charterSite.throws = false;
  charterSite.asked = [];
});

describe('requireApprovalForOp charter delegation (approval inventory step 2)', () => {
  it('offers the personal charter for the delegable risky ops, by decision type', () => {
    for (const [opId, type] of Object.entries(CHARTER_DELEGABLE_RISKY_OPS)) {
      requireApprovalForOp({ opId, agentId: 'agent-1' });
      expect(gate.calls.at(-1)).toMatchObject({
        operationId: opId,
        charter: { action: { decision_type: type } },
      });
    }
    expect(charterSite.asked.every((a) => (a.scope as { kind: string }).kind === 'person')).toBe(
      true
    );
  });

  it('never offers a charter for secrets, authority, policy or vault', () => {
    for (const opId of [
      RISKY_OPS.SECRET_GRANT_ACCESS,
      RISKY_OPS.AUTH_GRANT_AUTHORITY,
      RISKY_OPS.CONFIG_UPDATE,
      RISKY_OPS.VAULT_WRITE,
    ]) {
      requireApprovalForOp({ opId, agentId: 'agent-1' });
      expect(gate.calls.at(-1)).not.toHaveProperty('charter');
    }
    expect(charterSite.asked).toEqual([]);
  });

  it('falls back to the human path when there is no charter or its state is unreadable', () => {
    charterSite.available = false;
    requireApprovalForOp({ opId: RISKY_OPS.CLAUDE_BROWSER_INTERACTIVE, agentId: 'agent-1' });
    expect(gate.calls.at(-1)).not.toHaveProperty('charter');
    charterSite.throws = true;
    requireApprovalForOp({ opId: RISKY_OPS.DESKTOP_DESTRUCTIVE_ACTION, agentId: 'agent-1' });
    expect(gate.calls.at(-1)).not.toHaveProperty('charter');
  });
});
