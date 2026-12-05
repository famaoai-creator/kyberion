import { describe, expect, it, vi } from 'vitest';
import { DONE_USAGE, GOAL_USAGE, runDoneCommand, runGoalCommand } from './cli-acceptance.js';

describe('runGoalCommand', () => {
  it('records the joined condition on the only active mission', async () => {
    const record = vi.fn(async (input: { missionId: string; condition: string }) => ({
      mission_id: input.missionId,
      condition: input.condition,
      changed: true,
    }));
    const out: string[] = [];
    await runGoalCommand(['I', 'can', 'decide'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => ['MSN-A'],
      record: record as never,
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        missionId: 'MSN-A',
        condition: 'I can decide',
        recordedBy: 'agent',
      })
    );
    expect(out[0]).toBe('Acceptance condition for MSN-A: I can decide');
  });

  it('needs --mission when zero (full lane) or several missions are active', async () => {
    const record = vi.fn();
    const recordSession = vi.fn();
    const full = () => ({ lane: 'full' as const, reasons: ['no_person_charter' as const] });
    await expect(
      runGoalCommand(['x'], () => {}, {
        activeMissions: () => [],
        record: record as never,
        recordSession: recordSession as never,
        lane: full,
      })
    ).rejects.toThrow(/full lane \(no_person_charter\).*pnpm mission create.*--mission <ID>/su);
    expect(recordSession).not.toHaveBeenCalled();
    await expect(
      runGoalCommand(['x'], () => {}, {
        activeMissions: () => ['MSN-A', 'MSN-B'],
        record: record as never,
      })
    ).rejects.toThrow(/Several missions/u);
    const out: string[] = [];
    await runGoalCommand(['--help'], (text) => out.push(text));
    expect(out[0]).toBe(GOAL_USAGE);
  });
});

describe('runGoalCommand --summary', () => {
  it('records the goal first, then the condition', async () => {
    const calls: string[] = [];
    const out: string[] = [];
    await runGoalCommand(['It works'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => ['MSN-A'],
      recordGoal: (async (input: { goal: string }) => {
        calls.push(`goal:${input.goal}`);
        return { mission_id: 'MSN-A', goal: input.goal, changed: true };
      }) as never,
      record: (async (input: { condition: string }) => {
        calls.push(`condition:${input.condition}`);
        return { mission_id: 'MSN-A', condition: input.condition, changed: true };
      }) as never,
    } as never);
    expect(calls).toEqual(['condition:It works']);
    calls.length = 0;
    await runGoalCommand(['It works', '--summary', 'Let the AI drive'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => ['MSN-A'],
      recordGoal: (async (input: { goal: string }) => {
        calls.push(`goal:${input.goal}`);
        return { mission_id: 'MSN-A', goal: input.goal, changed: true };
      }) as never,
      record: (async (input: { condition: string }) => {
        calls.push(`condition:${input.condition}`);
        return { mission_id: 'MSN-A', condition: input.condition, changed: true };
      }) as never,
    });
    expect(calls).toEqual(['goal:Let the AI drive', 'condition:It works']);
    expect(out.at(-1)).toBe(
      'Goal for MSN-A: Let the AI drive\nAcceptance condition for MSN-A: It works'
    );
  });
});

describe('runDoneCommand', () => {
  it('maps the short words and passes the named human', async () => {
    const record = vi.fn(async (input: { verdict: string; decidedBy?: unknown }) => ({
      verdict: input.verdict,
      at: '2026-12-02T10:00:00.000Z',
      recorded_by: 'agent',
      source: input.decidedBy ? 'human' : 'relayed',
    }));
    const out: string[] = [];
    await runDoneCommand(
      ['tweak', '--mission', 'msn-a', '--decided-by', 'user:owner', '--note', 'headings'],
      (text) => out.push(text),
      { locale: 'en', record: record as never, env: {} }
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        missionId: 'MSN-A',
        verdict: 'accepted_with_edits',
        note: 'headings',
        decidedBy: expect.objectContaining({ id: 'user:owner' }),
      })
    );
    expect(out[0]).toBe('Recorded for MSN-A: accepted after edits');
  });

  it('says a verdict without a named human is relayed', async () => {
    const out: string[] = [];
    await runDoneCommand(['ok'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => ['MSN-A'],
      record: (async () => ({
        verdict: 'accepted',
        at: 'x',
        recorded_by: 'agent',
        source: 'relayed',
      })) as never,
    });
    expect(out[0]).toMatch(/relayed/u);
  });

  it('rejects unknown verdict words', async () => {
    await expect(
      runDoneCommand(['maybe'], () => {}, {
        activeMissions: () => ['MSN-A'],
        record: vi.fn() as never,
      })
    ).rejects.toThrow(/Usage/u);
    const out: string[] = [];
    await runDoneCommand(['--help'], (text) => out.push(text));
    expect(out[0]).toBe(DONE_USAGE);
  });
});

