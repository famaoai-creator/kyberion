import { describe, expect, it, vi } from 'vitest';

const tickets = vi.hoisted(() => ({ recorded: [] as Array<Record<string, unknown>> }));
vi.mock('../governance/acceptance-host-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../governance/acceptance-host-prompt.js')>();
  return {
    ...actual,
    recordAcceptanceHostPrompt: vi.fn((params: Record<string, unknown>) => {
      tickets.recorded.push(params);
      return { auditId: 'audit-1', statementDigest: 'abcdef0123456789ffff' };
    }),
  };
});

const { acceptanceStatementInCommand, prepareAcceptanceHostPrompt } =
  await import('./acceptance-decision-prompt.js');

describe('acceptanceStatementInCommand', () => {
  it('finds done/goal with --decided-by on any route to the CLI', () => {
    expect(
      acceptanceStatementInCommand(
        'cd /repo && pnpm -s kyberion done ok --decided-by user:alice --note "looks right"'
      )
    ).toEqual({
      command: 'done',
      positional: ['ok'],
      values: { '--decided-by': 'user:alice', '--note': 'looks right' },
    });
    expect(
      acceptanceStatementInCommand(
        'node dist/scripts/kyberion.js goal "it ships" --decided-by user:alice'
      )?.positional
    ).toEqual(['it ships']);
  });

  it('leaves relayed statements and other commands alone', () => {
    expect(acceptanceStatementInCommand('pnpm kyberion done ok')).toBeNull();
    expect(acceptanceStatementInCommand('pnpm kyberion now --json')).toBeNull();
    expect(acceptanceStatementInCommand('echo done --decided-by user:x')).toBeNull();
  });
});

describe('prepareAcceptanceHostPrompt', () => {
  it('records a ticket and shows the person what they are confirming', () => {
    const statement = acceptanceStatementInCommand(
      'pnpm kyberion done redo --mission MSN-7 --decided-by user:alice --note "fix headings"'
    )!;
    const prompt = prepareAcceptanceHostPrompt(statement, { session: 'S1', name: 'claude-code' });
    expect(tickets.recorded[0]).toMatchObject({ hostSession: 'S1', host: 'claude-code' });
    for (const text of ['MSN-7', 'user:alice', 'fix headings', 'abcdef0123456789'])
      expect(prompt.reason).toContain(text);
    expect(prompt.comment.split('\n').every((line) => line.startsWith('#'))).toBe(true);
  });
});
