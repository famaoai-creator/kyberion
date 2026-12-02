import { beforeEach, describe, expect, it, vi } from 'vitest';

// Module-isolation tests for the bounded warn-once diagnostics: warnOnce
// keeps process-level state, so each test re-imports the module fresh with
// the logger mocked.
const warnSpy = vi.fn();
const debugSpy = vi.fn();
vi.mock('../logger.js', () => ({
  createLogger: () => ({
    warn: (m: string) => warnSpy(m),
    debug: (m: string) => debugSpy(m),
    info: () => undefined,
    error: () => undefined,
  }),
}));

async function freshModule() {
  vi.resetModules();
  return import('./policy-decision.js');
}

describe('warnOnce bounded diagnostics', () => {
  beforeEach(() => {
    warnSpy.mockClear();
    debugSpy.mockClear();
  });

  it('warns once per distinct unmapped literal and demotes repeats to debug', async () => {
    const mod = await freshModule();
    expect(mod.normalizePolicyVerdict('probably_helped')).toBe('defer');
    expect(mod.normalizePolicyVerdict('probably_helped')).toBe('defer');
    expect(mod.normalizePolicyVerdict('probably_helped')).toBe('defer');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0][0]).toContain('unmapped verdict literal');
  });

  it('caps distinct warning keys and emits the cap notice exactly once', async () => {
    const mod = await freshModule();
    // Fill the key set to capacity with distinct unmapped literals.
    for (let i = 0; i < 64; i += 1) {
      mod.normalizePolicyVerdict(`novel_literal_${i}`);
    }
    expect(warnSpy).toHaveBeenCalledTimes(64);
    // The 65th and 66th distinct literals demote to debug; the cap notice
    // fires exactly once even though suppression continues.
    mod.normalizePolicyVerdict('novel_literal_overflow_1');
    mod.normalizePolicyVerdict('novel_literal_overflow_2');
    const capNotices = warnSpy.mock.calls.filter((c) =>
      String(c[0]).includes('distinct-warning cap reached')
    );
    expect(capNotices).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledTimes(65);
    expect(debugSpy).toHaveBeenCalledTimes(2);
  });

  it('truncates overlong literal echoes in the warning', async () => {
    const mod = await freshModule();
    mod.normalizePolicyVerdict('x'.repeat(200));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const msg = String(warnSpy.mock.calls[0][0]);
    expect(msg).not.toContain('x'.repeat(200));
    expect(msg).not.toContain('x'.repeat(81));
    expect(msg).toContain('…');
  });
});

