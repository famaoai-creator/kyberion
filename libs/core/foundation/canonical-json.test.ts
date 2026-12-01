import { describe, expect, it } from 'vitest';
import { canonicalJson, sortKeys } from './canonical-json.js';

describe('canonicalJson', () => {
  it('sorts object keys by codepoint, not locale', () => {
    // UTF-16 codepoint order: uppercase before lowercase — localeCompare would differ.
    expect(canonicalJson({ a: 1, Z: 2 })).toBe('{"Z":2,"a":1}');
    expect(canonicalJson({ b: 1, a: 2, c: 3 })).toBe('{"a":2,"b":1,"c":3}');
  });

  it('sorts nested objects and preserves array order', () => {
    expect(canonicalJson({ z: [{ b: 1, a: 2 }, { d: 3 }], a: 0 })).toBe(
      '{"a":0,"z":[{"a":2,"b":1},{"d":3}]}'
    );
  });

  it('drops undefined object values, keeps undefined-in-array as null', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
  });

  it('drops function and symbol object values', () => {
    expect(canonicalJson({ fn: () => 1, ok: true })).toBe('{"ok":true}');
  });

  it('preserves Date via toJSON instead of collapsing to {}', () => {
    const d = new Date('2026-01-01T00:00:00.000Z');
    expect(canonicalJson({ when: d })).toBe('{"when":"2026-01-01T00:00:00.000Z"}');
  });

  it('is deterministic across key insertion order', () => {
    expect(canonicalJson({ x: 1, a: { q: 2, b: 3 } })).toBe(
      canonicalJson({ a: { b: 3, q: 2 }, x: 1 })
    );
  });

  it('handles unicode keys in codepoint order', () => {
    expect(canonicalJson({ あ: 1, ア: 2 })).toBe('{"あ":1,"ア":2}');
  });

  it('stringifies scalars identically to JSON.stringify', () => {
    expect(canonicalJson('s')).toBe('"s"');
    expect(canonicalJson(42)).toBe('42');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
  });

  it('serializes top-level undefined/function/symbol to null', () => {
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(() => 1)).toBe('null');
    expect(canonicalJson(Symbol('s'))).toBe('null');
  });

  it('throws a TypeError on cyclic structures instead of overflowing', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
});

describe('sortKeys', () => {
  it('returns a new sorted object without mutating input', () => {
    const input = { b: 1, a: { d: 4, c: 3 } };
    const out = sortKeys(input) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['a', 'b']);
    expect(Object.keys(out.a as Record<string, unknown>)).toEqual(['c', 'd']);
    expect(Object.keys(input)).toEqual(['b', 'a']);
  });

  it('passes non-plain objects through untouched', () => {
    const m = new Map([['b', 1]]);
    expect(sortKeys({ m })).toEqual({ m });
  });
});
