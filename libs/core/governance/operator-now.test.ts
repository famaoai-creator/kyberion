import { describe, expect, it } from 'vitest';
import type { Charter } from './accountability-charter.js';
import {
  buildOperatorNow,
  deriveVerdictState,
  renderOperatorNowText,
  summarizeApprovalDelegationDemand,
  type OperatorNowSources,
} from './operator-now.js';

const NOW = new Date('2026-12-02T05:00:00.000Z');

function charter(overrides: Partial<Charter> = {}): Charter {
  return {
    charter_id: 'ch-person-01',
    scope: { kind: 'person' },
    accountable: {
      actor: 'user:owner',
      authority_basis: { kind: 'self' } as Charter['accountable']['authority_basis'],
      accepted_at: '2026-12-01T00:00:00.000Z',
      expires_at: '2026-12-31T00:00:00.000Z',
      statement_sha256: 'x'.repeat(64),
      deputies: [],
    },
    envelope: {
      money: { currency: 'JPY', per_action: 1000, per_day: 5000, per_month: 50000 },
      data_tier: { read: ['public'], write: ['public'] },
      external_effects: {
        publish_public: 'allow',
        payment: 'forbid',
        send_message_external: 'allow_with_review',
      },
      irreversible: 'forbid',
    },
    appetite: {
      max_loss_per_incident: 1000,
      reputational_class_max: 'B',
      blast_radius_max: { recipients: 1, systems: 1 },
      tripwires: ['manual-stop'],
    },
    ...overrides,
  } as Charter;
}

function sources(overrides: Partial<OperatorNowSources> = {}): OperatorNowSources {
  return {
    now: NOW,
    identity_name: 'Owner',
    operations_halted: false,
    charters: [],
    missions: [],
    ...overrides,
  };
}