describe('--decided-by inside an agent session', () => {
  const agentEnv = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv;
  const argv = ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner'];
  const recorded = async () => ({
    verdict: 'accepted',
    at: 'x',
    recorded_by: 'agent',
    source: 'human',
  });

  it('is refused without a host permission dialog for this statement', async () => {
    const record = vi.fn(recorded);
    await expect(
      runDoneCommand(argv, () => {}, {
        env: agentEnv,
        record: record as never,
        findHostPrompt: () => null,
      })
    ).rejects.toThrow(/APPROVAL_HUMAN_PROOF_REQUIRED/u);
    expect(record).not.toHaveBeenCalled();
  });

  it('names the human when the person allowed it, and uses the ticket once', async () => {
    const ticket = { auditId: 'audit-1' } as never;
    const find = vi.fn(() => ticket);
    const markUsed = vi.fn();
    await runDoneCommand(argv, () => {}, {
      env: agentEnv,
      record: vi.fn(recorded) as never,
      findHostPrompt: find,
      markUsed,
    });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        hostSession: 'S1',
        statement: expect.objectContaining({ command: 'done', positional: ['ok'] }),
      })
    );
    expect(markUsed).toHaveBeenCalledWith(ticket, { missionId: 'MSN-A', decidedBy: 'user:owner' });
  });
});

describe('light lane with no active mission (session-scoped records)', () => {
  const light = () => ({ lane: 'light' as const, reasons: [] });

  it('records the acceptance condition for the session, not a mission', async () => {
    const record = vi.fn();
    const recordSession = vi.fn((input: { condition: string; goal?: string }) => ({
      scope: 'session' as const,
      condition: input.condition,
      ...(input.goal ? { goal: input.goal } : {}),
      changed: true as const,
    }));
    const out: string[] = [];
    await runGoalCommand(['It', 'works', '--summary', 'Tidy the doc'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => [],
      lane: light,
      record: record as never,
      recordSession: recordSession as never,
      env: { CLAUDE_CODE_SESSION_ID: 'S9' } as NodeJS.ProcessEnv,
    });
    expect(record).not.toHaveBeenCalled();
    expect(recordSession).toHaveBeenCalledWith({
      condition: 'It works',
      recordedBy: 'agent',
      lane: { lane: 'light', reasons: [] },
      hostSession: 'S9',
      goal: 'Tidy the doc',
    });
    expect(out[0]).toBe('Acceptance condition for this session (light lane, no mission): It works');
  });

  it('records a relayed verdict for the session without a named human', async () => {
    const recordSession = vi.fn((input: { verdict: string; decidedBy?: unknown }) => ({
      scope: 'session' as const,
      verdict: input.verdict,
      at: 'x',
      recorded_by: 'agent',
      source: input.decidedBy ? 'human' : 'relayed',
    }));
    const out: string[] = [];
    await runDoneCommand(['ok', '--note', 'fine'], (text) => out.push(text), {
      locale: 'en',
      activeMissions: () => [],
      lane: light,
      record: vi.fn() as never,
      recordSession: recordSession as never,
      sessionCondition: () => ({ at: 'x', condition: 'It works' }),
      env: {},
    });
    expect(recordSession).toHaveBeenCalledWith({
      verdict: 'accepted',
      recordedBy: 'agent',
      lane: { lane: 'light', reasons: [] },
      sessionCondition: { at: 'x', condition: 'It works' },
      note: 'fine',
    });
    expect(out[0]).toMatch(
      /^Recorded for this session \(light lane, no mission\): accepted .*relayed/u
    );
  });

  it('still refuses --decided-by in an agent session without the host dialog', async () => {
    const recordSession = vi.fn();
    await expect(
      runDoneCommand(['ok', '--decided-by', 'user:owner'], () => {}, {
        activeMissions: () => [],
        lane: light,
        recordSession: recordSession as never,
        env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv,
        findHostPrompt: () => null,
      })
    ).rejects.toThrow(/APPROVAL_HUMAN_PROOF_REQUIRED/u);
    expect(recordSession).not.toHaveBeenCalled();
  });

  it('marks the host-dialog ticket used before recording, without a mission', async () => {
    const ticket = { auditId: 'audit-2' } as never;
    const order: string[] = [];
    const markUsed = vi.fn(() => order.push('mark'));
    await runDoneCommand(['no', '--decided-by', 'user:owner'], () => {}, {
      activeMissions: () => [],
      lane: light,
      sessionCondition: () => ({ at: 'x', condition: 'c' }),
      recordSession: (() => {
        order.push('record');
        return {
          scope: 'session',
          verdict: 'rejected',
          at: 'x',
          recorded_by: 'agent',
          source: 'human',
        };
      }) as never,
      env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv,
      findHostPrompt: () => ticket,
      markUsed,
    });
    expect(markUsed).toHaveBeenCalledWith(ticket, { decidedBy: 'user:owner' });
    expect(order).toEqual(['mark', 'record']);
  });

  it('acts on the only active mission even in the light lane', async () => {
    const recordSession = vi.fn();
    const record = vi.fn(async () => ({ mission_id: 'MSN-A', condition: 'x', changed: true }));
    await runGoalCommand(['x'], () => {}, {
      activeMissions: () => ['MSN-A'],
      lane: light,
      record: record as never,
      recordSession: recordSession as never,
    });
    expect(record).toHaveBeenCalled();
    expect(recordSession).not.toHaveBeenCalled();
  });
});

