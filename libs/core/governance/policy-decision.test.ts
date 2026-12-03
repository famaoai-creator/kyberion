import { describe, expect, it } from 'vitest';
import {
  NORMALIZED_POLICY_VERDICTS,
  VERDICT_NORMALIZATION,
  isPolicyDecisionEnvelope,
  normalizePolicyVerdict,
  policyDecisionAuditFields,
  policyDecisionEnvelope,
  policyDecisionFromAuditMetadata,
  tryPolicyDecisionAuditFields,
  tryPolicyDecisionMetadata,
} from './policy-decision.js';

describe('normalizePolicyVerdict', () => {
  it('maps gate-signaling literals to their normalized effect', () => {
    expect(normalizePolicyVerdict('allow')).toBe('allow');
    expect(normalizePolicyVerdict('approved')).toBe('allow');
    expect(normalizePolicyVerdict('deny')).toBe('deny');
    expect(normalizePolicyVerdict('blocked')).toBe('deny');
    expect(normalizePolicyVerdict('require_approval')).toBe('require_approval');
    expect(normalizePolicyVerdict('changes_requested')).toBe('require_approval');
    expect(normalizePolicyVerdict('warn')).toBe('inform');
  });

  it('is case-insensitive and trims input', () => {
    expect(normalizePolicyVerdict('  Deny ')).toBe('deny');
    expect(normalizePolicyVerdict('ALLOW')).toBe('allow');
  });

  it('fails safe to defer on unmapped and non-string input', () => {
    expect(normalizePolicyVerdict('probably_helped')).toBe('defer');
    expect(normalizePolicyVerdict('')).toBe('defer');
    expect(normalizePolicyVerdict(undefined)).toBe('defer');
    expect(normalizePolicyVerdict(42)).toBe('defer');
    expect(normalizePolicyVerdict(null)).toBe('defer');
  });

  it('only maps literals to declared normalized verdicts', () => {
    for (const normalized of Object.values(VERDICT_NORMALIZATION)) {
      expect(NORMALIZED_POLICY_VERDICTS).toContain(normalized);
    }
  });
});

describe('policyDecisionEnvelope', () => {
  it('builds a canonical envelope preserving the raw verdict', () => {
    const env = policyDecisionEnvelope({
      policy_id: 'egress-policy',
      raw_verdict: 'warn',
      reason: 'host not on allowlist',
      subject: 'example.com',
      matched_rule_id: 'tenant-allowlist',
    });
    expect(env.policy_id).toBe('egress-policy');
    expect(env.verdict).toBe('inform');
    expect(env.raw_verdict).toBe('warn');
    expect(env.reason).toBe('host not on allowlist');
    expect(env.subject).toBe('example.com');
    expect(env.matched_rule_id).toBe('tenant-allowlist');
    expect(new Date(env.decided_at).toString()).not.toBe('Invalid Date');
  });

  it('omits optional fields rather than writing undefined keys', () => {
    const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    expect('reason' in env).toBe(false);
    expect('subject' in env).toBe(false);
    expect('metadata' in env).toBe(false);
    expect('matched_rule_id' in env).toBe(false);
  });

  it('throws on missing required fields', () => {
    expect(() => policyDecisionEnvelope({ policy_id: '', raw_verdict: 'deny' })).toThrow(
      /policy_id/
    );
    expect(() => policyDecisionEnvelope({ policy_id: 'p', raw_verdict: '' })).toThrow(
      /raw_verdict/
    );
  });
});

describe('policyDecisionAuditFields', () => {
  it('maps normalized verdicts onto audit result literals', () => {
    const cases: Array<[string, string]> = [
      ['allow', 'allowed'],
      ['inform', 'completed'],
      ['deny', 'denied'],
      ['require_approval', 'denied'],
      ['unmapped_literal', 'error'],
    ];
    for (const [raw, result] of cases) {
      const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: raw });
      expect(policyDecisionAuditFields(env).result).toBe(result);
    }
  });

  it('embeds the envelope under metadata.policy_decision', () => {
    const env = policyDecisionEnvelope({
      policy_id: 'shell-command-policy',
      raw_verdict: 'deny',
      reason: 'denylist match',
      matched_rule_id: 'no-curl-pipe',
    });
    const fields = policyDecisionAuditFields(env);
    expect(fields.action).toBe('policy_decision');
    expect(fields.metadata.policy_decision).toEqual(env);
    expect(fields.reason).toBe('denylist match');
  });

  it('honors action and result overrides for legacy call sites', () => {
    const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    const fields = policyDecisionAuditFields(env, {
      action: 'policy_violation',
      result: 'failed',
    });
    expect(fields.action).toBe('policy_violation');
    expect(fields.result).toBe('failed');
  });

  it('merges caller metadata while the envelope keeps the policy_decision slot', () => {
    const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    const fields = policyDecisionAuditFields(env, {
      metadata: { hostname: 'x.test', policy_decision: 'caller-junk' },
    });
    expect(fields.metadata.hostname).toBe('x.test');
    expect(fields.metadata.policy_decision).toEqual(env);
  });

  it('options.reason overrides the envelope reason at audit level', () => {
    const env = policyDecisionEnvelope({
      policy_id: 'p',
      raw_verdict: 'deny',
      reason: 'evaluator rationale',
    });
    const fields = policyDecisionAuditFields(env, { reason: 'audit-level message' });
    expect(fields.reason).toBe('audit-level message');
    expect((fields.metadata.policy_decision as { reason?: string }).reason).toBe(
      'evaluator rationale'
    );
  });
});