describe('buildOperatorNow', () => {
  it('is safe mode with the onboarded identity when no charter is in force (D2)', () => {
    const snapshot = buildOperatorNow(sources());
    expect(snapshot.mode).toBe('safe');
    expect(snapshot.mode_reason).toBe('no_charter');
    expect(snapshot.responsible).toEqual({ actor: null, name: 'Owner', basis: 'identity' });
    expect(snapshot.baseline).toEqual({ reads: true, reversible_changes: true });
    expect(snapshot.next).toEqual([{ kind: 'propose_charter' }]);
  });

  it('asks for a fresh draft and says why when the pending draft was refused', () => {
    const refused = { scope: 'person', reason: 'pending_digest_mismatch: edited' };
    const snapshot = buildOperatorNow(sources({ refused_charter_proposal: refused }));
    expect(snapshot.next).toEqual([{ kind: 'redraft_charter', ...refused }]);
    for (const locale of ['en', 'ja'] as const) {
      const text = renderOperatorNowText(snapshot, { locale });
      expect(text).not.toMatch(/cli:now_/u);
      expect(text).toContain('pending_digest_mismatch: edited');
      expect(text).toContain('pnpm kyberion charter propose');
    }
    const chartered = buildOperatorNow(
      sources({
        refused_charter_proposal: refused,
        charters: [
          {
            charter: charter(),
            usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] },
          },
        ],
      })
    );
    expect(chartered.next.map((n) => n.kind)).toContain('redraft_charter');
  });

  it('stays in safe mode instead of halting when onboarding has not run (D2)', () => {
    const snapshot = buildOperatorNow(sources({ identity_name: null }));
    expect(snapshot.mode).toBe('safe');
    expect(snapshot.mode_reason).toBe('not_onboarded');
    expect(snapshot.responsible.basis).toBe('none');
    expect(snapshot.baseline.reversible_changes).toBe(true);
    expect(snapshot.next.map((n) => n.kind)).toEqual(['onboard', 'propose_charter']);
  });

  it('is chartered and lists only allowed effects and remaining budget', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [
          {
            charter: charter(),
            usage: { spent_today: 1200, spent_this_month: 1200, tripwires_hit: [] },
          },
        ],
      })
    );
    expect(snapshot.mode).toBe('chartered');
    expect(snapshot.responsible).toEqual({ actor: 'user:owner', name: 'Owner', basis: 'charter' });
    expect(snapshot.charters[0].external_effects).toEqual([
      { effect: 'publish_public', policy: 'allow' },
      { effect: 'send_message_external', policy: 'allow_with_review' },
    ]);
    expect(snapshot.charters[0].money.remaining_today).toBe(3800);
    expect(snapshot.next).toEqual([{ kind: 'proceed' }]);
  });

  it('never reports negative remaining budget', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [
          {
            charter: charter(),
            usage: { spent_today: 9000, spent_this_month: 9000, tripwires_hit: [] },
          },
        ],
      })
    );
    expect(snapshot.charters[0].money.remaining_today).toBe(0);
  });

  it('halts on a standing tripwire and forbids even reversible changes', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [
          {
            charter: charter(),
            usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: ['manual-stop'] },
          },
        ],
      })
    );
    expect(snapshot.mode).toBe('halted');
    expect(snapshot.mode_reason).toBe('tripwire');
    expect(snapshot.baseline).toEqual({ reads: true, reversible_changes: false });
    expect(snapshot.next[0]).toEqual({ kind: 'clear_halt' });
  });

  it('puts an operations halt above any charter', () => {
    const snapshot = buildOperatorNow(
      sources({
        operations_halted: true,
        charters: [
          { charter: charter(), usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] } },
        ],
      })
    );
    expect(snapshot.mode).toBe('halted');
    expect(snapshot.mode_reason).toBe('operations_halted');
  });

  it('orders the personal charter first', () => {
    const org = charter({
      charter_id: 'aa-org',
      scope: { kind: 'organization', tenant_slug: 'acme' },
      accountable: { ...charter().accountable, actor: 'user:officer' },
    });
    const snapshot = buildOperatorNow(
      sources({
        charters: [
          { charter: org, usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] } },
          { charter: charter(), usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] } },
        ],
      })
    );
    expect(snapshot.charters.map((c) => c.charter_id)).toEqual(['ch-person-01', 'aa-org']);
    expect(snapshot.responsible.actor).toBe('user:owner');
  });

  it('asks for an acceptance condition unless the requester verifies it (D3)', () => {
    const snapshot = buildOperatorNow(
      sources({
        missions: [
          {
            mission_id: 'MSN-B',
            requested_result: 'Ship the report',
            success_criteria: ['Tests pass'],
            verification_method: 'test',
          },
          {
            mission_id: 'MSN-A',
            requested_result: 'Draft the plan',
            success_criteria: ['I can decide what to build next'],
            verification_method: 'human_acceptance',
          },
        ],
      })
    );
    expect(snapshot.work.map((w) => [w.mission_id, w.human_acceptance])).toEqual([
      ['MSN-A', true],
      ['MSN-B', false],
    ]);
    expect(snapshot.next).toEqual([
      { kind: 'propose_charter' },
      { kind: 'ask_acceptance_condition', mission_id: 'MSN-B' },
    ]);
  });
});

describe('renderOperatorNowText', () => {
  it('renders plain language in both locales without leaking vocabulary keys', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [
          {
            charter: charter(),
            usage: { spent_today: 1200, spent_this_month: 1200, tripwires_hit: [] },
          },
        ],
        missions: [
          {
            mission_id: 'MSN-A',
            requested_result: 'Draft the plan',
            success_criteria: [],
          },
        ],
      })
    );
    for (const locale of ['en', 'ja'] as const) {
      const text = renderOperatorNowText(snapshot, { locale });
      expect(text).not.toMatch(/cli:now_/u);
      expect(text).toContain('ch-person-01');
      expect(text).toContain('3800/5000 JPY');
      expect(text).toContain('MSN-A');
    }
    expect(renderOperatorNowText(snapshot, { locale: 'ja' })).toContain('受け入れ条件');
  });
});

