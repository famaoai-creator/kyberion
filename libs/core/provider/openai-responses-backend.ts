/** OpenAI's direct API uses Responses, including API-accessible Codex models.
 * Reuse the shared structured-reasoning operations with a toolless transport.
 * CLI login/session state is never read by this adapter.
 */
import { isAbsolute } from 'node:path';
import type { WorkloadIdentity } from 'openai/auth';
import { WorkloadIdentityAuth } from 'openai/auth/workload-identity-auth';
import {
  OpenAiCompatibleBackend,
  type ChatMessage,
  type ChatCompletionResponse,
} from './openai-compatible-backend.js';
import {
  secureFetch,
  redactSensitiveObject,
  SecureFetchError,
  type SecureFetchOptions,
} from '../network.js';
import { assertReasoningEgressAllowedAtEndpoint } from '../reasoning/reasoning-egress-scope.js';
import type { ReasoningCallOptions, ToolDefinition } from '../reasoning/reasoning-backend.js';
import {
  credentialExecutionIdentity,
  assertCredentialOwner,
  resolveProviderApiCredential,
} from '../foundation/credential-binding.js';
import { assertSandboxNetworkAllowed } from '../shell/sandbox-policy.js';
import { getRegisteredEnvText } from '../foundation/env.js';
import { isPathInside, pathResolver } from '../path-resolver.js';
import { safeReadFileSnapshot, safeRealpath, withSensitivePathMediation } from '../secure-io.js';
import { isRecord } from '../foundation/text.js';

const OPENAI_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';

export const OPENAI_RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses';

export function resolveOpenAiWorkloadIdentityFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const owner = credentialExecutionIdentity();
  if (owner.tenantSlug || owner.personalClaim || owner.missionId || owner.taskId) {
    return { status: 'not_configured' as const };
  }
  const identityProviderId = getRegisteredEnvText('KYBERION_OPENAI_WIF_IDENTITY_PROVIDER_ID', {
    env,
  })?.trim();
  const serviceAccountId = getRegisteredEnvText('KYBERION_OPENAI_WIF_SERVICE_ACCOUNT_ID', {
    env,
  })?.trim();
  const tokenFile = getRegisteredEnvText('KYBERION_OPENAI_WIF_TOKEN_FILE', { env })?.trim();
  const vaultRoot = pathResolver.rootResolve('vault/secrets');
  if (!identityProviderId && !serviceAccountId && !tokenFile) {
    return { status: 'not_configured' as const };
  }
  if (
    !identityProviderId ||
    !serviceAccountId ||
    !tokenFile ||
    !isAbsolute(tokenFile) ||
    !isPathInside(vaultRoot, tokenFile)
  ) {
    return { status: 'invalid_configuration' as const };
  }
  const identity: WorkloadIdentity = {
    identityProviderId,
    serviceAccountId,
    provider: {
      tokenType: 'jwt',
      async getToken() {
        const token = withSensitivePathMediation(() => {
          const canonical = safeRealpath(tokenFile);
          if (!isPathInside(safeRealpath(vaultRoot), canonical)) {
            throw new Error('Projected workload identity resolved outside the secret vault');
          }
          return safeReadFileSnapshot(canonical, 16_384);
        })
          .toString('utf8')
          .trim();
        if (!/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token)) {
          throw new Error('The projected workload identity must be a signed JWT');
        }
        return token;
      },
    },
  };
  return { status: 'configured' as const, identity };
}

export function extractOpenAiResponseText(body: unknown): string | null {
  if (!isRecord(body) || body.status !== 'completed' || body.error || !Array.isArray(body.output))
    return null;
  const text = body.output
    .filter(isRecord)
    .filter((item) => item.type === 'message' && item.role === 'assistant')
    .flatMap((item) => (Array.isArray(item.content) ? item.content.filter(isRecord) : []))
    .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join('');
  return text || null;
}

export class OpenAiResponsesBackend extends OpenAiCompatibleBackend {
  readonly name = 'openai-api';
  private readonly owner = credentialExecutionIdentity();
  private readonly federation?: WorkloadIdentityAuth;

