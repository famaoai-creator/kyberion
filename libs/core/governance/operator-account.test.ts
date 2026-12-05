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

describe('session-scoped acceptance in the account (light lane, no mission)', () => {
  const condition = entry({
    timestamp: '2026-12-02T04:00:00.000Z',
    action: 'session.acceptance_condition',
    operation: 'goal:session',
    metadata: {
      scope: 'session',
      lane: 'light',
      condition: 'The doc reads well',
      source: 'relayed',
    },
  });
  const verdict = entry({
    timestamp: '2026-12-02T05:00:00.000Z',
    action: 'session.acceptance_verdict',
    operation: 'done:session',
    metadata: { scope: 'session', lane: 'light', verdict: 'accepted', source: 'human', note: 'ok' },
  });

  it('shows the condition and verdict, and asks for a verdict while none follows', () => {
    const waiting = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: [condition],
      missions: [],
    });
    expect(waiting.session_acceptance).toEqual([
      {
        ts: '2026-12-02T04:00:00.000Z',
        kind: 'condition',
        text: 'The doc reads well',
        source: 'relayed',
        note: null,
      },
    ]);
    expect(waiting.remaining).toEqual([{ kind: 'session_awaiting_verdict' }]);

    const decided = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: [condition, verdict],
      missions: [],
    });
    expect(decided.session_acceptance.map((r) => [r.kind, r.text, r.source])).toEqual([
      ['condition', 'The doc reads well', 'relayed'],
      ['verdict', 'accepted', 'human'],
    ]);
    expect(decided.remaining).toEqual([]);
    for (const locale of ['en', 'ja'] as const) {
      const text = renderOperatorExplanationText(decided, { locale });
      expect(text).not.toMatch(/cli:(explain|now|verdict)_/u);
      expect(text).toContain('The doc reads well');
    }
    expect(renderOperatorExplanationText(decided, { locale: 'en' })).toContain(
      'Verdict: accepted — ok'
    );
  });

  it("shows only this host session's records when the host session is known", () => {
    const mine = { ...condition, metadata: { ...condition.metadata, host_session: 'S1' } };
    const other = {
      ...condition,
      timestamp: '2026-12-02T04:30:00.000Z',
      metadata: { ...condition.metadata, condition: 'Someone else', host_session: 'S2' },
    };
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: [mine, other],
      missions: [],
      host_session: 'S1',
    });
    expect(account.session_acceptance.map((r) => r.text)).toEqual(['The doc reads well']);
  });

  it('leaves session records out of a one-mission account', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      entries: [condition],
      missions: [mission()],
      mission_id: 'MSN-A',
    });
    expect(account.session_acceptance).toEqual([]);
  });
});

describe('acceptance candidates in the account (captured, not confirmed)', () => {
  const captured = (id: string, ts: string, meta: Record<string, unknown> = {}) =>
    entry({
      id,
      timestamp: ts,
      action: 'acceptance_candidate',
      operation: 'goal',
      metadata: {
        candidate_kind: 'condition',
        text: 'CSV opens in Excel',
        host_session: 'S1',
        host: 'claude',
        target_scope: 'session',
        expires_at: new Date(Date.parse(ts) + 30 * 60_000).toISOString(),
        ...meta,
      },
    });
  const resolved = (id: string, ts: string, resolution: string) =>
    entry({
      id: `R-${id}`,
      timestamp: ts,
      action: 'acceptance_candidate_resolved',
      operation: 'goal',
      metadata: { candidate_id: id, resolution },
    });

  it('lists unconfirmed candidates apart from records, and leaves confirmed ones to their record', () => {
    const account = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      missions: [],
      entries: [
        captured('AUD-1', '2026-12-02T08:00:00.000Z'),
        captured('AUD-2', '2026-12-02T09:00:00.000Z', {
          candidate_kind: 'verdict',
          text: undefined,
          verdict: 'ok',
        }),
        resolved('AUD-2', '2026-12-02T09:01:00.000Z', 'confirmed'),
        captured('AUD-3', '2026-12-02T11:50:00.000Z', {
          host_session: 'S2',
          text: undefined,
          text_withheld: true,
          target_scope: 'mission',
          mission_id: 'MSN-C',
        }),
      ],
    });
    expect(account.session_acceptance).toEqual([]);
    expect(
      account.acceptance_candidates.map((c) => [c.candidate_id, c.status, c.text, c.mission_id])
    ).toEqual([
      ['AUD-1', 'expired', 'CSV opens in Excel', null],
      ['AUD-3', 'pending', null, 'MSN-C'],
    ]);
    expect(account.remaining).toContainEqual({
      kind: 'candidate_unconfirmed',
      candidate_id: 'AUD-3',
    });
    const en = renderOperatorExplanationText(account, { locale: 'en' });
    expect(en).toContain('Heard in prompts, not confirmed (records nothing):');
    // A verdict never supersedes a condition: AUD-1 simply expired.
    expect(en).toContain(
      'Acceptance condition "CSV opens in Excel" — expired unconfirmed — not accepted (AUD-1)'
    );
    expect(en).toContain('[MSN-C] An acceptance condition (text not kept');
    for (const locale of ['en', 'ja'] as const)
      expect(renderOperatorExplanationText(account, { locale })).not.toMatch(/cli:/u);
  });

  it("shows only this host session's candidates, and only the mission's in a one-mission account", () => {
    const entries = [
      captured('AUD-1', '2026-12-02T11:50:00.000Z'),
      captured('AUD-2', '2026-12-02T11:51:00.000Z', {
        host_session: 'S2',
        target_scope: 'mission',
        mission_id: 'MSN-A',
      }),
    ];
    const mine = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      missions: [],
      entries,
      host_session: 'S1',
    });
    expect(mine.acceptance_candidates.map((c) => c.candidate_id)).toEqual(['AUD-1']);
    const oneMission = buildOperatorExplanation({
      since: SINCE,
      until: UNTIL,
      missions: [mission()],
      entries,
      mission_id: 'MSN-A',
    });
    expect(oneMission.acceptance_candidates.map((c) => c.candidate_id)).toEqual(['AUD-2']);
  });
});
