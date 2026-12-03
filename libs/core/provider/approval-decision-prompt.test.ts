import { describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/approval-store-reader.js', () => ({
  listApprovalRequests: () => store.rows,
}));
const tickets = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/approval-host-prompt.js', () => ({
  HOST_SESSION_ENV: 'KYBERION_HOST_SESSION',
  recordApprovalHostPrompt: (params: Record<string, unknown>) => {
    tickets.calls.push(params);
    return { presentedDigest: 'abcdef0123456789ffff' };
  },
}));

import {
  approvalCardComment,
  approvalDecisionInCommand,
  approvalHostPromptInput,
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
    const prompt = prepareApprovalHostPrompt(
      { decision: 'approve', requestId: 'APR-123456' },
      { session: 'sess-1', name: 'claude-code' }
    );
    const text = prompt.reason;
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
    expect(prompt.title).toContain('Mission goal rebaseline');
    expect(prompt.comment.split('\n').every((line) => line.startsWith('#'))).toBe(true);
    expect(prompt.comment).toContain('件名: Mission goal rebaseline');
  });

  it('shows the card above the unchanged command and keeps other input fields', () => {
    const input = approvalHostPromptInput(
      { command: 'pnpm kyberion approvals --approve APR-123456', timeout: 5000 },
      'pnpm kyberion approvals --approve APR-123456',
      { reason: 'r', title: 'Kyberion approval (approve): T', comment: '# line 1\n# line 2' }
    );
    expect(input).toEqual({
      command: '# line 1\n# line 2\npnpm kyberion approvals --approve APR-123456',
      timeout: 5000,
      description: 'Kyberion approval (approve): T',
    });
  });

  it('omits description and injects the session env for devin exec input', () => {
    const input = approvalHostPromptInput(
      { command: 'pnpm kyberion approvals --approve APR-123456', timeout: 5000, env: { FOO: '1' } },
      'pnpm kyberion approvals --approve APR-123456',
      { reason: 'r', title: 'Kyberion approval (approve): T', comment: '# line 1' },
      { name: 'devin', session: 'devin:striped-nephew' }
    );
    expect(input).toEqual({
      command: '# line 1\npnpm kyberion approvals --approve APR-123456',
      timeout: 5000,
      env: { FOO: '1', KYBERION_HOST_SESSION: 'devin:striped-nephew' },
    });
    expect(input).not.toHaveProperty('description');
  });

  it('keeps description for non-devin hosts', () => {
    const input = approvalHostPromptInput(
      { command: 'pnpm kyberion approvals --approve APR-123456' },
      'pnpm kyberion approvals --approve APR-123456',
      { reason: 'r', title: 'T', comment: '# c' },
      { name: 'claude', session: 'sess-1' }
    );
    expect(input).toEqual({
      command: '# c\npnpm kyberion approvals --approve APR-123456',
      description: 'T',
    });
  });

  it('keeps every card line inside the comment', () => {
    const comment = approvalCardComment('a\r\n$(touch pwned)\u2028echo pwned\nb');
    expect(comment.split('\n')).toEqual(['# a', '# $(touch pwned) echo pwned', '# b']);
  });

  it('records nothing for an unknown request or without a host session', () => {
    store.rows = [];
    tickets.calls = [];
    const unknown = prepareApprovalHostPrompt(
      { decision: 'deny', requestId: 'APR-404404' },
      { session: 'sess-1', name: 'claude-code' }
    );
    expect(unknown.reason).toContain('APR-404404');
    store.rows = [{ id: 'APR-123456', title: 't', summary: 's', requestedBy: 'r' }];
    prepareApprovalHostPrompt(
      { decision: 'approve', requestId: 'APR-123456' },
      { session: '', name: 'claude-code' }
    );
    expect(tickets.calls).toHaveLength(0);
  });
});
