import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MissionState } from './mission-types.js';

const store = new Map<string, MissionState>();
const auditRecords: Array<Record<string, unknown>> = [];

vi.mock('./mission-state.js', () => ({
  loadState: vi.fn((id: string) => {
    const state = store.get(id);
    return state ? structuredClone(state) : null;
  }),
  saveState: vi.fn(async (id: string, state: MissionState) => {
    store.set(id, structuredClone(state));
  }),
}));
const snapshots: Array<Record<string, unknown>> = [];
vi.mock('./mission-intent-delta.js', () => ({
  emitMissionLifecycleIntentSnapshot: vi.fn(async (input: Record<string, unknown>) => {
    snapshots.push(input);
  }),
}));
vi.mock('../governance/audit-chain.js', () => ({
  auditChain: { record: vi.fn((entry: Record<string, unknown>) => auditRecords.push(entry)) },
}));

const {
  latestAcceptanceVerdict,
  recordMissionGoalBaseline,
  recordMissionAcceptanceCondition,
  recordMissionAcceptanceVerdict,
  recordSessionAcceptanceCondition,
  recordSessionAcceptanceVerdict,
  SESSION_ACCEPTANCE_CONDITION_ACTION,
  SESSION_ACCEPTANCE_VERDICT_ACTION,
} = await import('./mission-acceptance.js');

function seed(id: string, overrides: Partial<MissionState> = {}): void {
  store.set(id, {
    mission_id: id,
    status: 'active',
    history: [],
    outcome_contract: {
      outcome_id: `msn_${id}`,
      requested_result: 'Draft the plan',
      deliverable_kind: 'development',
      success_criteria: ['Mission lifecycle reaches completed with verification and distillation.'],
      evidence_required: false,
      expected_artifacts: [],
      verification_method: 'review_gate',
    },
    ...overrides,
  } as unknown as MissionState);
}

const OWNER = { id: 'user:owner', name: 'Owner', role: 'owner' as const };

beforeEach(() => {
  store.clear();
  auditRecords.length = 0;
  snapshots.length = 0;
});

describe('recordMissionAcceptanceCondition', () => {
  it("replaces inferred placeholders with the requester's words", async () => {
    seed('MSN-A');
    const result = await recordMissionAcceptanceCondition({
      missionId: 'msn-a',
      condition: '  I can decide   what to build next ',
      recordedBy: 'agent',
      decidedBy: OWNER,
    });
    expect(result).toEqual({
      mission_id: 'MSN-A',
      condition: 'I can decide what to build next',
      changed: true,
    });
    const state = store.get('MSN-A')!;
    expect(state.outcome_contract?.success_criteria).toEqual(['I can decide what to build next']);
    expect(state.outcome_contract?.verification_method).toBe('human_acceptance');
    expect(state.intent?.success_condition).toBe('I can decide what to build next');
    expect(state.history.at(-1)).toMatchObject({
      event: 'ACCEPTANCE_CONDITION',
      decided_by: OWNER,
    });
    expect(auditRecords[0]).toMatchObject({ action: 'mission.acceptance_condition' });
  });

  it('is idempotent and never replaces an agreed condition', async () => {
    seed('MSN-A');
    await recordMissionAcceptanceCondition({
      missionId: 'MSN-A',
      condition: 'X works',
      recordedBy: 'agent',
    });
    const again = await recordMissionAcceptanceCondition({
      missionId: 'MSN-A',
      condition: 'X works',
      recordedBy: 'agent',
    });
    expect(again.changed).toBe(false);
    await expect(
      recordMissionAcceptanceCondition({
        missionId: 'MSN-A',
        condition: 'Y works',
        recordedBy: 'agent',
      })
    ).rejects.toThrow(/scope-approve/u);
    expect(store.get('MSN-A')!.outcome_contract?.success_criteria).toEqual(['X works']);
  });

  it('keeps other criteria after an agreed condition from start', async () => {
    seed('MSN-A', {
      intent: { success_condition: 'X works' },
      outcome_contract: {
        outcome_id: 'o',
        requested_result: 'r',
        deliverable_kind: 'development',
        success_criteria: ['Tests pass', 'X works'],
        evidence_required: false,
        expected_artifacts: [],
        verification_method: 'review_gate',
      },
    } as Partial<MissionState>);
    await recordMissionAcceptanceCondition({
      missionId: 'MSN-A',
      condition: 'X works',
      recordedBy: 'agent',
    });
    expect(store.get('MSN-A')!.outcome_contract?.success_criteria).toEqual([
      'X works',
      'Tests pass',
    ]);
  });

  it('refuses empty conditions, unknown and archived missions', async () => {
    seed('MSN-A');
    seed('MSN-OLD', { status: 'archived' } as Partial<MissionState>);
    await expect(
      recordMissionAcceptanceCondition({ missionId: 'MSN-A', condition: '  ', recordedBy: 'a' })
    ).rejects.toThrow(/needs words/u);
    await expect(
      recordMissionAcceptanceCondition({ missionId: 'MSN-NONE', condition: 'x', recordedBy: 'a' })
    ).rejects.toThrow(/not found/u);
    await expect(
      recordMissionAcceptanceCondition({ missionId: 'MSN-OLD', condition: 'x', recordedBy: 'a' })
    ).rejects.toThrow(/archived/u);
  });
});

