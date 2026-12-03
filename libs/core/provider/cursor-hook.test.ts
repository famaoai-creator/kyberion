import { describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { safeReadFile } from '../secure-io.js';

const tickets = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('./approval-decision-prompt.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./approval-decision-prompt.js')>();
  return {
    ...original,
    prepareApprovalHostPrompt: (
      decision: { decision: string; requestId: string },
      host: { session: string; name: string }
    ) => {
      tickets.calls.push({ ...decision, ...host });
      return {
        reason: `CARD ${decision.decision} ${decision.requestId}`,
        title: 't',
        comment: '#',
      };
    },
  };
});

import { approvalDecisionInCommand } from './approval-decision-prompt.js';
import { denyCursorShell, evaluateCursorBeforeShell } from './cursor-hook.js';

const hooksFile = JSON.parse(
  safeReadFile(pathResolver.rootResolve('.cursor/hooks.json'), { encoding: 'utf8' }) as string
) as {
  hooks: { beforeShellExecution: Array<{ matcher: string; failClosed?: boolean }> };
};

describe('Cursor approval decisions', () => {
  it('asks the person through Cursor, with the card, for the namespaced conversation', () => {
    tickets.calls = [];
    const out = evaluateCursorBeforeShell({
      command: 'pnpm -s kyberion approvals --approve 1f6f5104-cab9',
      conversation_id: 'conv-1',
    });
    expect(out).toEqual({ permission: 'ask', user_message: 'CARD approve 1f6f5104-cab9' });
    expect(tickets.calls).toEqual([
      {
        decision: 'approve',
        requestId: '1f6f5104-cab9',
        session: 'cursor:conv-1',
        name: 'cursor',
      },
    ]);
  });

  it('records no session when Cursor sent no conversation id', () => {
    tickets.calls = [];
    evaluateCursorBeforeShell({ command: 'pnpm kyberion approvals --deny APR-123456' });
    expect(tickets.calls[0]).toMatchObject({ session: '', decision: 'deny' });
  });

  it('never lets another command pass as a decision', () => {
    expect(evaluateCursorBeforeShell({ command: 'pnpm kyberion approvals --list' })).toMatchObject({
      permission: 'deny',
    });
    expect(evaluateCursorBeforeShell({})).toMatchObject({ permission: 'deny' });
    expect(denyCursorShell('x')).toEqual({
      permission: 'deny',
      user_message: 'x',
      agent_message: 'x',
    });
  });
});

describe('.cursor/hooks.json registration', () => {
  const entry = hooksFile.hooks.beforeShellExecution[0]!;
  const matcher = new RegExp(entry.matcher);

  it('fails closed', () => {
    expect(entry.failClosed).toBe(true);
  });

  it.each([
    'pnpm -s kyberion approvals --approve 1f6f5104-cab9-4e57',
    'pnpm kyberion approvals --deny=APR-123456',
    'node dist/scripts/kyberion_home.js approvals --note x --approve "APR_abcdef"',
  ])('selects %s', (command) => {
    expect(approvalDecisionInCommand(command)).not.toBeNull();
    expect(matcher.test(command)).toBe(true);
  });

  it.each([
    'pnpm kyberion approvals --list',
    'git status',
    'pnpm kyberion approvals; echo --approve APR-123456',
  ])('leaves %s to Cursor', (command) => {
    expect(matcher.test(command)).toBe(false);
  });
});
