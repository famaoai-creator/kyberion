import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { SecureFetchError } from '../network.js';
import { runInExecutionScope } from '../foundation/execution-scope.js';
const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  assertEgress: vi.fn(),
  readSnapshot: vi.fn(),
}));
vi.mock('../secure-io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secure-io.js')>()),
  safeReadFileSnapshot: mocks.readSnapshot,
}));
vi.mock('../reasoning/reasoning-egress-scope.js', () => ({
  assertReasoningEgressAllowedAtEndpoint: mocks.assertEgress,
}));
import {
  OpenAiResponsesBackend,
  buildOpenAiResponsesBackendFromEnv,
  extractOpenAiResponseText,
  resolveOpenAiWorkloadIdentityFromEnv,
} from './openai-responses-backend.js';

function workloadIdentity(getToken = vi.fn().mockResolvedValue('signed-fixture')) {
  return {
    identityProviderId: 'idp_fixture',
    serviceAccountId: 'svcacct_fixture',
    provider: { tokenType: 'jwt' as const, getToken },
  };
}
function completed(text: string) {
  return {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  };
}
beforeEach(() => {
  vi.resetAllMocks();
});

describe('OpenAI Responses adapter', () => {
  it('refuses to reuse an operator client in a tenant execution', async () => {
    const backend = new OpenAiResponsesBackend({
      apiKey: 'operator-key',
      model: 'test-model',
      request: mocks.request,
    });
    await expect(
      runInExecutionScope({ tenantBound: true, tenantSlug: 'alpha' }, () => backend.prompt('hello'))
    ).rejects.toThrow('CREDENTIAL_OWNER_DENIED');
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it('reads the latest projected JWT at exchange time through governed file access', async () => {
    const file = pathResolver.rootResolve('vault/secrets/wif.fixture');
    const config = resolveOpenAiWorkloadIdentityFromEnv({
      KYBERION_OPENAI_WIF_IDENTITY_PROVIDER_ID: 'idp_fixture',
      KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID: 'svcacct_fixture',
      KYBERION_OPENAI_WIF_TOKEN_FILE: file,
    });
    expect(config.status).toBe('configured');
    expect(
      resolveOpenAiWorkloadIdentityFromEnv({
        KYBERION_OPENAI_WIF_IDENTITY_PROVIDER_ID: 'idp_fixture',
        KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID: 'svcacct_fixture',
        KYBERION_OPENAI_WIF_TOKEN_FILE: pathResolver.rootResolve('active/shared/tmp/wif.fixture'),
      })
    ).toEqual({ status: 'invalid_configuration' });
    expect(mocks.readSnapshot).not.toHaveBeenCalled();
    mocks.readSnapshot
      .mockReturnValueOnce(Buffer.from('first.fixture.jwt'))
      .mockReturnValueOnce(Buffer.from('second.fixture.jwt'))
      .mockReturnValueOnce(Buffer.from('invalid-without-jwt-segments'));
    await expect(config.identity!.provider.getToken()).resolves.toBe('first.fixture.jwt');
    await expect(config.identity!.provider.getToken()).resolves.toBe('second.fixture.jwt');
    await expect(config.identity!.provider.getToken()).rejects.toThrow('signed JWT');
    expect(mocks.readSnapshot).toHaveBeenLastCalledWith(
      expect.stringMatching(/wif\.fixture$/u),
      16_384
    );
  });
  it('shares the federated exchange across requests and keeps subject tokens away from Responses', async () => {
    const identity = workloadIdentity();
    mocks.request
      .mockResolvedValueOnce({ access_token: 'access-fixture', expires_in: 3600 })
      .mockResolvedValue(completed('OK'));
    const backend = new OpenAiResponsesBackend({
      workloadIdentity: identity,
      model: 'test-model',
      request: mocks.request,
    });
    await expect(Promise.all([backend.prompt('one'), backend.prompt('two')])).resolves.toEqual([
      'OK',
      'OK',
    ]);
    expect(identity.provider.getToken).toHaveBeenCalledTimes(1);
    const [exchange, ...requests] = mocks.request.mock.calls.map(([options]) => options);
    expect(exchange).toMatchObject({
      url: 'https://auth.openai.com/oauth/token',
      maxRedirects: 0,
      authenticateRequest: true,
    });
    expect(JSON.parse(exchange.data)).toMatchObject({
      subject_token: 'signed-fixture',
      identity_provider_id: 'idp_fixture',
      service_account_id: 'svcacct_fixture',
    });
    for (const request of requests) {
      expect(request).toMatchObject({
        url: 'https://api.openai.com/v1/responses',
        headers: { authorization: 'Bearer access-fixture' },
      });
      expect(JSON.stringify(request)).not.toContain('signed-fixture');
    }
  });
  it('refuses tenant federation before requesting an identity token', () => {
    const identity = workloadIdentity();
    expect(() =>
      runInExecutionScope(
        { tenantBound: true, tenantSlug: 'alpha' },
        () => new OpenAiResponsesBackend({ workloadIdentity: identity, model: 'test-model' })
      )
    ).toThrow('CREDENTIAL_OWNER_DENIED');
    expect(identity.provider.getToken).not.toHaveBeenCalled();
  });
  it('conceals issuer failures and tries the exchange again on the next request', async () => {
    const identity = workloadIdentity(
      vi
        .fn()
        .mockRejectedValueOnce(new Error('private-issuer-detail'))
        .mockResolvedValue('signed-fixture')
    );
    const backend = new OpenAiResponsesBackend({
      workloadIdentity: identity,
      model: 'test-model',
      request: mocks.request,
    });
    await expect(backend.prompt('first')).rejects.toThrow(
      /^\[openai\] Workload identity token exchange failed$/
    );
    expect(mocks.request).not.toHaveBeenCalled();
    mocks.request
      .mockResolvedValueOnce({ access_token: 'access-fixture' })
      .mockResolvedValue(completed('OK'));
    await expect(backend.prompt('next')).resolves.toBe('OK');
  });
  it('invalidates an unauthorized access token without replaying a Responses request', async () => {
    const identity = workloadIdentity();
    const backend = new OpenAiResponsesBackend({
      workloadIdentity: identity,
      model: 'test-model',
      request: mocks.request,
    });
    mocks.request
      .mockResolvedValueOnce({ access_token: 'first-access' })
      .mockRejectedValueOnce(new SecureFetchError('unauthorized', 401))
      .mockResolvedValueOnce({ access_token: 'next-access' })
      .mockResolvedValueOnce(completed('OK'));
    await expect(backend.prompt('first')).rejects.toThrow('[openai] API request failed');
    expect(mocks.request).toHaveBeenCalledTimes(2);
    await expect(backend.prompt('next')).resolves.toBe('OK');
    expect(identity.provider.getToken).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[3][0].headers.authorization).toBe('Bearer next-access');
  });
  it('requires both an API key and explicit API model; Codex CLI state does not substitute', () => {
    expect(buildOpenAiResponsesBackendFromEnv({ CODEX_CLI: '1' })).toBeNull();
    expect(buildOpenAiResponsesBackendFromEnv({ OPENAI_API_KEY: 'key' })).toBeNull();
    expect(
      buildOpenAiResponsesBackendFromEnv({
        OPENAI_API_KEY: 'key',
        KYBERION_OPENAI_MODEL: 'test-codex',
      })?.name
    ).toBe('openai-api');
  });
  it('uses Responses with bearer authentication, no storage, and no redirects', async () => {
    mocks.request.mockResolvedValue(completed('OK'));
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-private-key',
      model: 'test-codex',
      maxOutputTokens: 256,
      request: mocks.request,
    });
    await expect(backend.prompt('Reply OK')).resolves.toBe('OK');
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][0]).toMatchObject({
      url: 'https://api.openai.com/v1/responses',
      maxRedirects: 0,
      authenticateRequest: true,
      headers: { authorization: 'Bearer test-private-key' },
      data: { model: 'test-codex', store: false, stream: false, max_output_tokens: 256 },
    });
    expect(mocks.request.mock.calls[0][0].data).not.toHaveProperty('tools');
    expect(mocks.assertEgress).toHaveBeenCalledWith(
      'openai-api',
      'https://api.openai.com/v1/responses'
    );
  });
  it('keeps the shared structured reasoning operations on the Responses transport', async () => {
    const sketches = [{ id: 'H1', proposed_by: 'Architect', content: 'Try a small safe change' }];
    mocks.request.mockResolvedValue(completed(JSON.stringify({ hypotheses: sketches })));
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-key',
      model: 'test-model',
      request: mocks.request,
    });
    await expect(
      backend.divergePersonas({ topic: 'test', personas: ['Architect'] })
    ).resolves.toEqual(sketches);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it('does not fall back to Chat Completions when using the streaming facade', async () => {
    mocks.request.mockResolvedValue(completed('Hello'));
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-key',
      model: 'test-model',
      request: mocks.request,
    });
    const chunks: string[] = [];
    for await (const chunk of backend.streamPrompt('hello')) chunks.push(chunk);
    expect(chunks).toEqual(['Hello']);
    expect(mocks.request.mock.calls[0][0].url).toBe('https://api.openai.com/v1/responses');
  });
  it('checks cancellation and egress policy before transmitting credentials', async () => {
    const controller = new AbortController();
    controller.abort();
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-key',
      model: 'test-model',
      request: mocks.request,
    });
    await expect(backend.prompt('hello', { signal: controller.signal })).rejects.toThrow('aborted');
    expect(mocks.request).not.toHaveBeenCalled();
    mocks.assertEgress.mockImplementation(() => {
      throw new Error('egress denied');
    });
    await expect(backend.prompt('hello')).rejects.toThrow('egress denied');
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it.each([
    { status: 'incomplete', output: completed('OK').output },
    { status: 'completed', output: [] },
    { status: 'failed', error: { message: 'test-private-key' } },
  ])('rejects incomplete or error responses', async (body) => {
    expect(extractOpenAiResponseText(body)).toBeNull();
    mocks.request.mockResolvedValue(body);
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-key',
      model: 'test-model',
      request: mocks.request,
    });
    await expect(backend.prompt('hello')).rejects.toThrow('no completed text response');
  });
  it('suppresses raw provider errors without retrying', async () => {
    mocks.request.mockRejectedValue(new Error('test-private-key'));
    const backend = new OpenAiResponsesBackend({
      apiKey: 'test-private-key',
      model: 'test-model',
      request: mocks.request,
    });
    await expect(backend.prompt('hello')).rejects.toThrow('[openai] API request failed');
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
});