describe('input snapshotting regressions', () => {
  it('factory rejects accessor-backed input fields without invoking them', async () => {
    const mod = await freshModule();
    let invoked = false;
    const hostile: Record<string, unknown> = { policy_id: 'p' };
    Object.defineProperty(hostile, 'raw_verdict', {
      enumerable: true,
      get() {
        invoked = true;
        return 'deny';
      },
    });
    expect(() => mod.policyDecisionEnvelope(hostile as never)).toThrow(/accessor-backed/);
    expect(invoked).toBe(false);
  });

  it('factory emits exactly the values it validated — fields are read once', async () => {
    const mod = await freshModule();
    const env = mod.policyDecisionEnvelope({ policy_id: ' p ', raw_verdict: 'Deny' });
    expect(env.policy_id).toBe('p');
    expect(env.raw_verdict).toBe('Deny');
    expect(env.verdict).toBe('deny');
  });

  it('factory reads each input field at most once even through a proxy', async () => {
    const mod = await freshModule();
    const reads: string[] = [];
    const backing = {
      policy_id: 'p',
      raw_verdict: 'deny',
      reason: 'r',
      metadata: { mode: 'x' },
    };
    const counted = new Proxy(backing, {
      getOwnPropertyDescriptor(target, key) {
        reads.push(String(key));
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const env = mod.policyDecisionEnvelope(counted as never);
    for (const field of ['policy_id', 'raw_verdict', 'reason', 'metadata']) {
      expect(reads.filter((r) => r === field).length).toBeLessThanOrEqual(1);
    }
    expect(env.reason).toBe('r');
    // A proxy whose descriptor values change between reads cannot cause
    // validate/emit disagreement: emission uses the first captured snapshot.
    let calls = 0;
    const shifting = new Proxy(
      { policy_id: 'p', raw_verdict: 'deny' },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'raw_verdict') {
            calls += 1;
            return {
              value: calls === 1 ? 'deny' : 'allow',
              enumerable: true,
              configurable: true,
              writable: true,
            };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }
    );
    const envShift = mod.policyDecisionEnvelope(shifting as never);
    expect(envShift.raw_verdict).toBe('deny');
    expect(envShift.verdict).toBe('deny');
  });

  it('non-throwing fallback survives a proxy whose inspection traps throw', async () => {
    const mod = await freshModule();
    const trapped = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap boom');
        },
        ownKeys() {
          throw new Error('trap boom');
        },
      }
    );
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny' },
      { action: 'policy_violation', result: 'failed', metadata: trapped as never }
    );
    expect(fields.action).toBe('policy_violation');
    expect(fields.result).toBe('failed');
    expect('policy_decision' in fields.metadata).toBe(false);
  });

  it('accessor-backed options fields are never invoked, even on the happy path', async () => {
    const mod = await freshModule();
    let invoked = false;
    const opt = { result: 'failed' } as Record<string, unknown>;
    Object.defineProperty(opt, 'action', {
      enumerable: true,
      get() {
        invoked = true;
        return 'policy_violation';
      },
    });
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      opt as never
    );
    expect(invoked).toBe(false);
    // Accessor treated as absent — the default action applies.
    expect(fields.action).toBe('policy_decision');
    expect(fields.result).toBe('failed');
  });

  it('non-throwing fallback survives a throwing reason getter on input', async () => {
    const mod = await freshModule();
    const hostile: Record<string, unknown> = { policy_id: '', raw_verdict: 'deny' };
    Object.defineProperty(hostile, 'reason', {
      enumerable: true,
      get() {
        throw new Error('reason getter fired');
      },
    });
    const fields = mod.tryPolicyDecisionAuditFields(hostile as never, {
      action: 'policy_violation',
      result: 'failed',
    });
    expect(fields.action).toBe('policy_violation');
    expect(fields.reason).toBeUndefined();
    expect('policy_decision' in fields.metadata).toBe(false);
  });

  it('copied metadata preserves an own __proto__ key as data', async () => {
    const mod = await freshModule();
    // JSON.parse produces own data properties even for '__proto__'.
    const parsed = JSON.parse('{"__proto__": {"polluted": false}, "plain": 1}') as Record<
      string,
      unknown
    >;
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      { metadata: parsed }
    );
    expect(Object.prototype.hasOwnProperty.call(fields.metadata, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(fields.metadata)).toBe(Object.prototype);
    expect(fields.metadata.plain).toBe(1);
  });

  it('validator rejects shadowed array props, subclassed arrays, accessors — never the projection itself', async () => {
    const mod = await freshModule();
    // Enumerable named array properties are rejected — stringify would drop
    // them, silently losing caller data in audit evidence.
    const arr = [1, 2, 3] as unknown[];
    (arr as Record<string, unknown>).every = () => true;
    expect(mod.isJsonSerializableData(arr)).toBe(false);
    // Accessor-backed array index: rejected without invoking the getter.
    let indexGetterInvoked = false;
    const accessorArr: unknown[] = [];
    Object.defineProperty(accessorArr, '0', {
      enumerable: true,
      get() {
        indexGetterInvoked = true;
        return 1;
      },
    });
    expect(mod.isJsonSerializableData({ arr: accessorArr })).toBe(false);
    expect(indexGetterInvoked).toBe(false);
    // Subclassed array.
    class MyArray extends Array {}
    const sub = new MyArray(1, 2);
    expect(mod.isJsonSerializableData(sub)).toBe(false);
    // Under validate-and-copy the projection is what matters: a
    // non-enumerable toJSON never enters the copy, so it cannot control
    // serialization — the input is valid, and the copy is inert plain data.
    const sneaky: Record<string, unknown> = { a: 1 };
    Object.defineProperty(sneaky, 'toJSON', { value: () => ({}), enumerable: false });
    expect(mod.isJsonSerializableData(sneaky)).toBe(true);
    const copied = mod.copyJsonData(sneaky) as Record<string, unknown>;
    expect('toJSON' in copied).toBe(false);
    expect(JSON.parse(JSON.stringify(copied))).toEqual({ a: 1 });
    // An enumerable FUNCTION-valued toJSON is still invalid — functions are
    // not JSON data wherever they appear.
    expect(mod.isJsonSerializableData({ toJSON: () => ({}) })).toBe(false);
    // A data-valued toJSON key is legitimate JSON data and copies as inert data.
    expect(mod.isJsonSerializableData({ toJSON: 'just-text' })).toBe(true);
    // Plain data still passes.
    expect(mod.isJsonSerializableData({ a: [1, 'x', null, { b: true }] })).toBe(true);
    expect(mod.isJsonSerializableData(undefined)).toBe(false);
  });

  it('copy isolates the envelope from proxies and post-construction mutation', async () => {
    const mod = await freshModule();
    // A transparent-but-hostile proxy: whatever the trap would do later,
    // the embedded copy holds only the values captured once at construction.
    const proxied = new Proxy(
      { a: 1 },
      {
        get(target, key) {
          if (key === 'a') throw new Error('late trap');
          return Reflect.get(target, key);
        },
      }
    );
    const env = mod.policyDecisionEnvelope({
      policy_id: 'p',
      raw_verdict: 'deny',
      metadata: { nested: proxied },
    });
    expect(() => JSON.stringify(env)).not.toThrow();
    // Mutation of the original after construction cannot reach the copy.
    const original = { mode: 'enforce' };
    const env2 = mod.policyDecisionEnvelope({
      policy_id: 'p',
      raw_verdict: 'deny',
      metadata: original,
    });
    original.mode = 'permissive';
    expect((env2.metadata as Record<string, unknown>).mode).toBe('enforce');
  });

  it('tryPolicyDecisionAuditFields is total for revoked proxies as options and as options.metadata', async () => {
    const mod = await freshModule();
    // Array.isArray — reached through isRecord — throws TypeError on a
    // revoked proxy; the non-throwing audit contract must survive that.
    const revokedOptions = Proxy.revocable({}, {});
    revokedOptions.revoke();
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny' },
      revokedOptions.proxy as never
    );
    expect(fields.action).toBe('policy_decision');
    expect(fields.metadata).toEqual({});

    const revokedMetadata = Proxy.revocable({}, {});
    revokedMetadata.revoke();
    const fields2 = mod.tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny' },
      { metadata: revokedMetadata.proxy as never, reason: 'r' }
    );
    expect(fields2.reason).toBe('r');
    expect(fields2.metadata).toEqual({});
    // A valid input with a revoked-proxy options bag still builds the envelope.
    const fields3 = mod.tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      revokedOptions.proxy as never
    );
    expect(
      mod.isPolicyDecisionEnvelope((fields3.metadata as Record<string, unknown>).policy_decision)
    ).toBe(true);
  });

  it('sparse arrays preserve their length — trailing holes serialize as null like the original', async () => {
    const mod = await freshModule();
    const copied = mod.copyJsonData(new Array(3)) as unknown[];
    expect(copied.length).toBe(3);
    expect(JSON.stringify(copied)).toBe('[null,null,null]');
    const mixed = mod.copyJsonData([1, , ,] as unknown[]) as unknown[]; // eslint-disable-line no-sparse-arrays
    expect(mixed.length).toBe(3);
    expect(JSON.stringify(mixed)).toBe('[1,null,null]');
    // The copy matches the original's serialized shape exactly.
    const original = [1, , 3] as unknown[]; // eslint-disable-line no-sparse-arrays
    expect(JSON.stringify(mod.copyJsonData(original))).toBe(JSON.stringify(original));
  });

  it('read side never throws on accessor-backed or revoked-proxy metadata', async () => {
    const mod = await freshModule();
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'policy_decision', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(() => mod.policyDecisionFromAuditMetadata(hostile)).not.toThrow();
    expect(mod.policyDecisionFromAuditMetadata(hostile)).toBeUndefined();

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(() => mod.policyDecisionFromAuditMetadata(revoked.proxy)).not.toThrow();
    expect(mod.policyDecisionFromAuditMetadata(revoked.proxy)).toBeUndefined();
    expect(mod.isPolicyDecisionEnvelope(revoked.proxy)).toBe(false);
  });

  it('validator rejects inherited fields, verdict inconsistency, non-factory metadata, and undefined-valued keys', async () => {
    const mod = await freshModule();
    const valid = mod.policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    // Inherited-everything: serializes to {}, so not a serializable envelope.
    expect(mod.isPolicyDecisionEnvelope(Object.create(valid))).toBe(false);
    // verdict/raw_verdict combinations the factory never produces.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, verdict: 'allow' })).toBe(false);
    // Metadata the factory would reject is not factory output.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, metadata: { n: 1n } })).toBe(false);
    expect(mod.isPolicyDecisionEnvelope({ ...valid, metadata: { f: () => 1 } as never })).toBe(
      false
    );
    // Own keys explicitly present as undefined are never factory output.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, reason: undefined })).toBe(false);
    // Accessor-backed known fields reject rather than being invoked.
    const accessorBacked = { ...valid };
    Object.defineProperty(accessorBacked, 'verdict', {
      enumerable: true,
      get() {
        return 'deny';
      },
    });
    expect(mod.isPolicyDecisionEnvelope(accessorBacked)).toBe(false);
    // A JSON round-trip of real factory output still validates.
    expect(mod.isPolicyDecisionEnvelope(JSON.parse(JSON.stringify(valid)))).toBe(true);
    // Unknown extra keys are tolerated for forward-compatibility.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, future_field: 'x' })).toBe(true);
  });

  it('validator accepts fail-safe defer degradation but rejects authority-upgrading inconsistency', async () => {
    const mod = await freshModule();
    const valid = mod.policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    // Durability: a literal unmapped at decision time degrades to 'defer';
    // adding it to the normalization table later must not invalidate the
    // historical record — 'defer' carries no actionable authority.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, verdict: 'defer' })).toBe(true);
    // The dangerous direction still rejects: verdict claiming more than
    // the raw verdict produces.
    expect(mod.isPolicyDecisionEnvelope({ ...valid, verdict: 'allow' })).toBe(false);
    expect(mod.isPolicyDecisionEnvelope({ ...valid, verdict: 'require_approval' })).toBe(false);
    // Exact same-version consistency still validates.
    expect(mod.isPolicyDecisionEnvelope(valid)).toBe(true);
  });

  it('policyDecisionFromAuditMetadata returns an inert copy isolated from the source object', async () => {
    const mod = await freshModule();
    const valid = mod.policyDecisionEnvelope({
      policy_id: 'p',
      raw_verdict: 'deny',
      metadata: { mode: 'enforce' },
    });
    const stored = JSON.parse(JSON.stringify({ policy_decision: valid }));
    const env = mod.policyDecisionFromAuditMetadata(stored);
    expect(env).toBeDefined();
    // Mutating the source object after the read cannot reach the returned copy.
    stored.policy_decision.metadata.mode = 'permissive';
    stored.policy_decision.verdict = 'allow';
    expect((env?.metadata as Record<string, unknown>).mode).toBe('enforce');
    expect(env?.verdict).toBe('deny');
    // Exotic in-memory input with an active toJSON unknown key: the consumer
    // never receives the active object — either the copy is inert or the
    // payload is rejected outright. Here the function value rejects the copy.
    const active = {
      ...valid,
      toJSON() {
        return { controlled: true };
      },
    };
    expect(mod.policyDecisionFromAuditMetadata({ policy_decision: active })).toBeUndefined();
    // A bigint unknown field likewise rejects rather than being certified.
    expect(
      mod.policyDecisionFromAuditMetadata({ policy_decision: { ...valid, extra: 1n } })
    ).toBeUndefined();
    // Forward-compatible ordinary-JSON unknown keys survive the projection.
    const forward = mod.policyDecisionFromAuditMetadata({
      policy_decision: { ...valid, future_field: 'x' },
    });
    expect(forward).toBeDefined();
    expect((forward as Record<string, unknown>).future_field).toBe('x');
    // Custom-prototype envelopes reject even when every field is inherited-valid.
    expect(
      mod.policyDecisionFromAuditMetadata({ policy_decision: Object.create(valid) })
    ).toBeUndefined();
  });

  it('valid input keeps its envelope when options.metadata is a revoked proxy', async () => {
    const mod = await freshModule();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      { metadata: revoked.proxy as never }
    );
    // Copy-first probing: the uninspectable metadata cannot cost a valid
    // decision its envelope.
    expect(
      mod.isPolicyDecisionEnvelope((fields.metadata as Record<string, unknown>).policy_decision)
    ).toBe(true);
  });

  it('projection validate-and-copy rejects hand-built envelopes the read side rejects', async () => {
    const mod = await freshModule();
    // Structurally-typed but inconsistent: verdict 'allow' over raw 'deny'
    // is authority-upgrading inconsistency the read side rejects.
    const forged = {
      policy_id: 'p',
      verdict: 'allow',
      raw_verdict: 'deny',
      decided_at: new Date().toISOString(),
    } as never;
    expect(() => mod.policyDecisionAuditFields(forged)).toThrow(/POLICY_DECISION_INVALID/);
    // Factory output passes through and embeds an inert copy.
    const valid = mod.policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    const fields = mod.policyDecisionAuditFields(valid);
    expect(
      mod.isPolicyDecisionEnvelope((fields.metadata as Record<string, unknown>).policy_decision)
    ).toBe(true);
    // Invalid option scalars reject in the throwing variant…
    expect(() => mod.policyDecisionAuditFields(valid, { action: '' })).toThrow(
      /POLICY_DECISION_INVALID/
    );
    expect(() => mod.policyDecisionAuditFields(valid, { result: 'bogus' as never })).toThrow(
      /POLICY_DECISION_INVALID/
    );
  });

  it('non-throwing variant sanitizes invalid option scalars instead of losing the envelope', async () => {
    const mod = await freshModule();
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: 'p', raw_verdict: 'deny' },
      { action: '' as never, result: 'bogus' as never, reason: 42 as never }
    );
    // The envelope survives; invalid convenience options degrade to defaults.
    expect(
      mod.isPolicyDecisionEnvelope((fields.metadata as Record<string, unknown>).policy_decision)
    ).toBe(true);
    expect(fields.action).toBe('policy_decision');
    expect(fields.reason).toBeUndefined();
  });

  it('read-side validation does not emit unmapped-literal producer warnings', async () => {
    const mod = await freshModule();
    // A historical defer-degraded envelope whose literal is unmapped even now:
    // validation must not warn — the lenient-defer shape is legitimate data.
    // Asserted against the module's actual logger channel: validation calling
    // the warning normalization path would reach this spy.
    const historical = {
      policy_id: 'p',
      verdict: 'defer',
      raw_verdict: 'never-before-seen-literal',
      decided_at: new Date().toISOString(),
    };
    expect(mod.isPolicyDecisionEnvelope(historical)).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
    // The discriminating quiet-path case: an INVALID envelope pairing an
    // unmapped literal with a non-defer verdict — consistency is consulted
    // (no defer short-circuit), yet no unmapped-literal warning may fire.
    const invalid = {
      ...historical,
      verdict: 'allow',
      raw_verdict: 'another-unmapped-literal',
    };
    expect(mod.isPolicyDecisionEnvelope(invalid)).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
    // Sanity: construction with the same literal DOES warn (producer path).
    mod.policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'another-unmapped-literal' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('overwrite warning fires for copy-dropped policy_decision forms via the secondary probe', async () => {
    const mod = await freshModule();
    const valid = mod.policyDecisionEnvelope({ policy_id: 'p', raw_verdict: 'deny' });
    // Function-valued policy_decision is dropped by the defensive copy, but
    // the diagnostic probe on the original still detects the confused caller.
    const fields = mod.policyDecisionAuditFields(valid, {
      metadata: { policy_decision: () => ({}) } as never,
    });
    expect(
      mod.isPolicyDecisionEnvelope((fields.metadata as Record<string, unknown>).policy_decision)
    ).toBe(true);
    // The embedded envelope is the validated one, not the caller's function.
    expect(typeof (fields.metadata as Record<string, unknown>).policy_decision).toBe('object');
    // The overwrite diagnostic actually fired — removing the secondary
    // probe fails this assertion.
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('overwritten by the envelope'))
    ).toBe(true);
  });

  it('fallback strip diagnostic fires for copy-dropped policy_decision forms', async () => {
    const mod = await freshModule();
    // Invalid input enters the fallback; the caller metadata carries a
    // function-valued policy_decision the copy drops — the strip warning
    // must still fire via the secondary probe.
    const fields = mod.tryPolicyDecisionAuditFields(
      { policy_id: '', raw_verdict: 'deny' },
      { metadata: { policy_decision: () => ({}) } as never }
    );
    expect((fields.metadata as Record<string, unknown>).policy_decision).toBeUndefined();
    expect(
      warnSpy.mock.calls.some((c) =>
        String(c[0]).includes('dropped caller-supplied metadata.policy_decision')
      )
    ).toBe(true);
  });

  it('enumerable symbol-keyed properties reject rather than silently vanish', async () => {
    const mod = await freshModule();
    const sym = Symbol('s');
    expect(mod.copyJsonData({ [sym]: 1 })).toBeUndefined();
    expect(mod.copyJsonData(Object.assign([1], { [sym]: 2 }))).toBeUndefined();
    // Non-enumerable symbol keys are outside the serialized projection — tolerated.
    const obj: Record<string | symbol, unknown> = { a: 1 };
    Object.defineProperty(obj, sym, { value: 2, enumerable: false });
    expect(mod.copyJsonData(obj)).toEqual({ a: 1 });
  });
});