  constructor(
    private readonly config: {
      model: string;
      maxOutputTokens?: number;
      timeoutMs?: number;
      maxResponseBytes?: number;
      endpoint?: string;
      credentialKeys?: readonly string[];
      request?: (options: SecureFetchOptions) => Promise<unknown>;
    } & (
      | { apiKey: string; workloadIdentity?: never }
      | { apiKey?: never; workloadIdentity: WorkloadIdentity }
    )
  ) {
    const owner = credentialExecutionIdentity();
    if (config.workloadIdentity) {
      if (owner.tenantSlug || owner.personalClaim || owner.missionId || owner.taskId) {
        throw new Error(
          '[CREDENTIAL_OWNER_DENIED] Workload identity requires installation execution'
        );
      }
      if (
        config.apiKey !== undefined ||
        (config.endpoint && config.endpoint !== OPENAI_RESPONSES_ENDPOINT)
      ) {
        throw new Error(
          '[CREDENTIAL_OWNER_DENIED] Workload identity requires the official Responses endpoint and exclusive authentication'
        );
      }
    }
    super({
      baseURL: config.endpoint ? new URL('.', config.endpoint).href : 'https://api.openai.com/v1',
      apiKey: config.workloadIdentity ? 'not-needed' : config.apiKey,
      model: config.model,
      endpointPolicy: 'public',
      toolsEnabled: false,
      credentialKeys: config.workloadIdentity ? [] : (config.credentialKeys ?? ['OPENAI_API_KEY']),
    });
    if (config.workloadIdentity) {
      this.federation = new WorkloadIdentityAuth(config.workloadIdentity, async (input, init) => {
        if (
          String(input) !== OPENAI_TOKEN_ENDPOINT ||
          init?.method !== 'POST' ||
          typeof init.body !== 'string'
        ) {
          throw new Error('[CREDENTIAL_OWNER_DENIED] Invalid workload token exchange request');
        }
        assertSandboxNetworkAllowed(OPENAI_TOKEN_ENDPOINT);
        return Response.json(
          await (config.request ?? secureFetch)({
            url: OPENAI_TOKEN_ENDPOINT,
            method: 'POST',
            timeout: config.timeoutMs ?? 15_000,
            maxRedirects: 0,
            maxContentLength: 64 * 1024,
            authenticateRequest: true,
            headers: { 'content-type': 'application/json' },
            data: init.body,
            kyberion_egress_context: {
              tier: 'public',
              purpose: 'OpenAI workload identity token exchange',
            },
          })
        );
      });
    }
  }

  protected override async fetchChatCompletion(
    messages: ChatMessage[],
    opts: {
      useTools?: boolean;
      signal?: AbortSignal;
      toolDefinitions?: readonly ToolDefinition[];
    } = {}
  ): Promise<ChatCompletionResponse> {
    if (opts.signal?.aborted) throw new Error('[DELEGATION_CANCELLED] OpenAI API request aborted');
    const endpoint = this.config.endpoint ?? OPENAI_RESPONSES_ENDPOINT;
    assertCredentialOwner(this.owner);
    if (this.owner.personalClaim)
      throw new Error(
        '[CREDENTIAL_OWNER_DENIED] Personal claimed provider credentials are not admitted'
      );
    if (this.owner.tenantSlug && (endpoint !== OPENAI_RESPONSES_ENDPOINT || this.config.request))
      throw new Error(
        '[CREDENTIAL_OWNER_DENIED] Tenant Responses transport must use the official endpoint'
      );
    const current = credentialExecutionIdentity();
    if (this.federation && (current.missionId || current.taskId)) {
      throw new Error(
        '[CREDENTIAL_OWNER_DENIED] Workload identity requires installation execution'
      );
    }
    assertReasoningEgressAllowedAtEndpoint(this.name, endpoint);
    if (
      opts.useTools ||
      opts.toolDefinitions?.length ||
      messages.some(
        (message) => message.role === 'tool' || message.tool_calls || Array.isArray(message.content)
      )
    ) {
      throw new Error(
        'OpenAI Responses adapter currently supports text and structured reasoning only.'
      );
    }
    if (this.federation) assertSandboxNetworkAllowed(OPENAI_TOKEN_ENDPOINT);
    const key = this.federation
      ? await this.federation.getToken().catch(() => {
          throw new Error('[openai] Workload identity token exchange failed');
        })
      : resolveProviderApiCredential(
          this.config.credentialKeys ?? ['OPENAI_API_KEY'],
          this.owner.tenantSlug ? '' : (this.config.apiKey ?? '')
        );
    if (opts.signal?.aborted) throw new Error('[DELEGATION_CANCELLED] OpenAI API request aborted');
    let body: unknown;
    try {
      body = await (this.config.request ?? secureFetch)({
        url: endpoint,
        method: 'POST',
        timeout: this.config.timeoutMs ?? 60_000,
        maxContentLength: this.config.maxResponseBytes,
        maxRedirects: 0,
        authenticateRequest: true,
        signal: opts.signal,
        headers: { authorization: `Bearer ${key}` },
        data: {
          model: this.config.model,
          input: redactSensitiveObject(messages),
          max_output_tokens: this.config.maxOutputTokens ?? 4096,
          store: false,
          stream: false,
        },
      });
    } catch (error) {
      if (error instanceof SecureFetchError && error.httpStatus === 401) {
        this.federation?.invalidateToken();
      }
      throw new Error('[openai] API request failed');
    }
    const text = extractOpenAiResponseText(body);
    if (text === null) throw new Error('[openai] API returned no completed text response');
    return { choices: [{ message: { role: 'assistant', content: text } }] };
  }

  // This adapter does not advertise streaming. Preserve the shared fallback
  // interface without accidentally calling Chat Completions for a Codex model.
  override async *streamPrompt(
    prompt: string,
    options?: ReasoningCallOptions
  ): AsyncGenerator<string> {
    yield await this.prompt(prompt, options);
  }
}

export function buildOpenAiResponsesBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { model?: string; maxOutputTokens?: number } = {}
): OpenAiResponsesBackend | null {
  const apiKey = env.OPENAI_API_KEY?.trim();
  const model = options.model?.trim() || env.KYBERION_OPENAI_MODEL?.trim();
  if (!apiKey || !model) return null;
  return new OpenAiResponsesBackend({ apiKey, model, maxOutputTokens: options.maxOutputTokens });
}