describe('recordMissionAcceptanceVerdict', () => {
  it('needs a condition in the requester words first', async () => {
    seed('MSN-A');
    await expect(
      recordMissionAcceptanceVerdict({
        missionId: 'MSN-A',
        verdict: 'accepted',
        recordedBy: 'agent',
      })
    ).rejects.toThrow(/kyberion goal/u);
  });

  it('records relayed and human verdicts in order', async () => {
    seed('MSN-A');
    await recordMissionAcceptanceCondition({
      missionId: 'MSN-A',
      condition: 'X works',
      recordedBy: 'agent',
    });
    const relayed = await recordMissionAcceptanceVerdict({
      missionId: 'MSN-A',
      verdict: 'accepted',
      recordedBy: 'agent',
    });
    expect(relayed.source).toBe('relayed');
    expect(relayed.decided_by).toBeUndefined();
    const human = await recordMissionAcceptanceVerdict({
      missionId: 'MSN-A',
      verdict: 'accepted_with_edits',
      recordedBy: 'agent',
      decidedBy: OWNER,
      note: '  fixed the headings ',
    });
    expect(human).toMatchObject({ source: 'human', decided_by: OWNER, note: 'fixed the headings' });
    const state = store.get('MSN-A')!;
    expect(state.acceptance_verdicts?.map((v) => v.verdict)).toEqual([
      'accepted',
      'accepted_with_edits',
    ]);
    expect(latestAcceptanceVerdict(state)?.verdict).toBe('accepted_with_edits');
    expect(auditRecords.at(-1)).toMatchObject({
      action: 'mission.acceptance_verdict',
      metadata: expect.objectContaining({ verdict: 'accepted_with_edits', source: 'human' }),
    });
  });

  it('rejects verdicts outside the vocabulary (silent is never recorded)', async () => {
    seed('MSN-A');
    await recordMissionAcceptanceCondition({
      missionId: 'MSN-A',
      condition: 'X works',
      recordedBy: 'agent',
    });
    await expect(
      recordMissionAcceptanceVerdict({
        missionId: 'MSN-A',
        verdict: 'silent' as never,
        recordedBy: 'agent',
      })
    ).rejects.toThrow(/Unknown verdict/u);
  });
});

describe('recordMissionGoalBaseline', () => {
  it('records the first goal without approval, with user provenance for the drift gate', async () => {
    seed('MSN-A');
    const result = await recordMissionGoalBaseline({
      missionId: 'MSN-A',
      goal: 'Let the AI drive the work',
      recordedBy: 'agent',
    });
    expect(result).toEqual({
      mission_id: 'MSN-A',
      goal: 'Let the AI drive the work',
      changed: true,
    });
    const state = store.get('MSN-A')!;
    expect(state.intent).toMatchObject({
      goal_summary: 'Let the AI drive the work',
      source_text: 'Let the AI drive the work',
    });
    expect(state.outcome_contract?.requested_result).toBe('Let the AI drive the work');
    expect(state.history.at(-1)?.event).toBe('GOAL_BASELINE');
    expect(snapshots[0]).toMatchObject({ source: 'user_prompt', stage: 'intake' });
    expect(auditRecords[0]).toMatchObject({ action: 'mission.goal_baseline' });
  });

  it('is idempotent and never replaces an agreed goal', async () => {
    seed('MSN-A', { intent: { goal_summary: 'Ship the report' } } as Partial<MissionState>);
    expect(
      (
        await recordMissionGoalBaseline({
          missionId: 'MSN-A',
          goal: 'Ship the report',
          recordedBy: 'a',
        })
      ).changed
    ).toBe(false);
    await expect(
      recordMissionGoalBaseline({ missionId: 'MSN-A', goal: 'Rewrite billing', recordedBy: 'a' })
    ).rejects.toThrow(/scope-approve/u);
    expect(store.get('MSN-A')!.intent?.goal_summary).toBe('Ship the report');
  });
});

