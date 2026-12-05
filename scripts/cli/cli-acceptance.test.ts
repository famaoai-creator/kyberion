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
