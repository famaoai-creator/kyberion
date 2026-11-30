import { describe, expect, it } from 'vitest';
import {
  checkFetchBoundary,
  filesWithRawFetch,
  hasRawFetchCall,
  loadFetchBoundaryAllowlist,
} from './check_fetch_boundary.js';

describe('fetch boundary scanner', () => {
  it('detects a bare fetch call and globalThis.fetch', () => {
    expect(hasRawFetchCall('const r = await fetch(url);')).toBe(true);
    expect(hasRawFetchCall('const r = await globalThis.fetch(url);')).toBe(true);
  });

  it('ignores member calls and inherited names', () => {
    expect(hasRawFetchCall('const r = await secureFetch(url);')).toBe(false);
    expect(hasRawFetchCall('const r = await this.fetch(url);')).toBe(false);
    expect(hasRawFetchCall('const r = await client.fetch(url);')).toBe(false);
    expect(hasRawFetchCall('const r = await unfetch(url);')).toBe(false);
  });

  it('ignores fetch tokens inside comments and string literals', () => {
    expect(hasRawFetchCall('// probe via fetch (fast HTML)')).toBe(false);
    expect(hasRawFetchCall("const s = 'engine: browser | fetch (fast HTML)';")).toBe(false);
    expect(hasRawFetchCall('log(`post-invalidate fetch (n=${n})`);')).toBe(false);
  });

  it('still detects a real call inside a template interpolation', () => {
    expect(hasRawFetchCall('const t = `${await fetch(url)}`;')).toBe(true);
  });

  it('is not confused by regex literals containing quotes', () => {
    const source = "const esc = v.replace(/'/gu, `'\\\\''`);\nawait fetch(url);";
    expect(hasRawFetchCall(source)).toBe(true);
    expect(hasRawFetchCall("const esc = v.replace(/'/gu, 'x');")).toBe(false);
  });

  it('is not confused by division or comment-adjacent slashes', () => {
    expect(hasRawFetchCall('const q = a / b /* divisor */;')).toBe(false);
    expect(hasRawFetchCall('const q = f(x) / 2;')).toBe(false);
  });

  it('does not leak regex state between files (lastIndex statelessness)', () => {
    // A `g`-flagged shared regex would alternate true/false across calls.
    expect(hasRawFetchCall('fetch(a)')).toBe(true);
    expect(hasRawFetchCall('fetch(b)')).toBe(true);
  });

  it('detects a binding of the global fetch into an alias', () => {
    expect(hasRawFetchCall('fetchImpl: typeof fetch = fetch,')).toBe(true);
    expect(hasRawFetchCall('const originalFetch = globalThis.fetch;')).toBe(true);
    expect(hasRawFetchCall('if (x === fetch) return;')).toBe(false);
    expect(hasRawFetchCall('const arrow = () => fetch(url);')).toBe(true);
    expect(hasRawFetchCall('const handler = wrapFetch(fetchImpl);')).toBe(false);
  });
});

describe('fetch boundary allowlist', () => {
  it('is a live census — every declared file still calls fetch, no undeclared callers', () => {
    expect(checkFetchBoundary()).toEqual([]);
  });

  it('declares a reason class for every entry', () => {
    const entries = loadFetchBoundaryAllowlist();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.reason, entry.file).toMatch(
        /^(provider-transport|channel-transport|local-runtime|configured-endpoint|operation-target|external-flow|check-probe|boundary-harness|client-surface)$/
      );
    }
  });

  it('never reports a path under an excluded root', () => {
    for (const file of filesWithRawFetch()) {
      expect(file, file).not.toMatch(
        /^(active|work|customer|projects|evidence|retired|vault)\/|knowledge\/(personal|confidential)\/|tests\/_tmp/
      );
    }
  });
});