describe('session-scoped acceptance (light lane, no mission)', () => {
  const LIGHT = { lane: 'light' as const, reasons: [] };
  const FULL = { lane: 'full' as const, reasons: ['tenant_selected' as const] };
  const CONDITION = { at: '2026-12-05T00:30:00.000Z', condition: 'The doc reads well' };

  it('records the condition to the audit chain with no mission id and no mission write', () => {
    const result = recordSessionAcceptanceCondition({
      condition: '  The doc   reads well ',
      recordedBy: 'agent',
      lane: LIGHT,
      hostSession: 'S1',
      goal: 'Tidy the doc',
    });
    expect(result).toEqual({
      scope: 'session',
      condition: 'The doc reads well',
      goal: 'Tidy the doc',
      changed: true,
    });
    expect(store.size).toBe(0);
    expect(auditRecords).toEqual([
      expect.objectContaining({
        action: SESSION_ACCEPTANCE_CONDITION_ACTION,
        operation: 'goal:session',
        metadata: {
          scope: 'session',
          lane: 'light',
          host_session: 'S1',
          condition: 'The doc reads well',
          goal: 'Tidy the doc',
          source: 'relayed',
        },
      }),
    ]);
    expect(JSON.stringify(auditRecords)).not.toMatch(/mission_id/u);
  });

  it('refuses outside the light lane, and an empty or overlong condition', () => {
    expect(() =>
      recordSessionAcceptanceCondition({ condition: 'x', recordedBy: 'a', lane: FULL })
    ).toThrow(/full lane \(tenant_selected\)/u);
    expect(() =>
      recordSessionAcceptanceCondition({ condition: ' ', recordedBy: 'a', lane: LIGHT })
    ).toThrow(/needs words/u);
    expect(() =>
      recordSessionAcceptanceCondition({ condition: 'x'.repeat(501), recordedBy: 'a', lane: LIGHT })
    ).toThrow(/one sentence/u);
    expect(auditRecords).toEqual([]);
  });

  it('needs a session condition before a verdict, and refuses outside the light lane', () => {
    expect(() =>
      recordSessionAcceptanceVerdict({
        verdict: 'accepted',
        recordedBy: 'agent',
        lane: LIGHT,
        sessionCondition: null,
      })
    ).toThrow(/no acceptance condition.*kyberion goal/su);
    expect(() =>
      recordSessionAcceptanceVerdict({
        verdict: 'accepted',
        recordedBy: 'agent',
        lane: FULL,
        sessionCondition: CONDITION,
      })
    ).toThrow(/full lane/u);
    expect(auditRecords).toEqual([]);
  });

  it('records a verdict as relayed unless a human is named', () => {
    const relayed = recordSessionAcceptanceVerdict({
      verdict: 'accepted',
      recordedBy: 'agent',
      lane: LIGHT,
      sessionCondition: CONDITION,
      hostSession: 'S1',
      now: new Date('2026-12-05T01:00:00.000Z'),
    });
    expect(relayed).toMatchObject({ scope: 'session', verdict: 'accepted', source: 'relayed' });
    const human = recordSessionAcceptanceVerdict({
      verdict: 'reworked',
      recordedBy: 'agent',
      lane: LIGHT,
      sessionCondition: CONDITION,
      decidedBy: OWNER,
      note: 'shorter',
    });
    expect(human).toMatchObject({ source: 'human', decided_by: OWNER, note: 'shorter' });
    expect(
      auditRecords.map((r) => [r.action, (r.metadata as Record<string, unknown>).source])
    ).toEqual([
      [SESSION_ACCEPTANCE_VERDICT_ACTION, 'relayed'],
      [SESSION_ACCEPTANCE_VERDICT_ACTION, 'human'],
    ]);
    expect(auditRecords[0]!.metadata).toMatchObject({
      host_session: 'S1',
      condition: 'The doc reads well',
    });
    expect(() =>
      recordSessionAcceptanceVerdict({
        verdict: 'silent' as never,
        recordedBy: 'agent',
        lane: LIGHT,
        sessionCondition: CONDITION,
      })
    ).toThrow(/Unknown verdict/u);
  });
});
