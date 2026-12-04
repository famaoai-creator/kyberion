import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { describeDenial } from '../tier-guard.js';

// secure-io-denial-messages invariant: every denial names its target and
// carries a bracketed classification tag, whatever the raw check returned.
describe('describeDenial', () => {
  const target = path.join(pathResolver.rootDir(), 'knowledge/personal/notes.md');

  it('tags an operator-configured block_message and appends the target', () => {
    const result = describeDenial(
      { allowed: false, reason: 'Sovereign Sanctuary: Access restricted.' },
      target
    );
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/^\[POLICY_VIOLATION\] Sovereign Sanctuary/);
    expect(result.reason).toContain("(target: 'knowledge/personal/notes.md')");
  });

  it('appends the target to a tagged reason that names only a project', () => {
    const result = describeDenial(
      {
        allowed: false,
        reason: "[POLICY_VIOLATION] Base role 'x' is not authorized for project 'p'.",
      },
      target
    );
    expect(result.reason).toMatch(/^\[POLICY_VIOLATION\] Base role/);
    expect(result.reason).toContain('knowledge/personal/notes.md');
  });

  it('leaves a complete denial and an allow unchanged', () => {
    const complete = {
      allowed: false,
      reason: "[POLICY_VIOLATION] denied 'knowledge/personal/notes.md'",
    };
    expect(describeDenial(complete, target)).toEqual(complete);
    expect(describeDenial({ allowed: true }, target)).toEqual({ allowed: true });
  });

  it('gives an empty denial a tag and a target', () => {
    const result = describeDenial({ allowed: false }, target);
    expect(result.reason).toBe(
      "[POLICY_VIOLATION] access denied (target: 'knowledge/personal/notes.md')"
    );
  });
});
