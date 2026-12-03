import { describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/approval-store-reader.js', () => ({
  listApprovalRequests: () => store.rows,
}));
const tickets = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/approval-host-prompt.js', () => ({
  recordApprovalHostPrompt: (params: Record<string, unknown>) => {
    tickets.calls.push(params);
    return { presentedDigest: 'abcdef0123456789ffff' };
  },
}));

import {
  approvalDecisionInCommand,
  prepareApprovalHostPrompt,
} from './approval-decision-prompt.js';

describe('approval decision commands', () => {
  it.each([
    ['pnpm -s kyberion approvals --approve 1f6f5104-cab9-4e57', 'approve', '1f6f5104-cab9-4e57'],
    ['pnpm kyberion approvals --deny=APR-123456', 'deny', 'APR-123456'],
    [
      'node dist/scripts/kyberion_home.js approvals --note x --approve "APR_abcdef"',
      'approve',
      'APR_abcdef',
    ],
  ])('recognises %s', (command, decision, requestId) => {
    expect(approvalDecisionInCommand(command)).toEqual({ decision, requestId });
  });

  it.each([
    'pnpm kyberion approvals --list',
    'echo approve --approve APR-123456',
    'pnpm kyberion approvals; echo --approve APR-123456',
  ])('ignores %s', (command) => {
    expect(approvalDecisionInCommand(command)).toBeNull();
  });
});

describe('host prompt text', () => {
  it('records a ticket and shows title, summary, requester and digest in both languages', () => {
    store.rows = [
      {
        id: 'APR-123456',
        title: 'Mission goal rebaseline',
        summary: 'Replace the goal of MSN-1',
        requestedBy: 'agent:claude-code',
      },
    ];
    tickets.calls = [];
    const text = prepareApprovalHostPrompt(
      { decision: 'approve', requestId: 'APR-123456' },
      { session: 'sess-1', name: 'claude-code' }
    );
    expect(tickets.calls).toHaveLength(1);
    expect(tickets.calls[0]).toMatchObject({ hostSession: 'sess-1', decision: 'approve' });
    for (const part of [
      'Mission goal rebaseline',
      'Replace the goal of MSN-1',
      'agent:claude-code',
      'abcdef0123456789',
    ])
      expect(text).toContain(part);
    expect(text).toContain('Allow');
    expect(text).toContain('許可');
  });

  it('records nothing for an unknown request or without a host session', () => {
    store.rows = [];
    tickets.calls = [];
    const unknown = prepareApprovalHostPrompt(
      { decision: 'deny', requestId: 'APR-404404' },
      { session: 'sess-1', name: 'claude-code' }
    );
    expect(unknown).toContain('APR-404404');
    store.rows = [{ id: 'APR-123456', title: 't', summary: 's', requestedBy: 'r' }];
    prepareApprovalHostPrompt(
      { decision: 'approve', requestId: 'APR-123456' },
      { session: '', name: 'claude-code' }
    );
    expect(tickets.calls).toHaveLength(0);
  });
});
