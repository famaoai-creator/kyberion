import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));
vi.mock('./audit-chain.js', () => ({
  auditChain: {
    record: (input: Record<string, unknown>) => {
      const entry = {
        ...input,
        id: `audit-${recorded.entries.length + 1}`,
        timestamp: new Date().toISOString(),
      };
      recorded.entries.push(entry);
      return entry;
    },
    loadAll: () => recorded.entries,
  },
}));

import {
  ACCEPTANCE_HOST_PROMPT_TTL_MS,
  acceptanceStatementDigest,
  acceptanceStatementFromArgv,
  findAcceptanceHostPrompt,
  markAcceptanceHostPromptUsed,
  recordAcceptanceHostPrompt,
} from './acceptance-host-prompt.js';

const argv = ['ok', '--mission', 'MSN-1', '--decided-by', 'user:alice', '--json'];
const statement = acceptanceStatementFromArgv('done', argv);

beforeEach(() => {
  recorded.entries = [];
});

describe('acceptance statements', () => {
  it('ignore word order and output flags, but not what is stated', () => {
    const reordered = acceptanceStatementFromArgv('done', [
      '--decided-by',
      'user:alice',
      'ok',
      '--mission',
      'MSN-1',
    ]);
    expect(acceptanceStatementDigest(reordered)).toBe(acceptanceStatementDigest(statement));
    const other = acceptanceStatementFromArgv('done', ['no', '--decided-by', 'user:alice']);
    expect(acceptanceStatementDigest(other)).not.toBe(acceptanceStatementDigest(statement));
  });
});

describe('acceptance host prompt tickets', () => {
  it('match the same statement in the same host session, once', () => {
    const ticket = recordAcceptanceHostPrompt({
      statement,
      hostSession: 'S1',
      host: 'claude-code',
    });
    expect(findAcceptanceHostPrompt({ statement, hostSession: 'S2' })).toBeNull();
    const other = acceptanceStatementFromArgv('done', ['redo', '--decided-by', 'user:alice']);
    expect(findAcceptanceHostPrompt({ statement: other, hostSession: 'S1' })).toBeNull();
    expect(findAcceptanceHostPrompt({ statement, hostSession: 'S1' })?.auditId).toBe(
      ticket.auditId
    );
    markAcceptanceHostPromptUsed(ticket, { missionId: 'MSN-1', decidedBy: 'user:alice' });
    expect(findAcceptanceHostPrompt({ statement, hostSession: 'S1' })).toBeNull();
  });

  it('expire', () => {
    recordAcceptanceHostPrompt({ statement, hostSession: 'S1', host: 'claude-code' });
    const later = new Date(Date.now() + ACCEPTANCE_HOST_PROMPT_TTL_MS + 1000);
    expect(findAcceptanceHostPrompt({ statement, hostSession: 'S1', now: later })).toBeNull();
    expect(findAcceptanceHostPrompt({ statement, hostSession: '' })).toBeNull();
  });
});