describe('work lane', () => {
  const narrow = charter({
    envelope: {
      money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
      data_tier: { read: ['public'], write: ['public'] },
      external_effects: { payment: 'forbid' },
      irreversible: 'named_actions_only',
    },
  });
  const laneFacts = (overrides: Partial<NonNullable<OperatorNowSources['lane_facts']>> = {}) => ({
    operations_halted: false,
    tenant_selected: false,
    active_missions: [],
    person_charters: [{ charter: narrow, tripwires_hit: [] }],
    escalations: [],
    ...overrides,
  });
  const usage = { spent_today: 0, spent_this_month: 0, tripwires_hit: [] };

  it('is full without lane facts, and keeps the current next actions', () => {
    const snapshot = buildOperatorNow(sources());
    expect(snapshot.lane).toBe('full');
    expect(snapshot.lane_reasons).toEqual(['lane_facts_unavailable']);
    expect(snapshot.next).toEqual([{ kind: 'propose_charter' }]);
  });

  it('is light under a narrow person charter and says to proceed, never to start a mission', () => {
    const snapshot = buildOperatorNow(
      sources({ charters: [{ charter: narrow, usage }], lane_facts: laneFacts() })
    );
    expect(snapshot.lane).toBe('light');
    expect(snapshot.lane_reasons).toEqual([]);
    expect(snapshot.next).toEqual([{ kind: 'proceed' }]);
  });

  it('does not say proceed while an acceptance condition is still to be asked', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: laneFacts({ active_missions: [{ mission_id: 'MSN-A', tier: 'public' }] }),
        missions: [{ mission_id: 'MSN-A', success_criteria: [] }],
      })
    );
    expect(snapshot.lane).toBe('light');
    expect(snapshot.next).toEqual([{ kind: 'ask_acceptance_condition', mission_id: 'MSN-A' }]);
  });

  it('is full with reasons when a tenant is selected or an approval was requested', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: laneFacts({
          tenant_selected: true,
          escalations: [
            { kind: 'approval_request', at: NOW.toISOString(), action: 'approval_gate' },
          ],
        }),
        missions: [{ mission_id: 'MSN-A', success_criteria: [] }],
      })
    );
    expect(snapshot.lane).toBe('full');
    expect(snapshot.lane_reasons).toEqual(['tenant_selected', 'escalated_approval_request']);
    expect(snapshot.next).toEqual([{ kind: 'ask_acceptance_condition', mission_id: 'MSN-A' }]);
  });

  it('renders the lane line in both locales without leaking vocabulary keys', () => {
    const light = buildOperatorNow(
      sources({ charters: [{ charter: narrow, usage }], lane_facts: laneFacts() })
    );
    const full = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: laneFacts({ tenant_selected: true }),
      })
    );
    for (const locale of ['en', 'ja'] as const) {
      for (const snapshot of [light, full]) {
        expect(renderOperatorNowText(snapshot, { locale })).not.toMatch(/cli:now_/u);
      }
    }
    expect(renderOperatorNowText(light, { locale: 'en' })).toContain('Lane: light');
    expect(renderOperatorNowText(full, { locale: 'en' })).toContain(
      'Lane: full — the mission gate applies (a tenant is selected)'
    );
    expect(renderOperatorNowText(full, { locale: 'ja' })).toContain('テナントを選択中');
  });
});

