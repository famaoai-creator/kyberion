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

  it('factory emits exactly the values it validated, even for data fields', async () => {
    const mod = await freshModule();
    const env = mod.policyDecisionEnvelope({ policy_id: ' p ', raw_verdict: 'Deny' });
    expect(env.policy_id).toBe('p');
    expect(env.raw_verdict).toBe('Deny');
    expect(env.verdict).toBe('deny');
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

  it('validator rejects non-enumerable toJSON, shadowed array every, and subclassed arrays', async () => {
    const mod = await freshModule();
    // Non-enumerable own toJSON — invisible to Object.keys but invoked by stringify.
    const sneaky: Record<string, unknown> = { a: 1 };
    Object.defineProperty(sneaky, 'toJSON', { value: () => ({}), enumerable: false });
    expect(mod.isJsonSerializableData(sneaky)).toBe(false);
    // Array with shadowed every.
    const arr = [1, 2, 3] as unknown[];
    (arr as Record<string, unknown>).every = () => true;
    arr.push(1n as never);
    expect(mod.isJsonSerializableData(arr)).toBe(false);
    // Subclassed array.
    class MyArray extends Array {}
    const sub = new MyArray(1, 2);
    expect(mod.isJsonSerializableData(sub)).toBe(false);
    // Plain data still passes.
    expect(mod.isJsonSerializableData({ a: [1, 'x', null, { b: true }] })).toBe(true);
    expect(mod.isJsonSerializableData(undefined)).toBe(false);
  });
});
