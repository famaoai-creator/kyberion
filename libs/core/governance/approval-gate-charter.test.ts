import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentActor } from '../contracts/actor.js';
import type { Charter, CharterAction, CharterDecision } from './accountability-charter.js';

vi.mock('./approval-policy.js', () => ({ resolveApprovalPolicy: vi.fn() }));
vi.mock('./audit-chain.js', () => ({ auditChain: { record: vi.fn() } }));
vi.mock('./governance-action-recorder.js', () => ({ recordGovernanceAction: vi.fn() }));
vi.mock('../surface/operator-notifications.js', () => ({ notifyOperator: vi.fn() }));
vi.mock('./accountability-charter-registry.js', () => ({
  evaluateUnderCharter: vi.fn(),
  recordCharterConsumption: vi.fn(),
  recordCharterDenial: vi.fn(),
  // The lock is the registry's I/O seam; the gate's unit tests exercise the
  // decision, not the filesystem, so the lock is a pass-through here.
  withCharterDecisionLock: vi.fn((_scope: unknown, fn: () => unknown) => fn()),
}));

import {
  isCharterEligiblePolicy,
  runCharterGate,
  shouldSampleCharterAudit,
} from './approval-gate-charter.js';
import { resolveApprovalPolicy } from './approval-policy.js';
import { auditChain } from './audit-chain.js';
import { notifyOperator } from '../surface/operator-notifications.js';
import {
  evaluateUnderCharter,
  recordCharterConsumption,
  recordCharterDenial,
} from './accountability-charter-registry.js';

const policy = vi.mocked(resolveApprovalPolicy);
const evaluate = vi.mocked(evaluateUnderCharter);
const consume = vi.mocked(recordCharterConsumption);
const deny = vi.mocked(recordCharterDenial);
const audit = vi.mocked(auditChain.record);
const notify = vi.mocked(notifyOperator);

const CHARTER = { charter_id: 'chr-acme-1', envelope: {} } as unknown as Charter;
const ACTION: CharterAction = {
  actor: agentActor('kyberion://agent/acme/worker', 'user:owner'),
  action_class: 'payment',
  amount: 1000,
  reversible: true,
};
const decision = (over: Partial<CharterDecision>): CharterDecision => ({
  decision: 'allow',
  reasons: ['within_charter'],
  consumption: { money: 1000, loss: 0 },
  responsible: 'user:owner',
  charter_id: 'chr-acme-1',
  ...over,
});
const run = (decisionRightsEscalates?: boolean) =>
  runCharterGate({
    decisionRightsEscalates,
    charter: { scope: { kind: 'organization', tenant_slug: 'acme' }, action: ACTION },
    agentId: 'agent-1',
    operationId: 'payment:send',
    intentId: 'pay',
    correlationId: 'corr-1',
    now: new Date('2026-10-01T00:00:00.000Z'),
  });

describe('isCharterEligiblePolicy', () => {
  it('lets a charter carry ordinary policy rules', () => {
    expect(
      isCharterEligiblePolicy({
        requiresApproval: true,
        missingRequirements: ['approval_confirmation'],
        matchedRuleId: 'send-email',
      })
    ).toBe(true);
    expect(isCharterEligiblePolicy({ requiresApproval: false, missingRequirements: [] })).toBe(
      true
    );
  });
  it('never carries runtime-floor or mandatory policies', () => {
    expect(
      isCharterEligiblePolicy({
        requiresApproval: true,
        missingRequirements: ['approval_confirmation'],
        matchedRuleId: 'ordinary-policy',
        mandatoryApproval: true,
      })
    ).toBe(false);
    for (const matchedRuleId of ['injection-suspected-override', 'strict-posture-floor']) {
      expect(
        isCharterEligiblePolicy({ requiresApproval: true, missingRequirements: [], matchedRuleId })
      ).toBe(false);
    }
  });
  it('honours governed charterEligible from the matched rule', () => {
    // Danger-pattern rules ship charter_eligible:false in approval-policy.json —
    // the resolution carries that decision; the gate no longer hard-codes ids.
    for (const matchedRuleId of [
      'fallback-dangerous-shell',
      'fallback-dangerous-egress',
      'fallback-dangerous-secret',
      'fallback-dangerous-deploy',
      'secret-grant-access',
    ]) {
      expect(
        isCharterEligiblePolicy({
          requiresApproval: true,
          missingRequirements: [],
          matchedRuleId,
          charterEligible: false,
        })
      ).toBe(false);
    }
    // The same determination is adjustable via policy data: an explicit
    // charter_eligible:true rule wins even over a dual_key requirement.
    expect(
      isCharterEligiblePolicy({
        requiresApproval: true,
        missingRequirements: ['dual_key_confirmation'],
        matchedRuleId: 'org-delegated-secret',
        charterEligible: true,
      })
    ).toBe(true);
  });
  it('falls back conservatively when the resolution carries no policy decision', () => {
    expect(
      isCharterEligiblePolicy({
        requiresApproval: true,
        missingRequirements: ['dual_key_confirmation'],
        matchedRuleId: 'x',
      })
    ).toBe(false);
    expect(
      isCharterEligiblePolicy({
        requiresApproval: true,
        missingRequirements: [],
        matchedRuleId: 'x',
      })
    ).toBe(true);
  });
});

