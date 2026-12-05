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

vi.mock('../knowledge/host-session-lessons.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../knowledge/host-session-lessons.js')>();
  return {
    ...actual,
    lessonsCardSummary: vi.fn((session: { sessionKey: string } | null, value: string) =>
      session?.sessionKey !== 'claude-S1'
        ? null
        : value === 'none'
          ? { kind: 'none', count: 3, digest: 'digest-none' }
          : value === '1,3'
            ? {
                kind: 'used',
                titles: ['Zephyr rotation keeps quorum', 'Witness per region'],
                digest: 'digest-1-3',
              }
            : null
    ),
  };
});

const { acceptanceStatementInCommand, prepareAcceptanceHostPrompt } =
  await import('./acceptance-decision-prompt.js');
const { approvalHostPromptInput } = await import('./approval-decision-prompt.js');
const { acceptanceStatementDigest } = await import('../governance/acceptance-host-prompt.js');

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

describe('prepareAcceptanceHostPrompt --lessons-used (B2)', () => {
  const commandFor = (lessons: string, word = 'ok') =>
    `pnpm kyberion done ${word} --decided-by user:alice --lessons-used ${lessons}`;
  const statementFor = (lessons: string, word = 'ok') =>
    acceptanceStatementInCommand(commandFor(lessons, word))!;
  const lastTicket = () => tickets.recorded[tickets.recorded.length - 1];

  it('adds one line naming the lessons by title, which Allow confirms too', () => {
    const prompt = prepareAcceptanceHostPrompt(statementFor('1,3'), {
      session: 'S1',
      name: 'claude',
    });
    expect(prompt.reason).toContain(
      'The agent reports these past lessons helped: Zephyr rotation keeps quorum; Witness per region. Allow confirms this too.'
    );
    expect(prompt.reason).toContain('エージェントは、次の過去の教訓が役立ったと報告しています');
    expect(prompt.reason).not.toContain('knowledge/');
    // The ticket binds the exact set the card shows.
    expect(lastTicket()?.lessons).toEqual({ shown: true, digest: 'digest-1-3' });
    expect(
      prepareAcceptanceHostPrompt(statementFor('none'), { session: 'S1', name: 'claude' }).reason
    ).toContain('none of the 3 past lessons shown in this session helped');
    expect(lastTicket()?.lessons).toEqual({ shown: true, digest: 'digest-none' });
  });

  it('keeps lesson titles out of the command comment the audit chain records', () => {
    const command = commandFor('1,3');
    const prompt = prepareAcceptanceHostPrompt(statementFor('1,3'), {
      session: 'S1',
      name: 'claude',
    });
    const rewritten = approvalHostPromptInput({ command }, command, prompt, {
      name: 'claude',
      session: 'S1',
    });
    for (const text of [prompt.comment, String(rewritten.command), prompt.title])
      for (const title of ['Zephyr rotation keeps quorum', 'Witness per region'])
        expect(text).not.toContain(title);
  });

  it('binds the lessons into the digest, so a card for other lessons names no person', () => {
    expect(acceptanceStatementDigest(statementFor('1,3'))).not.toBe(
      acceptanceStatementDigest(statementFor('1'))
    );
  });

  it('says lessons cannot be confirmed here, and the ticket carries no set, when none applies', () => {
    for (const [statement, host] of [
      [statementFor('1,3'), { session: 'S2', name: 'claude' }],
      [statementFor('1,3'), { session: 'S1', name: 'cursor' }],
      [statementFor('1,3', 'redo'), { session: 'S1', name: 'claude' }],
    ] as const) {
      const prompt = prepareAcceptanceHostPrompt(statement, host);
      expect(prompt.reason).toContain('Past lessons cannot be confirmed here');
      expect(prompt.reason).not.toContain('Zephyr rotation keeps quorum');
      expect(lastTicket()?.lessons).toEqual({ shown: false, digest: null });
    }
  });

  it('adds nothing about lessons to a card without --lessons-used', () => {
    const prompt = prepareAcceptanceHostPrompt(
      acceptanceStatementInCommand('pnpm kyberion done ok --decided-by user:alice')!,
      { session: 'S1', name: 'claude' }
    );
    expect(prompt.reason).not.toContain('lessons');
    expect(lastTicket()).not.toHaveProperty('lessons');
  });
});