describe('tryPolicyDecisionAuditFields', () => {
  it('embeds the envelope when the input is valid', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: 'egress-policy', raw_verdict: 'deny', reason: 'not allowlisted' },
      { action: 'egress_request', result: 'failed' }
    );
    expect(fields.action).toBe('egress_request');
    expect(fields.result).toBe('failed');
    expect(fields.reason).toBe('not allowlisted');
    expect(isPolicyDecisionEnvelope(fields.metadata.policy_decision)).toBe(true);
  });

  it('falls back to an envelope-less record instead of throwing', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: '', reason: 'deny rationale' },
      { action: 'policy_violation', result: 'failed', metadata: { command: 'rm' } }
    );
    expect(fields.action).toBe('policy_violation');
    expect(fields.result).toBe('failed');
    expect(fields.reason).toBe('deny rationale');
    expect(fields.metadata.command).toBe('rm');
    expect(fields.metadata.policy_decision).toBeUndefined();
  });

  it('prefers options.reason over input.reason in the fallback', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'x', reason: 'input reason' },
      { reason: 'audit reason' }
    );
    expect(fields.reason).toBe('audit reason');
  });
});

describe('envelope read-side helpers', () => {
  it('round-trips through audit metadata', () => {
    const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    const metadata = { policy_decision: env, hostname: 'x.test' };
    expect(policyDecisionFromAuditMetadata(metadata)).toEqual(env);
  });

  it('returns undefined for legacy metadata without an envelope', () => {
    expect(policyDecisionFromAuditMetadata({ hostname: 'x.test' })).toBeUndefined();
    expect(policyDecisionFromAuditMetadata(undefined)).toBeUndefined();
    expect(policyDecisionFromAuditMetadata('nope')).toBeUndefined();
  });

  it('returns undefined for malformed embedded payloads', () => {
    expect(
      policyDecisionFromAuditMetadata({ policy_decision: { policy_id: 'p' } })
    ).toBeUndefined();
  });

  it('isPolicyDecisionEnvelope validates the full shape', () => {
    const env = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'allow' });
    expect(isPolicyDecisionEnvelope(env)).toBe(true);
    expect(isPolicyDecisionEnvelope({ ...env, verdict: 'bogus' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...env, decided_at: undefined })).toBe(false);
  });
});

describe('round-2 review regressions', () => {
  it('normalizePolicyVerdict treats prototype-chain names as unmapped literals', () => {
    // 'constructor'/'toString'/'__proto__' are inherited Object.prototype
    // members — a naive table lookup would "map" them to functions/objects
    // instead of degrading to defer.
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const normalized = normalizePolicyVerdict(key);
      expect(normalized).toBe('defer');
      expect(NORMALIZED_POLICY_VERDICTS).toContain(normalized);
    }
  });

  it('tryPolicyDecisionAuditFields fallback strips caller-supplied policy_decision', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny', reason: 'kept rationale' },
      {
        action: 'policy_violation',
        result: 'failed',
        metadata: {
          target_tier: 'public',
          policy_decision: { policy_id: 'forged', verdict: 'allow' },
        },
      }
    );
    expect(fields.action).toBe('policy_violation');
    expect(fields.result).toBe('failed');
    expect(fields.reason).toBe('kept rationale');
    expect(fields.metadata.target_tier).toBe('public');
    expect('policy_decision' in fields.metadata).toBe(false);
  });

  it('isPolicyDecisionEnvelope mirrors factory invariants strictly', () => {
    const valid = policyDecisionEnvelope({
      policy_id: 'egress-policy',
      raw_verdict: 'deny',
      reason: 'blocked host',
    });
    expect(isPolicyDecisionEnvelope(valid)).toBe(true);
    expect(isPolicyDecisionEnvelope({ ...valid, policy_id: '   ' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, raw_verdict: '  ' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, decided_at: 'not-a-date' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, reason: 42 })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, subject: 7 })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, matched_rule_id: null })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, metadata: 'nope' })).toBe(false);
  });

  it('tryPolicyDecisionMetadata embeds valid input and degrades invalid input to undefined', () => {
    const ok = tryPolicyDecisionMetadata({
      policy_id: 'shell-command-policy',
      raw_verdict: 'deny',
      reason: 'rule matched',
    });
    expect(ok).toBeDefined();
    expect(isPolicyDecisionEnvelope(ok?.policy_decision)).toBe(true);
    expect(tryPolicyDecisionMetadata({ policy_id: '', raw_verdict: 'deny' })).toBeUndefined();
    expect(tryPolicyDecisionMetadata({ policy_id: 'x', raw_verdict: '' })).toBeUndefined();
  });
});

