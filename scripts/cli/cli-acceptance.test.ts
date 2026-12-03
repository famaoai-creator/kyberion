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

  it('needs --mission when zero or several missions are active', async () => {
    const record = vi.fn();
    await expect(
      runGoalCommand(['x'], () => {}, { activeMissions: () => [], record: record as never })
    ).rejects.toThrow(/--mission/u);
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