describe('runCharterGate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    policy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: ['approval_confirmation'],
      matchedRuleId: 'send-money',
    });
  });

  it('no active charter → none, nothing recorded (legacy gate runs)', () => {
    evaluate.mockReturnValue(null);
    expect(run()).toEqual({ kind: 'none' });
    expect(consume).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('inside the charter → allow, consumption recorded once with the correlation id, audited against the responsible human', () => {
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    const out = run();
    expect(out.kind).toBe('allow');
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume.mock.calls[0][5]).toBe('corr-1');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 'allowed',
        metadata: expect.objectContaining({
          charter_id: 'chr-acme-1',
          responsible: 'user:owner',
          on_behalf_of: 'user:owner',
        }),
      })
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it('the decision-rights matrix escalates: the charter stands in only when it explicitly supersedes', () => {
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    // Default charter: the matrix wins — a human decides, nothing is consumed.
    const held = run(true);
    expect(held.kind).toBe('require_approval');
    expect(held).toMatchObject({ reason: expect.stringContaining('does not supersede') });
    expect(consume).not.toHaveBeenCalled();
    // A charter whose accountable human signed off on superseding the matrix.
    evaluate.mockReturnValue({
      charter: { ...CHARTER, envelope: { supersedes_decision_rights: true } } as unknown as Charter,
      decision: decision({}),
    });
    expect(run(true).kind).toBe('allow');
    expect(consume).toHaveBeenCalledTimes(1);
    // No escalation: the flag is irrelevant.
    consume.mockClear();
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    expect(run(false).kind).toBe('allow');
    expect(run(undefined).kind).toBe('allow');
  });

  it('a named, organization-delegable decision type stands in for a human-acceptance escalation only', () => {
    const named = {
      ...CHARTER,
      envelope: { delegated_decisions: { meeting_scheduling: 'allow' } },
    } as unknown as Charter;
    const gate = (
      action: CharterAction,
      delegable: boolean,
      payloadType = 'meeting_scheduling',
      amountUnknown = false
    ) =>
      runCharterGate({
        decisionRightsEscalates: true,
        decisionRightsCharterDelegable: delegable,
        charter: {
          scope: { kind: 'organization', tenant_slug: 'acme' },
          action,
          ...(amountUnknown ? { amountUnknown } : {}),
        },
        agentId: 'agent-1',
        operationId: 'calendar:confirm',
        correlationId: 'corr-2',
        payload: { decision_type: payloadType },
        now: new Date('2026-10-01T00:00:00.000Z'),
      });
    evaluate.mockReturnValue({ charter: named, decision: decision({}) });
    const scheduling = { ...ACTION, decision_type: 'meeting_scheduling' };
    expect(gate(scheduling, true).kind).toBe('allow');
    // The named type must be the one the matrix evaluated.
    expect(gate(scheduling, true, 'external_reply').kind).toBe('require_approval');
    // Money the envelope cannot price never runs on the charter alone.
    expect(gate(scheduling, true, 'meeting_scheduling', true).kind).toBe('require_approval');
    // Organization did not mark it delegable (or escalates for another reason).
    expect(gate(scheduling, false).kind).toBe('require_approval');
    // A legacy action without a named decision type never stands in.
    expect(gate(ACTION, true).kind).toBe('require_approval');
  });

  it('near the budget edge → allow and notify', async () => {
    evaluate.mockReturnValue({
      charter: CHARTER,
      decision: decision({
        decision: 'allow_notify',
        reasons: ['within_charter', 'budget_near_limit'],
      }),
    });
    expect(run().kind).toBe('allow');
    // The notice is fire-and-forget; the notifier loads on first use.
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        'decision_digest',
        expect.objectContaining({ title: expect.stringContaining('near its limit') })
      )
    );
  });

  it('inside the envelope but a hardened policy applies → a human still decides, and no budget is consumed', () => {
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    policy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: ['dual_key_confirmation'],
      matchedRuleId: 'fallback-dangerous-secret',
    });
    const out = run();
    expect(out.kind).toBe('require_approval');
    expect(consume).not.toHaveBeenCalled();
  });

  it('strict posture on an ordinary base rule never consumes the charter budget', () => {
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    policy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: ['approval_confirmation'],
      matchedRuleId: 'send-money',
      mandatoryApproval: true,
    });

    expect(run().kind).toBe('require_approval');
    expect(consume).not.toHaveBeenCalled();
  });

  it('outside the charter → require_approval, the denial and its amendment are recorded', () => {
    evaluate.mockReturnValue({
      charter: CHARTER,
      decision: decision({
        decision: 'deny',
        reasons: ['money.per_action exceeded'],
        consumption: { money: 0, loss: 0 },
        amendment: {
          field: 'envelope.money.per_action',
          current: 100,
          requested: 1000,
          reason: 'x',
        },
      }),
    });
    expect(run()).toEqual({ kind: 'require_approval', reason: 'money.per_action exceeded' });
    expect(deny).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 'denied',
        metadata: expect.objectContaining({
          amendment: expect.objectContaining({ field: 'envelope.money.per_action' }),
        }),
      })
    );
  });

  it('tripwire → stop, a hard block that names who can clear it', () => {
    evaluate.mockReturnValue({
      charter: CHARTER,
      decision: decision({ decision: 'stop', reasons: ['tripwire:audit-chain-gap'] }),
    });
    const out = run();
    expect(out).toMatchObject({ kind: 'stop', message: expect.stringContaining('[CHARTER_STOP]') });
    expect(consume).not.toHaveBeenCalled();
  });

  it('never takes information-flow facts from the untrusted payload', () => {
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    runCharterGate({
      charter: { scope: { kind: 'organization', tenant_slug: 'acme' }, action: ACTION },
      agentId: 'agent-1',
      operationId: 'payment:send',
      correlationId: 'corr-2',
      payload: {
        decision_type: 'meeting_scheduling',
        information_flow: {
          purpose: 'meeting_scheduling',
          recipient_class: 'known_counterparty',
          categories: ['routine_business'],
        },
      },
      now: new Date('2026-10-01T00:00:00.000Z'),
    });
    // The action evaluated is exactly the trusted one the caller built; a
    // payload fact is never merged in (it could otherwise widen the gate).
    expect(evaluate.mock.calls[0][1]).not.toHaveProperty('information_flow');
  });

  it('samples autonomous external egress for the operator without gating it', async () => {
    const sampled = Array.from({ length: 500 }, (_, i) => `sample-${i}`).find((id) =>
      shouldSampleCharterAudit(id)
    )!;
    evaluate.mockReturnValue({ charter: CHARTER, decision: decision({}) });
    const out = runCharterGate({
      charter: { scope: { kind: 'organization', tenant_slug: 'acme' }, action: ACTION },
      agentId: 'agent-1',
      operationId: 'payment:send',
      correlationId: sampled,
      now: new Date('2026-10-01T00:00:00.000Z'),
    });
    expect(out.kind).toBe('allow');
    expect(consume).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        'decision_digest',
        expect.objectContaining({
          title: expect.stringContaining('audit sample'),
          correlation_id: `charter-sample:chr-acme-1:${sampled}`,
        })
      )
    );
  });
});

describe('shouldSampleCharterAudit', () => {
  it('is deterministic, bounded by the rate, and never samples at rate 0', () => {
    expect(shouldSampleCharterAudit('corr', 0)).toBe(false);
    expect(shouldSampleCharterAudit('corr', 1)).toBe(true);
    expect(shouldSampleCharterAudit('corr')).toBe(shouldSampleCharterAudit('corr'));
    const ids = Array.from({ length: 2000 }, (_, i) => `id-${i}`);
    const sampled = ids.filter((id) => shouldSampleCharterAudit(id)).length;
    expect(sampled).toBeGreaterThan(0);
    expect(sampled).toBeLessThan(ids.length * 0.15);
  });
});