describe('--confirm-candidate / --reject-candidate (conversational capture)', () => {
  const light = () => ({ lane: 'light' as const, reasons: [] });
  const candidate = (overrides: Record<string, unknown> = {}) =>
    ({
      id: 'AUD-C1',
      captured_at: 'x',
      expires_at: 'y',
      kind: 'condition',
      text: 'CSV opens in Excel',
      verdict: null,
      text_withheld: false,
      host_session: 'S1',
      host: 'claude',
      target: { scope: 'mission', mission_id: 'MSN-A' },
      status: 'pending',
      ...overrides,
    }) as never;
  const missionFacts = () => ({
    status: 'active',
    human_acceptance: false,
    agreed_condition: null,
    verdict: null,
  });
  const conditionResult = async (input: { missionId: string; condition: string }) => ({
    mission_id: input.missionId,
    condition: input.condition,
    changed: true,
  });

  it('records the captured words on the candidate mission as relayed, and uses the candidate once', async () => {
    const record = vi.fn(conditionResult);
    const resolveCandidate = vi.fn();
    const out: string[] = [];
    await runGoalCommand(
      ['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'],
      (text) => out.push(text),
      {
        locale: 'en',
        activeMissions: () => ['MSN-A'],
        record: record as never,
        missionFacts,
        findCandidate: () => candidate(),
        resolveCandidate,
        env: {},
      }
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ missionId: 'MSN-A', condition: 'CSV opens in Excel' })
    );
    expect(record.mock.calls[0]![0]).not.toHaveProperty('decidedBy');
    expect(resolveCandidate).toHaveBeenCalledWith(expect.objectContaining({ id: 'AUD-C1' }), {
      resolution: 'confirmed',
      actor: 'agent',
    });
    expect(out[0]).toBe('Acceptance condition for MSN-A: CSV opens in Excel');
  });

  it('is never a default: confirming needs --decided-by user:<id> or relayed', async () => {
    const record = vi.fn(conditionResult);
    const resolveCandidate = vi.fn();
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-C1'], () => {}, {
        activeMissions: () => ['MSN-A'],
        record: record as never,
        missionFacts,
        findCandidate: () => candidate(),
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/--confirm-candidate needs --decided-by/u);
    expect(record).not.toHaveBeenCalled();
    expect(resolveCandidate).not.toHaveBeenCalled();
  });

  it('names the human only through the host dialog ticket for the confirming command', async () => {
    const agentEnv = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv;
    const argv = ['--confirm-candidate', 'AUD-C1', '--decided-by', 'user:owner'];
    const record = vi.fn(conditionResult);
    await expect(
      runGoalCommand(argv, () => {}, {
        activeMissions: () => ['MSN-A'],
        record: record as never,
        missionFacts,
        findCandidate: () => candidate(),
        resolveCandidate: vi.fn(),
        env: agentEnv,
        findHostPrompt: () => null,
      })
    ).rejects.toThrow(/APPROVAL_HUMAN_PROOF_REQUIRED/u);
    expect(record).not.toHaveBeenCalled();
    const ticket = { auditId: 'audit-9' } as never;
    const markUsed = vi.fn();
    const find = vi.fn(() => ticket);
    await runGoalCommand(argv, () => {}, {
      activeMissions: () => ['MSN-A'],
      record: record as never,
      missionFacts,
      findCandidate: () => candidate(),
      resolveCandidate: vi.fn(),
      env: agentEnv,
      findHostPrompt: find,
      markUsed,
    });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        statement: expect.objectContaining({
          command: 'goal',
          values: { '--confirm-candidate': 'AUD-C1', '--decided-by': 'user:owner' },
        }),
      })
    );
    expect(markUsed).toHaveBeenCalledWith(ticket, { missionId: 'MSN-A', decidedBy: 'user:owner' });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ decidedBy: expect.objectContaining({ id: 'user:owner' }) })
    );
  });

  it('refuses a used, dismissed, expired, replaced, foreign or wrong-kind candidate', async () => {
    const tries: Array<[Record<string, unknown>, RegExp, NodeJS.ProcessEnv?]> = [
      [{ status: 'confirmed' }, /already confirmed — a candidate is used once/u],
      [{ status: 'rejected' }, /was dismissed/u],
      [{ status: 'expired' }, /expired unconfirmed — silence is not acceptance/u],
      [{ status: 'superseded' }, /replaced by a newer candidate/u],
      [{ kind: 'verdict', text: null, verdict: 'ok' }, /is a verdict, not a condition/u],
      [
        { host_session: 'OTHER' },
        /captured in another host session/u,
        { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv,
      ],
    ];
    for (const [overrides, error, env] of tries) {
      const record = vi.fn(conditionResult);
      await expect(
        runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
          activeMissions: () => ['MSN-A'],
          record: record as never,
          missionFacts,
          findCandidate: () => candidate(overrides),
          resolveCandidate: vi.fn(),
          env: env ?? {},
        })
      ).rejects.toThrow(error);
      expect(record).not.toHaveBeenCalled();
    }
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-NONE', '--decided-by', 'relayed'], () => {}, {
        missionFacts,
        findCandidate: () => null,
        env: {},
      })
    ).rejects.toThrow(/was not found/u);
  });

  it("keeps the person's words: no rewording, no moving to another mission", async () => {
    const opts = {
      activeMissions: () => ['MSN-A'],
      record: vi.fn(conditionResult) as never,
      missionFacts,
      findCandidate: () => candidate(),
      resolveCandidate: vi.fn(),
      env: {},
    };
    await expect(
      runGoalCommand(
        ['Something', 'else', '--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'],
        () => {},
        opts
      )
    ).rejects.toThrow(/holds the person's words/u);
    await expect(
      runGoalCommand(
        ['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed', '--mission', 'MSN-B'],
        () => {},
        opts
      )
    ).rejects.toThrow(/captured for MSN-A, not MSN-B/u);
  });

  it("needs the person's words again when the text was withheld (non-public work)", async () => {
    const record = vi.fn(conditionResult);
    const opts = {
      activeMissions: () => ['MSN-A'],
      record: record as never,
      missionFacts,
      findCandidate: () => candidate({ text: null, text_withheld: true }),
      resolveCandidate: vi.fn(),
      env: {},
    };
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, opts)
    ).rejects.toThrow(/kept no text/u);
    await runGoalCommand(
      ['Invoices', 'export', '--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'],
      () => {},
      opts
    );
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ condition: 'Invoices export' }));
  });

  it('keeps a session candidate in the session (light lane) and refuses it once a mission is active', async () => {
    const sessionCandidate = () => candidate({ target: { scope: 'session' } });
    const recordSession = vi.fn((input: { condition: string }) => ({
      scope: 'session' as const,
      condition: input.condition,
      changed: true as const,
    }));
    await runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
      activeMissions: () => [],
      lane: light,
      recordSession: recordSession as never,
      missionFacts,
      findCandidate: sessionCandidate,
      resolveCandidate: vi.fn(),
      env: {},
    });
    expect(recordSession).toHaveBeenCalledWith(
      expect.objectContaining({ condition: 'CSV opens in Excel' })
    );
    const record = vi.fn(conditionResult);
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        activeMissions: () => ['MSN-NEW'],
        record: record as never,
        missionFacts,
        findCandidate: sessionCandidate,
        resolveCandidate: vi.fn(),
        env: {},
      })
    ).rejects.toThrow(/captured for this session \(no mission\), but MSN-NEW is active/u);
    expect(record).not.toHaveBeenCalled();
  });

  it('confirms a captured verdict through done, and keeps it if the session has no condition', async () => {
    const verdictCandidate = () =>
      candidate({ kind: 'verdict', text: null, verdict: 'redo', target: { scope: 'session' } });
    const resolveCandidate = vi.fn();
    const recordSession = vi.fn((input: { verdict: string }) => ({
      scope: 'session' as const,
      verdict: input.verdict,
      at: 'x',
      recorded_by: 'agent',
      source: 'relayed',
    }));
    await runDoneCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
      locale: 'en',
      activeMissions: () => [],
      lane: light,
      recordSession: recordSession as never,
      sessionCondition: () => ({ at: 'x', condition: 'c' }),
      missionFacts,
      findCandidate: verdictCandidate,
      resolveCandidate,
      env: {},
    });
    expect(recordSession).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'reworked' }));
    expect(resolveCandidate).toHaveBeenCalledTimes(1);
    resolveCandidate.mockClear();
    await expect(
      runDoneCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        activeMissions: () => [],
        lane: light,
        sessionCondition: () => null,
        missionFacts,
        findCandidate: verdictCandidate,
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/no acceptance condition/u);
    expect(resolveCandidate).not.toHaveBeenCalled();
    await expect(
      runDoneCommand(['ok', '--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        activeMissions: () => [],
        lane: light,
        missionFacts,
        findCandidate: verdictCandidate,
        env: {},
      })
    ).rejects.toThrow(/holds the verdict "redo", not "ok"/u);
  });

  it('dismisses a candidate without recording anything', async () => {
    const record = vi.fn();
    const resolveCandidate = vi.fn();
    const out: string[] = [];
    await runDoneCommand(['--reject-candidate', 'AUD-C1'], (text) => out.push(text), {
      locale: 'en',
      record: record as never,
      missionFacts,
      findCandidate: () => candidate({ kind: 'verdict', text: null, verdict: 'ok' }),
      resolveCandidate,
      env: {},
    });
    expect(record).not.toHaveBeenCalled();
    expect(resolveCandidate).toHaveBeenCalledWith(expect.objectContaining({ id: 'AUD-C1' }), {
      resolution: 'rejected',
      actor: 'agent',
    });
    expect(out[0]).toBe('Dismissed candidate AUD-C1; nothing was recorded.');
    await expect(
      runDoneCommand(['--reject-candidate', 'AUD-C1'], () => {}, {
        missionFacts,
        findCandidate: () =>
          candidate({ kind: 'verdict', text: null, verdict: 'ok', status: 'confirmed' }),
        env: {},
      })
    ).rejects.toThrow(/already confirmed/u);
  });

  it('checks the mission writer preconditions before using the candidate up (S1)', async () => {
    const resolveCandidate = vi.fn();
    const record = vi.fn(conditionResult);
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        activeMissions: () => ['MSN-A'],
        record: record as never,
        missionFacts: () => ({
          status: 'active',
          human_acceptance: true,
          agreed_condition: 'Something agreed',
          verdict: null,
        }),
        findCandidate: () => candidate(),
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/already has an agreed acceptance condition.*the candidate is kept/su);
    await expect(
      runDoneCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        activeMissions: () => ['MSN-A'],
        record: vi.fn() as never,
        missionFacts: () => ({
          status: 'validating',
          human_acceptance: false,
          agreed_condition: null,
          verdict: null,
        }),
        findCandidate: () => candidate({ kind: 'verdict', text: null, verdict: 'ok' }),
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/no acceptance condition in the requester's words/u);
    expect(resolveCandidate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('names who dismissed it only through the host dialog, otherwise relayed (M3)', async () => {
    const agentEnv = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv;
    const argv = ['--reject-candidate', 'AUD-C1', '--decided-by', 'user:owner'];
    const resolveCandidate = vi.fn();
    await expect(
      runGoalCommand(argv, () => {}, {
        findCandidate: () => candidate(),
        resolveCandidate,
        env: agentEnv,
        findHostPrompt: () => null,
      })
    ).rejects.toThrow(/APPROVAL_HUMAN_PROOF_REQUIRED/u);
    expect(resolveCandidate).not.toHaveBeenCalled();
    const ticket = { auditId: 'audit-r' } as never;
    const markUsed = vi.fn();
    await runGoalCommand(argv, () => {}, {
      findCandidate: () => candidate(),
      resolveCandidate,
      env: agentEnv,
      findHostPrompt: () => ticket,
      markUsed,
    });
    expect(markUsed).toHaveBeenCalledWith(ticket, { missionId: 'MSN-A', decidedBy: 'user:owner' });
    expect(resolveCandidate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'AUD-C1' }), {
      resolution: 'rejected',
      actor: 'agent',
      decidedBy: 'user:owner',
    });
  });

  it('applies the same mission rule as `now` (F5)', async () => {
    const resolveCandidate = vi.fn();
    // A condition on a mission no longer in progress.
    await expect(
      runGoalCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        record: vi.fn() as never,
        missionFacts: () => ({
          status: 'validating',
          human_acceptance: false,
          agreed_condition: null,
          verdict: null,
        }),
        findCandidate: () => candidate(),
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/the mission is validating/u);
    const verdictCandidate = () =>
      candidate({
        kind: 'verdict',
        text: null,
        verdict: 'ok',
        target: { scope: 'mission', mission_id: 'MSN-D' },
      });
    // A verdict on a mission that already has one.
    await expect(
      runDoneCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
        record: vi.fn() as never,
        missionFacts: () => ({
          status: 'completed',
          human_acceptance: true,
          agreed_condition: 'c',
          verdict: 'accepted',
        }),
        findCandidate: verdictCandidate,
        resolveCandidate,
        env: {},
      })
    ).rejects.toThrow(/not waiting for a verdict/u);
    expect(resolveCandidate).not.toHaveBeenCalled();
    // A delivered mission waiting for a verdict records it.
    const record = vi.fn(async () => ({
      verdict: 'accepted',
      at: 'x',
      recorded_by: 'agent',
      source: 'relayed',
    }));
    await runDoneCommand(['--confirm-candidate', 'AUD-C1', '--decided-by', 'relayed'], () => {}, {
      record: record as never,
      missionFacts: () => ({
        status: 'validating',
        human_acceptance: true,
        agreed_condition: 'c',
        verdict: 'awaiting',
      }),
      findCandidate: verdictCandidate,
      resolveCandidate,
      env: {},
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ missionId: 'MSN-D', verdict: 'accepted' })
    );
    expect(resolveCandidate).toHaveBeenCalledTimes(1);
  });
});

