import { describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import * as registry from './reasoning-provider-registry.js';
import { buildApiProviderBundle } from './reasoning-api-provider.js';

describe('reasoning API provider module', () => {
  it('returns undefined for modes owned by another provider family', () => {
    expect(buildApiProviderBundle({ mode: 'claude-cli' })).toBeUndefined();
    expect(buildApiProviderBundle({ mode: 'local' })).toBeUndefined();
  });

  it('builds federation without asking the API key resolver or reading the projected token', () => {
    const resolveKey = vi.spyOn(registry, 'resolveReasoningProviderEnvironment');
    try {
      const env = {
        KYBERION_OPENAI_WIF_IDENTITY_PROVIDER_ID: 'idp_fixture',
        KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID: 'svcacct_fixture',
        KYBERION_OPENAI_WIF_TOKEN_FILE: pathResolver.rootResolve('vault/secrets/wif.fixture'),
      };
      expect(
        buildApiProviderBundle({ mode: 'openai-api', model: 'test-model', env })
      ).toMatchObject({
        mode: 'openai-api',
        backend: { label: 'openai-api' },
      });
      expect(() =>
        buildApiProviderBundle({
          mode: 'openai-api',
          model: 'test-model',
          env: { ...env, KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID: '' },
        })
      ).toThrow('OPENAI_WIF_CONFIGURATION_INVALID');
      expect(resolveKey).not.toHaveBeenCalled();
    } finally {
      resolveKey.mockRestore();
    }
  });

  it('keeps unavailable hosted API modes out of the runtime chain', () => {
    expect(
      buildApiProviderBundle({
        mode: 'gemini-api',
        env: { GEMINI_API_KEY: '' },
      })
    ).toBeNull();
    expect(
      buildApiProviderBundle({
        mode: 'grok-api',
        env: { XAI_API_KEY: '' },
      })
    ).toBeNull();
    expect(
      buildApiProviderBundle({
        mode: 'openrouter',
        env: { OPENROUTER_API_KEY: '' },
      })
    ).toBeNull();
  });
});