describe('captured acceptance candidate (conversational capture, D3)', () => {
  const narrow = charter({
    envelope: {
      money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
      data_tier: { read: ['public'], write: ['public'] },
      external_effects: { payment: 'forbid' },
      irreversible: 'named_actions_only',
    },
  });
  const usage = { spent_today: 0, spent_this_month: 0, tripwires_hit: [] };
  const lightFacts = (missions: Array<{ mission_id: string; tier: string }> = []) => ({
    operations_halted: false,
    tenant_selected: false,
    active_missions: missions,
    person_charters: [{ charter: narrow, tripwires_hit: [] }],
    escalations: [],
  });
  const candidate = (
    overrides: Partial<NonNullable<OperatorNowSources['acceptance_candidate']>> = {}
  ): NonNullable<OperatorNowSources['acceptance_candidate']> => ({
    id: 'AUD-C1',
    captured_at: '2026-12-02T04:55:00.000Z',
    expires_at: '2026-12-02T05:25:00.000Z',
    kind: 'condition',
    text: 'CSV opens in Excel',
    verdict: null,
    text_withheld: false,
    host_session: 'S1',
    host: 'claude',
    target: { scope: 'mission', mission_id: 'MSN-A' },
    status: 'pending',
    ...overrides,
  });

  it('asks the one confirmation question instead of the generic one for the same mission', () => {
    const snapshot = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: lightFacts([{ mission_id: 'MSN-A', tier: 'public' }]),
        missions: [
          { mission_id: 'MSN-A', success_criteria: [] },
          { mission_id: 'MSN-B', success_criteria: [] },
        ],
        acceptance_candidates: [candidate()],
      })
    );
    expect(snapshot.next).toEqual([
      {
        kind: 'confirm_acceptance_candidate',
        candidate_id: 'AUD-C1',
        candidate_kind: 'condition',
        text: 'CSV opens in Excel',
        verdict: null,
        mission_id: 'MSN-A',
      },
      { kind: 'ask_acceptance_condition', mission_id: 'MSN-B' },
    ]);
    const en = renderOperatorNowText(snapshot, { locale: 'en' });
    expect(en).toContain('record "CSV opens in Excel" as the acceptance condition (for MSN-A)?');
    expect(en).toContain('pnpm kyberion goal --confirm-candidate AUD-C1');
    expect(en).toContain('pnpm kyberion goal --reject-candidate AUD-C1');
    expect(renderOperatorNowText(snapshot, { locale: 'ja' })).toContain(
      '完了条件を『CSV opens in Excel』として記録しますか？'
    );
  });

  it('withholds proceed in the light lane while a session candidate is pending', () => {
    const verdict = candidate({
      kind: 'verdict',
      text: null,
      verdict: 'ok',
      target: { scope: 'session' },
    });
    const snapshot = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: lightFacts(),
        acceptance_candidates: [verdict],
        session_condition_recorded: true,
      })
    );
    expect(snapshot.lane).toBe('light');
    expect(snapshot.next).toEqual([
      {
        kind: 'confirm_acceptance_candidate',
        candidate_id: 'AUD-C1',
        candidate_kind: 'verdict',
        text: null,
        verdict: 'ok',
        mission_id: null,
      },
    ]);
    for (const locale of ['en', 'ja'] as const)
      expect(renderOperatorNowText(snapshot, { locale })).not.toMatch(/cli:now_/u);
    expect(renderOperatorNowText(snapshot, { locale: 'en' })).toContain(
      'record the verdict "accepted" (this session, no mission)?'
    );
  });

  it('asks the person to restate a withheld condition, and ignores a non-pending candidate', () => {
    const withheld = buildOperatorNow(
      sources({
        missions: [{ mission_id: 'MSN-A', success_criteria: [] }],
        acceptance_candidates: [candidate({ text: null, text_withheld: true })],
      })
    );
    expect(renderOperatorNowText(withheld, { locale: 'en' })).toContain(
      'pnpm kyberion goal "<their words>" --confirm-candidate AUD-C1'
    );
    const expired = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: lightFacts(),
        acceptance_candidates: [candidate({ status: 'expired' })],
      })
    );
    expect(expired.next).toEqual([{ kind: 'proceed' }]);
  });

  it('does not offer a candidate the CLI could not confirm, nor hold back proceed for it', () => {
    const light = { charters: [{ charter: narrow, usage }], lane_facts: lightFacts() };
    const sessionVerdict = candidate({
      kind: 'verdict',
      text: null,
      verdict: 'ok',
      target: { scope: 'session' },
    });
    // A session verdict with no session condition.
    expect(
      buildOperatorNow(sources({ ...light, acceptance_candidates: [sessionVerdict] })).next
    ).toEqual([{ kind: 'proceed' }]);
    // A session candidate while a mission is active: the generic question stays.
    const withMission = buildOperatorNow(
      sources({
        charters: [{ charter: narrow, usage }],
        lane_facts: lightFacts([{ mission_id: 'MSN-A', tier: 'public' }]),
        missions: [{ mission_id: 'MSN-A', success_criteria: [] }],
        acceptance_candidates: [candidate({ target: { scope: 'session' } })],
      })
    );
    expect(withMission.next).toEqual([{ kind: 'ask_acceptance_condition', mission_id: 'MSN-A' }]);
    // A session candidate outside the light lane.
    expect(
      buildOperatorNow(
        sources({ acceptance_candidates: [candidate({ target: { scope: 'session' } })] })
      ).next
    ).toEqual([{ kind: 'propose_charter' }]);
    // A mission verdict on a mission without a condition in the requester's words.
    const noCondition = buildOperatorNow(
      sources({
        ...light,
        missions: [{ mission_id: 'MSN-A', success_criteria: [] }],
        acceptance_candidates: [candidate({ kind: 'verdict', text: null, verdict: 'ok' })],
      })
    );
    expect(noCondition.next).toEqual([{ kind: 'ask_acceptance_condition', mission_id: 'MSN-A' }]);
    // A condition that differs from the mission's agreed one, or a mission not in progress.
    const agreed = buildOperatorNow(
      sources({
        ...light,
        missions: [
          {
            mission_id: 'MSN-A',
            success_criteria: ['Something agreed'],
            verification_method: 'human_acceptance',
          },
        ],
        acceptance_candidates: [candidate()],
      })
    );
    expect(agreed.next.map((n) => n.kind)).not.toContain('confirm_acceptance_candidate');
    expect(
      buildOperatorNow(sources({ ...light, acceptance_candidates: [candidate()] })).next
    ).toEqual([{ kind: 'proceed' }]);
  });
});

