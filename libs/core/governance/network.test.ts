import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetEgressPolicyCacheForTests,
  withEgressPayloadContext,
} from '../governance/egress-policy.js';
import { pathResolver } from '../path-resolver.js';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';

const mocks = vi.hoisted(() => ({
  axios: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('axios', () => ({
  default: mocks.axios,
}));

vi.mock('../core.js', async () => {
  const actual = (await vi.importActual('../core.js')) as any;
  return {
    ...actual,
    logger: {
      debug: vi.fn(),
      ...actual.logger,
      warn: mocks.warn,
    },
  };
});

const tmpRoot = pathResolver.sharedTmp('network-policy-tests');

describe('secureFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetEgressPolicyCacheForTests();
  });

  afterEach(() => {
    if (safeExistsSync(tmpRoot)) safeRmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.KYBERION_EGRESS_POLICY_PATH;
    _resetEgressPolicyCacheForTests();
  });

  it('retains a safe HTTP status without retaining the provider response or request', async () => {
    const { secureFetch, SecureFetchError } = await import('../network.js');
    mocks.axios.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        response: {
          status: 401,
          data: { token: 'private-response' },
          headers: { authorization: 'private-header' },
        },
        config: { headers: { Authorization: 'private-request' } },
      })
    );
    const error = await secureFetch({ url: 'https://api.github.com/user' }).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(SecureFetchError);
    expect(error).toMatchObject({
      httpStatus: 401,
      message: 'Network Error: Request failed (401)',
    });
    expect(error).not.toHaveProperty('response');
    expect(error).not.toHaveProperty('config');
    expect(error).not.toHaveProperty('cause');
    expect(JSON.stringify(error)).not.toContain('private-');
  });

  it('uses the canonical security policy without a fallback catalog', async () => {
    const source = safeReadFile(pathResolver.rootResolve('libs/core/network.ts'), {
      encoding: 'utf8',
    }) as string;
    expect(source).not.toContain('fallback: {}');
    expect(source).not.toContain('fallbackOnInvalid');
  });

  it('blocks non-allowlisted hosts when egress policy is enforce', async () => {
    safeMkdir(tmpRoot, { recursive: true });
    const policyPath = path.join(tmpRoot, 'egress-policy.json');
    safeWriteFile(
      policyPath,
      JSON.stringify(
        {
          version: '1',
          mode: 'enforce',
          manual_allowed_domains: [],
          blocked_domains: [],
        },
        null,
        2
      ),
      { encoding: 'utf8' }
    );
    process.env.KYBERION_EGRESS_POLICY_PATH = policyPath;

    const { secureFetch } = await import('../network.js');

    await expect(
      secureFetch({
        url: 'https://notgithub.com/api',
        params: { apiKey: 'secret-token' },
        authenticateRequest: true,
      })
    ).rejects.toThrow('Egress host is not allowlisted');

    expect(mocks.axios).not.toHaveBeenCalled();

    const { auditChain } = await import('../governance/audit-chain.js');
    const { isPolicyDecisionEnvelope } = await import('../governance/policy-decision.js');
    const auditSpy = vi.spyOn(auditChain, 'record');
    try {
      await expect(
        secureFetch({
          url: 'https://notgithub.com/api',
          params: { apiKey: 'secret-token' },
          authenticateRequest: true,
        })
      ).rejects.toThrow('Egress host is not allowlisted');
      const denial = auditSpy.mock.calls
        .map((c) => c[0])
        .find((e) => e.action === 'egress_request' && e.result === 'failed');
      expect(denial).toBeDefined();
      const envelope = denial.metadata?.policy_decision;
      expect(isPolicyDecisionEnvelope(envelope)).toBe(true);
      expect(envelope).toMatchObject({
        policy_id: 'egress-policy',
        raw_verdict: 'deny',
        verdict: 'deny',
        subject: 'notgithub.com',
      });
    } finally {
      auditSpy.mockRestore();
    }
  });

  it('allows non-allowlisted hosts when egress policy is warn', async () => {
    mocks.axios.mockResolvedValue({ data: { ok: true } });
    const { secureFetch } = await import('../network.js');

    const { auditChain } = await import('../governance/audit-chain.js');
    const { isPolicyDecisionEnvelope } = await import('../governance/policy-decision.js');
    const auditSpy = vi.spyOn(auditChain, 'record');
    try {
      await secureFetch({
        url: 'https://unknown.example.com/test',
        data: { payload: 'ok' },
      });
      const warning = auditSpy.mock.calls
        .map((c) => c[0])
        .find((e) => e.action === 'egress_request' && e.result === 'allowed');
      expect(warning).toBeDefined();
      const envelope = warning.metadata?.policy_decision;
      expect(isPolicyDecisionEnvelope(envelope)).toBe(true);
      expect(envelope).toMatchObject({
        policy_id: 'egress-policy',
        raw_verdict: 'warn',
        verdict: 'inform',
      });
    } finally {
      auditSpy.mockRestore();
    }

    expect(mocks.axios).toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalled();
  });

  it('applies ambient provenance to secureFetch calls without explicit context', async () => {
    const { secureFetch } = await import('../network.js');

    await expect(
      withEgressPayloadContext(
        {
          tier: 'personal',
          tenant_slug: 'tenant-a',
          purpose: 'service write',
          provenance: {
            missionId: 'mission-egress',
            highestTier: 'personal',
            tenants: ['tenant-a'],
            prohibitExternal: true,
            observationIds: ['observation-1'],
          },
        },
        () => secureFetch({ url: 'https://docs.example.com/write', method: 'POST' })
      )
    ).rejects.toThrow('PROVENANCE_EGRESS_DENIED');
    expect(mocks.axios).not.toHaveBeenCalled();
  });

  it('does not let an inner public context weaken an ambient personal scope', async () => {
    const { secureFetch } = await import('../network.js');

    await expect(
      withEgressPayloadContext({ tier: 'personal', tenant_slug: 'tenant-a' }, () =>
        secureFetch({
          url: 'https://docs.example.com/write',
          method: 'POST',
          kyberion_egress_context: { tier: 'public', tenant_slug: 'tenant-a' },
        })
      )
    ).rejects.toThrow('TIER_EGRESS_DENIED');
    expect(mocks.axios).not.toHaveBeenCalled();
  });

  it('rejects conflicting ambient and explicit tenant scopes before network I/O', async () => {
    const { secureFetch } = await import('../network.js');

    await expect(
      withEgressPayloadContext({ tier: 'confidential', tenant_slug: 'tenant-a' }, () =>
        secureFetch({
          url: 'https://docs.example.com/write',
          method: 'POST',
          kyberion_egress_context: { tier: 'confidential', tenant_slug: 'tenant-b' },
        })
      )
    ).rejects.toThrow('TENANT_SCOPE_CONFLICT');
    expect(mocks.axios).not.toHaveBeenCalled();
  });

  it('redacts sensitive payload fields and headers before dispatching', async () => {
    mocks.axios.mockResolvedValue({ data: { ok: true } });
    const { secureFetch } = await import('../network.js');

    await secureFetch({
      url: 'https://api.github.com/test',
      data: {
        user: 'alice',
        credentials: {
          apiKey: 'sk-test-1234567890abcdef',
          nested: ['keep', 'also-keep'],
        },
      },
      params: {
        token: 'top-secret-token',
        path: '/Users/alice/project/secrets.txt',
      },
      headers: {
        Authorization: 'Bearer top-secret-token',
        'X-Trace': 'safe-value',
      },
    });

    expect(mocks.axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          user: 'alice',
          credentials: {
            apiKey: '[REDACTED_SECRET]',
            nested: ['keep', 'also-keep'],
          },
        },
        params: {
          token: '[REDACTED_SECRET]',
          path: '[REDACTED_PATH]/project/secrets.txt',
        },
        // secureFetch injects its own User-Agent — match the redactions
        // without pinning the full header set.
        headers: expect.objectContaining({
          Authorization: '[REDACTED_SECRET]',
          'X-Trace': 'safe-value',
        }),
      })
    );
  });

  it('redacts unknown values without assuming an object response shape', async () => {
    const { redactSensitiveObject } = await import('../network.js');

    expect(redactSensitiveObject({ token: 'secret', nested: [{ value: 'safe' }] })).toEqual({
      token: '[REDACTED_SECRET]',
      nested: [{ value: 'safe' }],
    });
    expect(redactSensitiveObject(null)).toBeNull();
    expect(redactSensitiveObject('plain text')).toBe('plain text');
  });
});
