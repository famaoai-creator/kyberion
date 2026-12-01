/**
 * Canonical JSON serialization — the ONE deterministic stringify for
 * hashing, signing, dedup keys, and golden-output comparisons.
 *
 * Byte contract (stable; do not change without a version note):
 * - object keys sorted by UTF-16 codepoint (`Array#sort` default), NOT
 *   locale-aware `localeCompare` — `Z` precedes `a`
 * - only plain objects (Object.prototype / null prototype) are key-sorted;
 *   Dates, Maps, class instances pass through to their `toJSON`/`stringify`
 *   behavior instead of collapsing to `{}`
 * - `undefined`, function, and symbol object values are DROPPED
 *   (JSON.stringify semantics); inside arrays they become `null`
 * - no insignificant whitespace
 * - top-level `undefined`/function/symbol serializes to `'null'` —
   the deterministic stand-in for a value JSON.stringify cannot represent
 * - cyclic structures raise a TypeError before recursion can overflow
 *
 * Before this module, ~10 local reimplementations diverged on key order
 * (localeCompare), undefined handling (null-ified / literal "undefined"),
 * and non-plain objects (Date → {}). Call sites that persist hashes or
 * signatures computed under an older byte contract are byte-frozen —
 * see concept-consolidation-operations.md.
 */

/**
 * Deep key-sort of plain objects; arrays recurse element-wise; anything
 * else (Date, Map, class instances, primitives) passes through untouched
 * so JSON.stringify applies its own serialization (toJSON, etc.).
 */
export function sortKeys(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('canonicalJson: cyclic structure');
    seen.add(value);
    const out = value.map((item) => sortKeys(item, seen));
    seen.delete(value);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      if (seen.has(value)) throw new TypeError('canonicalJson: cyclic structure');
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = sortKeys((value as Record<string, unknown>)[key], seen);
      }
      seen.delete(value);
      return out;
    }
  }
  return value;
}

/** Deterministic JSON string for `value` under the byte contract above. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}