describe('captured candidates: delivered work and the newest confirmable one (F1/F3/F5)', () => {
  const base = {
    id: 'AUD-V',
    captured_at: '2026-12-02T04:55:00.000Z',
    expires_at: '2026-12-02T05:25:00.000Z',
    kind: 'verdict' as const,
    text: null,
    verdict: 'ok' as const,
    text_withheld: false,
    host_session: 'S1',
    host: 'claude',
    target: { scope: 'mission' as const, mission_id: 'MSN-D' },
    status: 'pending' as const,
  };
  const delivered = {
    mission_id: 'MSN-D',
    success_criteria: ['CSV opens in Excel'],
    verification_method: 'human_acceptance',
    status: 'validating',
    verdict: null,
    last_event_at: '2026-12-02T04:00:00.000Z',
  };

  it('offers a verdict candidate on a delivered mission waiting for a verdict, instead of ask_verdict', () => {
    const snapshot = buildOperatorNow(
      sources({ missions: [delivered], acceptance_candidates: [base] })
    );
    expect(snapshot.next.filter((n) => n.kind !== 'propose_charter')).toEqual([
      {
        kind: 'confirm_acceptance_candidate',
        candidate_id: 'AUD-V',
        candidate_kind: 'verdict',
        text: null,
        verdict: 'ok',
        mission_id: 'MSN-D',
      },
    ]);
    // Without the candidate the generic verdict question is asked.
    expect(buildOperatorNow(sources({ missions: [delivered] })).next).toContainEqual({
      kind: 'ask_verdict',
      mission_id: 'MSN-D',
    });
  });

  it('does not offer a verdict on a mission that is not waiting for one, nor a condition on delivered work', () => {
    const accepted = {
      ...delivered,
      verdict: { verdict: 'accepted', source: 'human' as const, at: 'x' },
    };
    expect(
      buildOperatorNow(sources({ missions: [accepted], acceptance_candidates: [base] })).next.map(
        (n) => n.kind
      )
    ).not.toContain('confirm_acceptance_candidate');
    const condition = { ...base, kind: 'condition' as const, verdict: null, text: 'x' };
    expect(
      buildOperatorNow(
        sources({ missions: [delivered], acceptance_candidates: [condition] })
      ).next.map((n) => n.kind)
    ).not.toContain('confirm_acceptance_candidate');
  });

  it('asks the newest confirmable candidate, skipping a newer unconfirmable one', () => {
    const older = { ...base, id: 'AUD-OLD', captured_at: '2026-12-02T04:50:00.000Z' };
    const newer = {
      ...base,
      id: 'AUD-NEW',
      kind: 'condition' as const,
      verdict: null,
      text: 't',
      target: { scope: 'session' as const },
    };
    const snapshot = buildOperatorNow(
      sources({ missions: [delivered], acceptance_candidates: [older, newer] })
    );
    expect(snapshot.next).toContainEqual(
      expect.objectContaining({ kind: 'confirm_acceptance_candidate', candidate_id: 'AUD-OLD' })
    );
  });
});