describe('round-3 review regressions', () => {
  it('factory rejects non-string optional fields and non-JSON metadata', () => {
    const base = { policy_id: 'p', raw_verdict: 'deny' };
    expect(() => policyDecisionEnvelope({ ...base, reason: 42 as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() => policyDecisionEnvelope({ ...base, matched_rule_id: 7 as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() => policyDecisionEnvelope({ ...base, subject: null as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() => policyDecisionEnvelope({ ...base, metadata: null as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() => policyDecisionEnvelope({ ...base, metadata: { n: 1n } as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => policyDecisionEnvelope({ ...base, metadata: circular })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() =>
      policyDecisionEnvelope({ ...base, metadata: { x: Number.POSITIVE_INFINITY } })
    ).toThrow(/POLICY_DECISION_INVALID/);
    // Valid JSON metadata — including a shared (non-circular) reference — passes.
    const shared = { k: 1 };
    expect(
      policyDecisionEnvelope({ ...base, metadata: { a: shared, b: shared } }).metadata
    ).toBeDefined();
  });

  it('try-variant degrades invalid optional fields instead of embedding a rejected envelope', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny', reason: 42 as never },
      { action: 'policy_violation', result: 'failed' }
    );
    expect('policy_decision' in fields.metadata).toBe(false);
    // Non-string input.reason must not leak into the audit record either.
    expect(fields.reason).toBeUndefined();
  });

  it('fallback preserves a genuine string input.reason', () => {
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny', reason: 'kept' },
      {}
    );
    expect(fields.reason).toBe('kept');
  });

  it('defensive copy never invokes getters and drops functions and toJSON', () => {
    let getterInvoked = false;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'exploit', {
      enumerable: true,
      get() {
        getterInvoked = true;
        throw new Error('getter fired');
      },
    });
    hostile.fn = () => 1;
    hostile.toJSON = () => ({ policy_decision: 'forged' });
    hostile.plain = 'kept';
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      { metadata: hostile }
    );
    expect(getterInvoked).toBe(false);
    expect(fields.metadata.plain).toBe('kept');
    expect('fn' in fields.metadata).toBe(false);
    expect('toJSON' in fields.metadata).toBe(false);
    expect('exploit' in fields.metadata).toBe(false);
    // The success path embeds the real envelope; the fallback strips the key.
    expect(isPolicyDecisionEnvelope(fields.metadata.policy_decision)).toBe(true);
  });

  it('success path is not controlled by an own toJSON in caller metadata', () => {
    const hostile = { toJSON: () => ({ policy_decision: 'forged' }), plain: 1 };
    const fields = tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      { metadata: hostile }
    );
    const serialized = JSON.parse(JSON.stringify(fields.metadata)) as Record<string, unknown>;
    expect(serialized.plain).toBe(1);
    expect(isPolicyDecisionEnvelope(serialized.policy_decision)).toBe(true);
  });

  it('validator requires canonical trimmed policy_id and ISO-round-trip decided_at', () => {
    const valid = policyDecisionEnvelope({ policy_id: 'egress-policy', raw_verdict: 'deny' });
    expect(isPolicyDecisionEnvelope({ ...valid, policy_id: ' egress-policy' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, policy_id: 'egress-policy ' })).toBe(false);
    // Lenient-parseable but non-canonical timestamps are rejected.
    expect(isPolicyDecisionEnvelope({ ...valid, decided_at: 'January 1, 2026' })).toBe(false);
    expect(isPolicyDecisionEnvelope({ ...valid, decided_at: '2026-01-01' })).toBe(false);
    expect(isPolicyDecisionEnvelope(valid)).toBe(true);
  });

  it('read side ignores an inherited policy_decision key', () => {
    const valid = policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    const inherited = Object.create({ policy_decision: valid }) as Record<string, unknown>;
    expect(policyDecisionFromAuditMetadata(inherited)).toBeUndefined();
    expect(policyDecisionFromAuditMetadata({ policy_decision: valid })).toBeDefined();
  });
});
