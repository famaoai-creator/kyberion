import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeWriteFile } from '../secure-io.js';
import {
  _resetEgressPolicyCacheForTests,
  evaluateEgressPolicy,
  loadAllowedEgressDomains,
  loadEgressPolicy,
} from './egress-policy.js';
import { withSandboxPolicy, type SandboxPolicy } from '../shell/sandbox-policy.js';

describe('egress-policy', () => {
  beforeEach(() => {
    _resetEgressPolicyCacheForTests();
    delete process.env.KYBERION_EGRESS_POLICY_PATH;
    delete process.env.KYBERION_EGRESS_POLICY;
  });

  it('allows allowlisted service domains derived from orchestration endpoints', () => {
    const decision = evaluateEgressPolicy('https://api.github.com/test');
    expect(decision.verdict).toBe('allow');
    expect(decision.hostname).toBe('api.github.com');
  });

  it('loads security-policy network domains through the dedicated policy schema', () => {
    expect(loadAllowedEgressDomains()).toContain('generativelanguage.googleapis.com');
  });

  it('warns on unknown domains when mode is warn', () => {
    const decision = evaluateEgressPolicy('https://unknown.example.com/test');
    expect(decision.verdict).toBe('warn');
  });

  // DA-02: the Box ingestion connector's API host is granted least-privilege
  // (exact host, not box.com) via the manual allowlist.
  it('allowlists api.box.com explicitly in the manual policy', () => {
    const policy = loadEgressPolicy();
    expect(policy.manual_allowed_domains).toContain('api.box.com');

    const decision = evaluateEgressPolicy('https://api.box.com/2.0/folders/0/items');
    expect(decision.verdict).toBe('allow');
  });

  it('denies hosts outside an active sandbox network allowlist', () => {
    const sandbox: SandboxPolicy = {
      mode: 'read-only',
      networkAccess: true,
      networkAllowlist: ['api.github.com'],
      provider: 'kyberion',
      enforcement: 'full',
      enforcement_reason: 'test',
    };
    withSandboxPolicy(sandbox, () => {
      expect(evaluateEgressPolicy('https://api.github.com/test').verdict).toBe('allow');
      const denied = evaluateEgressPolicy('https://api.box.com/2.0/folders');
      expect(denied.verdict).toBe('deny');
      expect(denied.reason).toContain('SANDBOX_NETWORK_DENIED');
    });
  });

  it('denies non-allowlisted domains when mode is enforce', () => {
    process.env.KYBERION_EGRESS_POLICY = 'enforce';
    _resetEgressPolicyCacheForTests();

    const decision = evaluateEgressPolicy('https://exfil.example.com/upload');
    expect(decision.verdict).toBe('deny');
    expect(decision.reason).toContain('not allowlisted');
  });

  it('does not read an egress policy override outside the repository', () => {
    process.env.KYBERION_EGRESS_POLICY_PATH = '/tmp/egress-policy-external.json';
    _resetEgressPolicyCacheForTests();

    expect(() => loadEgressPolicy()).toThrow('[RESOURCE_PATH_SCOPE]');
  });
});

describe('egress-policy scoped_modes', () => {
  const ROOT = pathResolver.sharedTmp(`egress-scoped-${randomUUID()}`);
  const BASE = path.join(ROOT, 'egress-policy.json');
  const saved = process.env.KYBERION_EGRESS_POLICY_PATH;

  const writePolicy = (scopedModes: unknown): void => {
    safeMkdir(path.dirname(BASE), { recursive: true });
    safeWriteFile(
      BASE,
      JSON.stringify({
        version: '1',
        mode: 'warn',
        manual_allowed_domains: ['api.anthropic.com'],
        tenant_allowed_domains: { 'aster-bank': ['api.anthropic.com'] },
        ...(scopedModes === undefined ? {} : { scoped_modes: scopedModes }),
      })
    );
    process.env.KYBERION_EGRESS_POLICY_PATH = BASE;
    _resetEgressPolicyCacheForTests();
  };

  beforeEach(() => writePolicy({ tenant: 'enforce' }));
  afterEach(() => {
    if (saved === undefined) delete process.env.KYBERION_EGRESS_POLICY_PATH;
    else process.env.KYBERION_EGRESS_POLICY_PATH = saved;
    _resetEgressPolicyCacheForTests();
  });

  it('denies unlisted hosts for tenant-scoped calls while ambient calls still warn', () => {
    const scoped = evaluateEgressPolicy('https://unlisted.example.com/', {
      tenant_slug: 'aster-bank',
    });
    expect(scoped.verdict).toBe('deny');
    expect(scoped.mode).toBe('enforce');
    expect(scoped.reason).toContain('Tenant-scoped egress');

    expect(evaluateEgressPolicy('https://unlisted.example.com/').verdict).toBe('warn');
  });

  it('still allows tenant-approved destinations for the same tenant', () => {
    const decision = evaluateEgressPolicy('https://api.anthropic.com/v1/messages', {
      tier: 'confidential',
      tenant_slug: 'aster-bank',
    });
    expect(decision.verdict).toBe('allow');
  });

  it('keeps an allowlisted host allowed for tenant-scoped calls', () => {
    const decision = evaluateEgressPolicy('https://api.anthropic.com/', {
      tenant_slug: 'aster-bank',
    });
    expect(decision.verdict).toBe('allow');
  });

  it('a scope set to warn softens without touching the global mode', () => {
    writePolicy({ tenant: 'warn' });
    expect(
      evaluateEgressPolicy('https://unlisted.example.com/', { tenant_slug: 'aster-bank' }).verdict
    ).toBe('warn');
  });

  it('a malformed scoped_modes fails closed — the catalog rejects it', () => {
    writePolicy('enforce');
    expect(() =>
      evaluateEgressPolicy('https://unlisted.example.com/', { tenant_slug: 'aster-bank' })
    ).toThrow('Invalid catalog');
  });

  it('unknown scope keys fail closed — additionalProperties is false', () => {
    writePolicy({ tenant: 'enforce', mission: 'enforce' });
    expect(() => evaluateEgressPolicy('https://unlisted.example.com/')).toThrow('Invalid catalog');
  });
});