describe('deriveVerdictState (D3: silence is not acceptance)', () => {
  const base = { verification_method: 'human_acceptance', status: 'completed' };
  it('reports the latest recorded verdict as is', () => {
    expect(
      deriveVerdictState(
        { ...base, verdict: { verdict: 'reworked', source: 'human', at: '2026-12-01T00:00:00Z' } },
        NOW
      )
    ).toBe('reworked');
  });

  it('waits, then turns silent after three days without a verdict', () => {
    expect(deriveVerdictState({ ...base, last_event_at: '2026-12-01T00:00:00.000Z' }, NOW)).toBe(
      'awaiting'
    );
    expect(deriveVerdictState({ ...base, last_event_at: '2026-11-28T00:00:00.000Z' }, NOW)).toBe(
      'silent'
    );
  });

  it('has nothing to say before delivery or without a human-checked condition', () => {
    expect(deriveVerdictState({ ...base, status: 'active' }, NOW)).toBeNull();
    expect(deriveVerdictState({ ...base, verification_method: 'test' }, NOW)).toBeNull();
  });

  it('asks for a verdict on delivered work and shows relayed verdicts as such', () => {
    const snapshot = buildOperatorNow(
      sources({
        missions: [
          {
            mission_id: 'MSN-A',
            success_criteria: ['I can decide'],
            verification_method: 'human_acceptance',
            status: 'validating',
            last_event_at: '2026-12-02T04:00:00.000Z',
          },
          {
            mission_id: 'MSN-B',
            success_criteria: ['It ships'],
            verification_method: 'human_acceptance',
            status: 'completed',
            verdict: { verdict: 'accepted', source: 'relayed', at: '2026-12-02T04:00:00.000Z' },
          },
        ],
      })
    );
    expect(snapshot.next).toContainEqual({ kind: 'ask_verdict', mission_id: 'MSN-A' });
    expect(snapshot.work.find((w) => w.mission_id === 'MSN-B')).toMatchObject({
      verdict: 'accepted',
      verdict_source: 'relayed',
    });
    const text = renderOperatorNowText(snapshot, { locale: 'en' });
    expect(text).toContain('Verdict: delivered, waiting for your verdict');
    expect(text).toContain('Verdict (relayed): accepted');
  });
});

