import { describe, expect, it } from 'vitest';
import {
  RATIONALE_AUDIT_ACTION,
  buildOperatorExplanation,
  buildRationaleAuditRecord,
  renderOperatorExplanationText,
  type ExplainAuditEntry,
  type ExplainMissionSource,
} from './operator-account.js';

const SINCE = new Date('2026-12-02T00:00:00.000Z');
const UNTIL = new Date('2026-12-02T12:00:00.000Z');

function entry(over: Partial<ExplainAuditEntry> & { timestamp: string }): ExplainAuditEntry {
  return { agentId: 'claude-code', action: 'claude_code_tool', operation: 'Bash', ...over };
}

function mission(over: Partial<ExplainMissionSource> = {}): ExplainMissionSource {
  return {
    mission_id: 'MSN-A',
    status: 'active',
    goal: 'Draft the plan',
    acceptance: ['The owner can decide what to build next'],
    human_acceptance: true,
    history: [{ ts: '2026-12-02T03:00:00.000Z', event: 'RESUME', note: 'Mission resumed.' }],
    open_task_ids: [],
    ...over,
  };
}

describe('buildRationaleAuditRecord', () => {
  it('records one trimmed line with the mission', () => {
    expect(
      buildRationaleAuditRecord({
        reason: '  keep  one store ',
        actor: 'agent',
        missionId: 'MSN-A',
      })
    ).toEqual({
      agentId: 'agent',
      action: RATIONALE_AUDIT_ACTION,
      operation: 'why:MSN-A',
      result: 'completed',
      metadata: { reason: 'keep one store', mission_id: 'MSN-A' },
    });
  });

  it('refuses an empty or overlong reason', () => {
    expect(() => buildRationaleAuditRecord({ reason: '   ', actor: 'agent' })).toThrow(/reason/u);
    expect(() => buildRationaleAuditRecord({ reason: 'x'.repeat(501), actor: 'agent' })).toThrow(
      /one line/u
    );
  });
});

describe('buildOperatorExplanation', () => {
  const entries: ExplainAuditEntry[] = [
    entry({
      timestamp: '2026-12-01T23:59:00.000Z',
      action: 'claude_code_user_prompt',
      operation: 'session_signal',
      metadata: { prompt_summary: 'yesterday, out of window' },
    }),
    entry({
      timestamp: '2026-12-02T02:00:00.000Z',
      action: 'claude_code_user_prompt',
      operation: 'session_signal',
      metadata: { prompt_summary: 'Please   build the thing' },
    }),
    entry({
      timestamp: '2026-12-02T02:05:00.000Z',
      action: 'claude_code_user_prompt',
      operation: 'session_signal',
      metadata: { prompt_summary: '<task-notification> automated' },
    }),
    entry({
      timestamp: '2026-12-02T02:10:00.000Z',
      operation: 'Edit',
      metadata: { tool: 'Edit', file_path: '/repo/a.ts', cwd: '/repo' },
    }),
    entry({
      timestamp: '2026-12-02T02:11:00.000Z',
      operation: 'Write',
      metadata: { tool: 'Write', file_path: '/repo/b.ts', cwd: '/repo' },
    }),
    entry({
      timestamp: '2026-12-02T02:12:00.000Z',
      operation: 'Edit',
      metadata: { tool: 'Edit', file_path: '/repo/a.ts', cwd: '/repo' },
    }),
    entry({ timestamp: '2026-12-02T02:13:00.000Z', metadata: { tool: 'Bash' } }),
    entry({
      timestamp: '2026-12-02T02:20:00.000Z',
      action: RATIONALE_AUDIT_ACTION,
      operation: 'why:MSN-A',
      metadata: { reason: 'one store only', mission_id: 'MSN-A' },
    }),
    entry({
      timestamp: '2026-12-02T02:21:00.000Z',
      action: RATIONALE_AUDIT_ACTION,
      operation: 'why',
      metadata: { reason: 'general choice' },
    }),
  ];

  it('joins requests, rationale, activity and missions in the window', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries,
      missions: [
        mission({ open_task_ids: ['t1', 't2'] }),
        mission({ mission_id: 'MSN-OLD', status: 'completed', history: [] }),
      ],
    });
    expect(account.requests).toEqual([
      { ts: '2026-12-02T02:00:00.000Z', text: 'Please build the thing' },
    ]);
    expect(account.rationale.map((r) => r.reason)).toEqual(['one store only', 'general choice']);
    expect(account.activity).toEqual({
      tool_calls: 4,
      by_tool: { Edit: 2, Write: 1, Bash: 1 },
      files_changed: ['b.ts', 'a.ts'],
    });
    expect(account.missions.map((m) => m.mission_id)).toEqual(['MSN-A']);
    expect(account.remaining).toEqual([{ kind: 'open_tasks', mission_id: 'MSN-A', count: 2 }]);
  });

  it('asks for rationale when work happened without any', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: entries.filter((e) => e.action !== RATIONALE_AUDIT_ACTION),
      missions: [mission({ human_acceptance: false })],
    });
    expect(account.remaining).toEqual([
      { kind: 'acceptance_unconfirmed', mission_id: 'MSN-A' },
      { kind: 'no_rationale' },
    ]);
  });

  it('narrows to one mission without session-wide requests or activity', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries,
      missions: [mission(), mission({ mission_id: 'MSN-B' })],
      mission_id: 'MSN-A',
    });
    expect(account.requests).toEqual([]);
    expect(account.activity.tool_calls).toBe(0);
    expect(account.rationale.map((r) => r.reason)).toEqual(['one store only']);
    expect(account.missions.map((m) => m.mission_id)).toEqual(['MSN-A']);
  });
});

describe('renderOperatorExplanationText', () => {
  it('renders both locales without leaking vocabulary keys', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: [
        entry({
          timestamp: '2026-12-02T02:20:00.000Z',
          action: RATIONALE_AUDIT_ACTION,
          metadata: { reason: 'one store only', mission_id: 'MSN-A' },
        }),
      ],
      missions: [mission({ open_task_ids: ['t1'] })],
    });
    for (const locale of ['en', 'ja'] as const) {
      const text = renderOperatorExplanationText(account, { locale });
      expect(text).not.toMatch(/cli:(explain|now)_/u);
      expect(text).toContain('[MSN-A] one store only');
      expect(text).toContain('MSN-A');
    }
    expect(renderOperatorExplanationText(account, { locale: 'ja' })).toContain('残っていること');
  });
});
