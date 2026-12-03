import { describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));
vi.mock('./audit-chain.js', () => ({
  auditChain: {
    record: (input: Record<string, unknown>) => {
      const entry = {
        ...input,
        id: `audit-${recorded.entries.length + 1}`,
        timestamp: (input as { _at?: string })._at ?? new Date().toISOString(),
      };
      recorded.entries.push(entry);
      return entry;
    },
    loadAll: () => recorded.entries,
  },
}));

import type { AuditEntry } from './audit-chain.js';
import { assuranceMeets, assuranceOfAuthMethod } from './approval-assurance.js';
import {
  APPROVAL_HOST_PROMPT_TTL_MS,
  cursorHostSession,
  devinHostSession,
  findApprovalHostPrompt,
  hostSessionFromEnv,
  recordApprovalHostPrompt,
} from './approval-host-prompt.js';
import { computeApprovalPresentedDigest } from './approval-presentation.js';
import type { ApprovalRequestRecord } from './approval-store.js';

const record = (summary = 'Rebaseline the mission goal') =>
  ({
    id: 'APR-host-1',
    channel: 'mission_controller',
    kind: 'mission_goal',
    title: 'Mission goal rebaseline',
    summary,
    requestedBy: 'agent:claude-code',
    correlationId: 'corr-1',
    status: 'pending',
    accountability: { finalDecision: 'human_only' },
  }) as unknown as ApprovalRequestRecord;

const at = new Date('2026-12-03T05:00:00.000Z');

function ticketEntries(overrides: Record<string, unknown> = {}): AuditEntry[] {
  return [
    {
      id: 'audit-9',
      timestamp: at.toISOString(),
      action: 'approval_host_prompt',
      agentId: 'host:claude-code',
      operation: 'approve',
      result: 'allowed',
      metadata: {
        requestId: 'APR-host-1',
        decision: 'approve',
        presentedDigest: computeApprovalPresentedDigest(record()),
        hostSession: 'sess-1',
        host: 'claude-code',
        expiresAt: new Date(at.getTime() + APPROVAL_HOST_PROMPT_TTL_MS).toISOString(),
        ...overrides,
      },
    } as unknown as AuditEntry,
  ];
}

describe('approval host prompt tickets', () => {
  it('counts as A2: enough for human-only requests, not for passkey-only (A3) ones', () => {
    expect(assuranceOfAuthMethod('host_permission_prompt')).toBe('A2');
    expect(assuranceMeets('A2', 'A2')).toBe(true);
    expect(assuranceMeets('A2', 'A3')).toBe(false);
  });

  it('records the dialog with the digest of the card it shows', () => {
    const ticket = recordApprovalHostPrompt({
      record: record(),
      decision: 'approve',
      hostSession: 'sess-1',
      host: 'claude-code',
    });
    expect(ticket.presentedDigest).toBe(computeApprovalPresentedDigest(record()));
    expect(recorded.entries.at(-1)).toMatchObject({
      action: 'approval_host_prompt',
      agentId: 'host:claude-code',
      metadata: { requestId: 'APR-host-1', decision: 'approve', hostSession: 'sess-1' },
    });
    expect(
      findApprovalHostPrompt({ record: record(), decision: 'approve', hostSession: 'sess-1' })
    ).toMatchObject({ auditId: ticket.auditId });
  });

  it('finds a fresh ticket for the same request, decision and host session', () => {
    const found = findApprovalHostPrompt({
      record: record(),
      decision: 'approve',
      hostSession: 'sess-1',
      now: new Date(at.getTime() + 60_000),
      entries: ticketEntries(),
    });
    expect(found).toMatchObject({ auditId: 'audit-9', host: 'claude-code' });
  });

  it.each([
    ['another decision', { decision: 'deny' as const }],
    ['another host session', { hostSession: 'sess-2' }],
    ['no host session', { hostSession: '' }],
    ['an expired dialog', { now: new Date(at.getTime() + APPROVAL_HOST_PROMPT_TTL_MS + 1) }],
    ['a dialog dated in the future', { now: new Date(at.getTime() - 1_000) }],
    ['a request that changed since the dialog', { record: record('Something else entirely') }],
  ])('refuses %s', (_label, change) => {
    expect(
      findApprovalHostPrompt({
        record: record(),
        decision: 'approve',
        hostSession: 'sess-1',
        now: new Date(at.getTime() + 60_000),
        entries: ticketEntries(),
        ...change,
      })
    ).toBeNull();
  });

  it('only the newest dialog for the request counts', () => {
    const entries = [
      ...ticketEntries(),
      ...ticketEntries({ decision: 'deny' }).map((e) => ({ ...e, id: 'audit-10' })),
    ];
    const params = {
      record: record(),
      hostSession: 'sess-1',
      now: new Date(at.getTime() + 60_000),
      entries,
    };
    expect(findApprovalHostPrompt({ ...params, decision: 'approve' })).toBeNull();
    expect(findApprovalHostPrompt({ ...params, decision: 'deny' })).toMatchObject({
      auditId: 'audit-10',
    });
  });
});

describe('host session of the current process', () => {
  it('reads Claude Code first, then the namespaced Cursor conversation', () => {
    expect(hostSessionFromEnv({ CLAUDE_CODE_SESSION_ID: ' sess-1 ' })).toBe('sess-1');
    expect(hostSessionFromEnv({ CURSOR_CONVERSATION_ID: 'conv-1' })).toBe('cursor:conv-1');
    expect(
      hostSessionFromEnv({ CLAUDE_CODE_SESSION_ID: 'sess-1', CURSOR_CONVERSATION_ID: 'conv-1' })
    ).toBe('sess-1');
    expect(hostSessionFromEnv({ KYBERION_HOST_SESSION: 'devin:striped-nephew' })).toBe(
      'devin:striped-nephew'
    );
    // The hook-injected binding wins: it is set for exactly the command the
    // ticket was recorded for, even when a host-native variable is also present.
    expect(
      hostSessionFromEnv({ KYBERION_HOST_SESSION: 'devin:s-1', CLAUDE_CODE_SESSION_ID: 'sess-1' })
    ).toBe('devin:s-1');
    expect(hostSessionFromEnv({})).toBe('');
  });

  it('keeps a Cursor conversation from matching a Claude session with the same id', () => {
    expect(cursorHostSession('abc')).toBe('cursor:abc');
    expect(cursorHostSession('abc')).not.toBe('abc');
    expect(cursorHostSession(undefined)).toBe('');
    expect(cursorHostSession('  ')).toBe('');
  });

  it('namespaces Devin session slugs the same way', () => {
    expect(devinHostSession('striped-nephew')).toBe('devin:striped-nephew');
    expect(devinHostSession('striped-nephew')).not.toBe('striped-nephew');
    expect(devinHostSession('')).toBe('');
    expect(devinHostSession(undefined)).toBe('');
  });
});