describe('repeated delegable approvals', () => {
  const grant = {
    operation_id: 'vcs:pr_create',
    repository: 'https://github.com/acme/widgets',
  } as const;
  const record = (
    id: string,
    overrides: Record<string, unknown> = {}
  ): Parameters<typeof summarizeApprovalDelegationDemand>[0][number] => ({
    id,
    status: 'approved',
    requestedAt: '2026-12-01T00:00:00.000Z',
    delegation_target: grant,
    ...overrides,
  });
  const three = [record('a'), record('b'), record('c')];

  it('reports a target asked for three times and not covered by a charter', () => {
    expect(summarizeApprovalDelegationDemand(three, [], NOW)).toEqual([
      { grant, requests: 3, pending_request_id: null },
    ]);
  });

  it('ignores covered, rejected, rare, old, tenant-scoped and undelegable requests', () => {
    const none = (records: typeof three, covered: (typeof grant)[] = []) =>
      expect(summarizeApprovalDelegationDemand(records, covered, NOW)).toEqual([]);
    none(three, [grant]);
    none([...three, record('d', { status: 'rejected' })]);
    none([...three, record('d', { revocation: { revokedAt: 'x' } })]);
    none([...three.slice(0, 2), record('c', { status: 'cancelled' })]);
    none(
      three.map((r) => ({
        ...r,
        delegation_target: { operation_id: 'network:shell', cmd: 'echo a\nid' } as never,
      }))
    );
    none(three.slice(0, 2));
    none(three.map((r) => ({ ...r, requestedAt: '2026-10-01T00:00:00.000Z' })));
    none(three.map((r) => ({ ...r, scope: { tenant_slug: 'acme' } as unknown as typeof r.scope })));
    none(three.map((r) => ({ ...r, delegation_target: undefined })));
  });

  it('suggests delegating only under a charter, with no draft waiting and no halt', () => {
    const base = {
      charters: [
        {
          charter: charter(),
          usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] as string[] },
        },
      ],
      delegation_demand: summarizeApprovalDelegationDemand(three, [], NOW),
    };
    const kinds = (overrides: Partial<OperatorNowSources>) =>
      buildOperatorNow(sources({ ...base, ...overrides })).next.map((n) => n.kind);
    expect(kinds({})).toEqual(['delegate_repeated_approval']);
    const under = (c: Charter) =>
      kinds({
        charters: [
          { charter: c, usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] } },
        ],
      });
    const base_charter = charter();
    expect(
      under(charter({ appetite: { ...base_charter.appetite, reputational_class_max: 'A' } }))
    ).not.toContain('delegate_repeated_approval');
    expect(
      under(
        charter({
          envelope: { ...base_charter.envelope, data_tier: { read: [], write: [] } },
        })
      )
    ).not.toContain('delegate_repeated_approval');
    expect(under(charter({ scope: { kind: 'organization', tenant_slug: 'acme' } }))).not.toContain(
      'delegate_repeated_approval'
    );
    expect(kinds({ operations_halted: true })).not.toContain('delegate_repeated_approval');
    expect(
      kinds({ pending_charter_proposal: { scope: 'person', proposed_at: 'x' } })
    ).not.toContain('delegate_repeated_approval');
  });

  it('names the pending request when there is one, else the exact preview command', () => {
    const pending = [...three, record('REQ-1', { status: 'pending' })];
    const command = (records: typeof three, profile_dir?: string) => {
      const action = buildOperatorNow(
        sources({
          charters: [
            {
              charter: charter(),
              usage: { spent_today: 0, spent_this_month: 0, tripwires_hit: [] },
            },
          ],
          delegation_demand: summarizeApprovalDelegationDemand(records, [], NOW),
          profile_dir,
        })
      ).next[0];
      return action?.kind === 'delegate_repeated_approval' ? action.command : '';
    };
    expect(command(pending)).toBe("pnpm kyberion approvals --delegate 'REQ-1'");
    expect(command(three)).toContain(
      "--grant 'vcs:pr_create' --grant-field 'repository=https://github.com/acme/widgets'"
    );
    expect(command(three)).toMatch(/ --out ('[^']+') && .* request --file \1$/u);
    const quoted = three.map((r) => ({
      ...r,
      delegation_target: {
        operation_id: 'vcs:push',
        repository: 'https://github.com/acme/widgets',
        branch: "x';id;'y",
      } as const,
    }));
    expect(command(quoted)).toContain("'branch=x'\\'';id;'\\''y'");
    expect(command(three, 'knowledge/personal/stances/acme')).toContain(
      " --out 'knowledge/personal/stances/acme/delegation-preview-"
    );
    expect(
      summarizeApprovalDelegationDemand(
        three.map((r) => ({
          ...r,
          delegation_target: { operation_id: 'network:shell', cmd: 'a\\b' } as never,
        })),
        [],
        NOW
      )
    ).toEqual([]);
  });
});

describe('lessons hint (MSN-MEMORY-REACH B2)', () => {
  const delivered = {
    mission_id: 'MSN-A',
    success_criteria: ['I can decide'],
    verification_method: 'human_acceptance',
    status: 'validating',
    last_event_at: '2026-12-02T04:00:00.000Z',
  };

  it('says how many lessons were shown when a verdict is pending', () => {
    const snapshot = buildOperatorNow(sources({ missions: [delivered], session_lessons_shown: 3 }));
    expect(snapshot.lessons_hint).toEqual({ count: 3 });
    const text = renderOperatorNowText(snapshot, { locale: 'en' });
    expect(text).toContain(
      '3 past lessons were shown in this session. When you confirm the result you can also confirm which ones helped.'
    );
    expect(renderOperatorNowText(snapshot, { locale: 'ja' })).toContain('過去の教訓を 3 件');
  });

  it('stays quiet without a pending verdict or without lessons', () => {
    expect(buildOperatorNow(sources({ session_lessons_shown: 3 })).lessons_hint).toBeUndefined();
    expect(buildOperatorNow(sources({ missions: [delivered] })).lessons_hint).toBeUndefined();
  });
});