describe('done --lessons-used (MSN-MEMORY-REACH B2)', () => {
  const agentEnv = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'S1' } as NodeJS.ProcessEnv;
  const argv = ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1,3'];
  const recorded = async () => ({
    verdict: 'accepted',
    at: 'x',
    recorded_by: 'agent',
    source: 'human',
  });
  const plan = {
    spec: { kind: 'ordinals', ordinals: [1, 3] },
    items: [],
    digest: 'lessons-digest-1',
  } as never;
  const shownTicket = () =>
    ({ auditId: 'audit-1', lessons: { shown: true, digest: 'lessons-digest-1' } }) as never;
  const outcome = { recorded: 2, status: 'used' as const, failed: [], unconfirmed: [] };

  it('is refused for a relayed verdict or none named: lessons need a person', async () => {
    for (const decided of [['--decided-by', 'relayed'], []]) {
      const record = vi.fn(recorded);
      const planLessons = vi.fn(() => plan);
      await expect(
        runDoneCommand(['ok', '--mission', 'MSN-A', ...decided, '--lessons-used', '1'], () => {}, {
          env: agentEnv,
          record: record as never,
          planLessons,
        })
      ).rejects.toThrow(/LESSONS_USED_REFUSED.*needs the person/su);
      expect(planLessons).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('checks the lessons before the dialog ticket is spent, and records nothing when refused', async () => {
    const { LessonsRefusedError } = await import('@agent/core/knowledge/host-session-lessons');
    const markUsed = vi.fn();
    const applyLessons = vi.fn();
    const record = vi.fn(recorded);
    await expect(
      runDoneCommand(argv, () => {}, {
        env: agentEnv,
        record: record as never,
        findHostPrompt: shownTicket,
        markUsed,
        planLessons: () => {
          throw new LessonsRefusedError(
            'unknown_ordinal',
            'lesson 3 was not shown in this session'
          );
        },
        applyLessons: applyLessons as never,
      })
    ).rejects.toThrow(/LESSONS_USED_REFUSED.*lesson 3 was not shown.*nothing was recorded/su);
    expect(markUsed).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(applyLessons).not.toHaveBeenCalled();
  });

  it('records nothing when the person denied or ignored the dialog (no ticket)', async () => {
    const applyLessons = vi.fn();
    await expect(
      runDoneCommand(argv, () => {}, {
        env: agentEnv,
        record: vi.fn(recorded) as never,
        findHostPrompt: () => null,
        planLessons: () => plan,
        applyLessons: applyLessons as never,
      })
    ).rejects.toThrow(/APPROVAL_HUMAN_PROOF_REQUIRED/u);
    expect(applyLessons).not.toHaveBeenCalled();
  });

  it('confirms the lessons with the verdict through the host dialog ticket', async () => {
    const applyLessons = vi.fn(() => outcome);
    const planLessons = vi.fn(() => plan);
    const out: string[] = [];
    await runDoneCommand(argv, (text) => out.push(text), {
      locale: 'en',
      env: agentEnv,
      record: vi.fn(recorded) as never,
      findHostPrompt: shownTicket,
      markUsed: vi.fn(),
      planLessons,
      applyLessons: applyLessons as never,
    });
    expect(planLessons).toHaveBeenCalledWith({ host: 'claude', sessionKey: 'claude-S1' }, '1,3');
    expect(applyLessons).toHaveBeenCalledWith(plan, {
      member_id: 'user:owner',
      method: 'host_permission_prompt',
    });
    expect(out[0]).toContain('Confirmed by the person: 2 past lesson(s) helped.');
  });

  it("holds in the person's own terminal (method terminal), outside an agent session", async () => {
    const applyLessons = vi.fn(() => ({
      recorded: 4,
      status: 'not_used' as const,
      failed: [],
      unconfirmed: [],
    }));
    const findHostPrompt = vi.fn();
    const out: string[] = [];
    await runDoneCommand(
      ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', 'none'],
      (text) => out.push(text),
      {
        locale: 'en',
        env: { KYBERION_HOST_SESSION: 'S1' } as NodeJS.ProcessEnv,
        record: vi.fn(recorded) as never,
        findHostPrompt: findHostPrompt as never,
        stdinIsTTY: () => true,
        planLessons: () => plan,
        applyLessons: applyLessons as never,
      }
    );
    expect(findHostPrompt).not.toHaveBeenCalled();
    expect(applyLessons).toHaveBeenCalledWith(plan, {
      member_id: 'user:owner',
      method: 'terminal',
    });
    expect(out[0]).toContain('none of the 4 past lessons shown helped');
  });

  it('leaves the ticket unclaimed and records nothing when the card showed another set or none', async () => {
    for (const lessons of [
      { shown: true, digest: 'another-set' },
      { shown: false, digest: null },
      undefined,
    ]) {
      const markUsed = vi.fn();
      const record = vi.fn(recorded);
      const applyLessons = vi.fn();
      await expect(
        runDoneCommand(argv, () => {}, {
          env: agentEnv,
          record: record as never,
          findHostPrompt: () => ({ auditId: 'audit-1', ...(lessons ? { lessons } : {}) }) as never,
          markUsed,
          planLessons: () => plan,
          applyLessons: applyLessons as never,
        })
      ).rejects.toThrow(/LESSONS_USED_REFUSED.*did not show this exact set/su);
      expect(markUsed).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(applyLessons).not.toHaveBeenCalled();
    }
  });

  it("needs an interactive terminal outside an agent session (the person's own typing)", async () => {
    const planLessons = vi.fn(() => plan);
    const record = vi.fn(recorded);
    await expect(
      runDoneCommand(
        ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1'],
        () => {},
        {
          env: { KYBERION_HOST_SESSION: 'S1' } as NodeJS.ProcessEnv,
          stdinIsTTY: () => false,
          record: record as never,
          planLessons,
        }
      )
    ).rejects.toThrow(/LESSONS_USED_REFUSED.*not a TTY/su);
    expect(planLessons).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('is refused with redo and no: a rework or a rejection confirms no lesson', async () => {
    for (const word of ['redo', 'no']) {
      const record = vi.fn(recorded);
      const planLessons = vi.fn(() => plan);
      await expect(
        runDoneCommand(
          [word, '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1'],
          () => {},
          { env: agentEnv, record: record as never, findHostPrompt: shownTicket, planLessons }
        )
      ).rejects.toThrow(/LESSONS_USED_REFUSED.*goes with ok or tweak/su);
      expect(planLessons).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    }
  });

  it('names a Codex session only from the person terminal, and says how', async () => {
    const planLessons = vi.fn(() => plan);
    const terminal = { KYBERION_HOST_SESSION: 'codex:thread-1' } as NodeJS.ProcessEnv;
    await runDoneCommand(
      ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1'],
      () => {},
      {
        env: terminal,
        stdinIsTTY: () => true,
        record: vi.fn(recorded) as never,
        planLessons,
        applyLessons: vi.fn(() => outcome) as never,
      }
    );
    expect(planLessons).toHaveBeenCalledWith({ host: 'codex', sessionKey: 'codex-thread-1' }, '1');
    // Inside an agent session an explicit codex:<id> names nothing: the refusal says how.
    const { planHostSessionLessons } = await import('@agent/core/knowledge/host-session-lessons');
    await expect(
      runDoneCommand(
        ['ok', '--mission', 'MSN-A', '--decided-by', 'user:owner', '--lessons-used', '1'],
        () => {},
        {
          env: { CLAUDECODE: '1', KYBERION_HOST_SESSION: 'codex:thread-1' } as NodeJS.ProcessEnv,
          record: vi.fn(recorded) as never,
          planLessons: planHostSessionLessons,
        }
      )
    ).rejects.toThrow(/KYBERION_HOST_SESSION=codex:<session id>/u);
  });

  it('says when lessons stay unconfirmed because an agent reported them earlier', async () => {
    const out: string[] = [];
    await runDoneCommand(argv, (text) => out.push(text), {
      locale: 'en',
      env: agentEnv,
      record: vi.fn(recorded) as never,
      findHostPrompt: shownTicket,
      markUsed: vi.fn(),
      planLessons: () => plan,
      applyLessons: vi.fn(() => ({ ...outcome, recorded: 1, unconfirmed: ['k@1'] })) as never,
    });
    expect(out[0]).toContain('Confirmed by the person: 1 past lesson(s) helped.');
    expect(out[0]).toContain(
      "1 lesson(s) had already been reported as used without a person's confirmation"
    );
  });

  it('is refused on goal and with --reject-candidate', async () => {
    await expect(
      runGoalCommand(['x', '--lessons-used', '1'], () => {}, { activeMissions: () => ['MSN-A'] })
    ).rejects.toThrow(/belongs to `kyberion done`/u);
    await expect(
      runDoneCommand(['--reject-candidate', 'c1', '--lessons-used', '1'], () => {}, {})
    ).rejects.toThrow(/goes with a verdict/u);
  });
});
