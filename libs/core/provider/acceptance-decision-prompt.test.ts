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

vi.mock('../governance/acceptance-candidate-store.js', () => ({
  findAcceptanceCandidate: (id: string) =>
    id === 'AUD-C1'
      ? {
          id,
          kind: 'condition',
          text: 'CSV opens in Excel',
          verdict: null,
          target: { scope: 'mission', mission_id: 'MSN-9' },
        }
      : id === 'AUD-W1'
        ? {
            id,
            kind: 'condition',
            text: null,
            text_withheld: true,
            verdict: null,
            target: { scope: 'mission', mission_id: 'MSN-C' },
          }
        : null,
}));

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
    // `--decided-by relayed` names nobody: no dialog.
    expect(
      acceptanceStatementInCommand(
        'pnpm kyberion done --confirm-candidate AUD-1 --decided-by relayed'
      )
    ).toBeNull();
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

  it('shows the captured candidate words when confirming a candidate', () => {
    const statement = acceptanceStatementInCommand(
      'pnpm kyberion goal --confirm-candidate AUD-C1 --decided-by user:alice'
    )!;
    const prompt = prepareAcceptanceHostPrompt(statement, { session: 'S1', name: 'claude-code' });
    for (const text of ['CSV opens in Excel', 'MSN-9', 'user:alice'])
      expect(prompt.reason).toContain(text);
  });

  it('says a withheld condition was restated by the agent (S6)', () => {
    const statement = acceptanceStatementInCommand(
      'pnpm kyberion goal "Invoices export" --confirm-candidate AUD-W1 --decided-by user:alice'
    )!;
    const prompt = prepareAcceptanceHostPrompt(statement, { session: 'S1', name: 'claude-code' });
    expect(prompt.reason).toContain(
      'Invoices export (restated by the agent; the original was not kept)'
    );
    expect(prompt.reason).toContain('agent が言い直したもの');
  });

  it('says a dismissal records nothing (F4)', () => {
    const statement = acceptanceStatementInCommand(
      'pnpm kyberion goal --reject-candidate AUD-C1 --decided-by user:alice'
    )!;
    const prompt = prepareAcceptanceHostPrompt(statement, { session: 'S1', name: 'claude-code' });
    expect(prompt.reason).toContain(
      'Dismiss the captured candidate "CSV opens in Excel"; this records nothing'
    );
    expect(prompt.reason).toContain('拾った候補『CSV opens in Excel』を取り下げます');
  });
});
