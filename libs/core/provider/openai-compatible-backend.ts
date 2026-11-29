import { createAjv } from '../foundation/ajv.js';
import {
  credentialExecutionIdentity,
  assertCredentialOwner,
  resolveProviderApiCredential,
  selectProviderCredential,
} from '../foundation/credential-binding.js';
import { logger } from '../core.js';
import { parseSafeJsonInput, parseSafeJsonObjectValue } from '../foundation/safe-json.js';
import { readTextFile } from '../foundation/text.js';
import { pathResolver } from '../path-resolver.js';
import {
  safeExecShellScript,
  assertSafeRepositoryPath,
  safeReadFile,
  safeReaddir,
  safeStat,
  safeWriteFile,
  validateUrl,
} from '../secure-io.js';
import { redactSensitiveObject } from '../network.js';
import {
  advanceToolLoopGuardrail,
  createToolLoopGuardrailState,
} from '../tool/tool-loop-guardrail.js';
import {
  MAX_REASONING_IMAGE_BYTES_TOTAL,
  MAX_REASONING_IMAGES,
  validateReasoningImageAttachmentPaths,
  type ReasoningImageAttachment,
} from '../reasoning/reasoning-backend.js';
import type {
  ReasoningBackend,
  DivergeHypothesisInput,
  HypothesisSketch,
  CritiqueInput,
  CritiqueResult,
  PersonaSynthesisInput,
  SynthesizedPersona,
  BranchForkInput,
  ForkedBranch,
  SimulationInput,
  SimulationResult,
  ExtractRequirementsInput,
  ExtractedRequirements,
  ExtractDesignSpecInput,
  ExtractedDesignSpec,
  ExtractTestPlanInput,
  ExtractedTestPlan,
  DecomposeIntoTasksInput,
  DecomposedTaskPlan,
  GenerateWithToolsResult,
  ReasoningCallOptions,
  ToolDefinition,
} from '../reasoning/reasoning-backend.js';
import {
  runStructuredReasoningOp,
  structuredReasoningSpecs,
} from '../reasoning/structured-reasoning.js';
import {
  assertReasoningEgressAllowedAtEndpoint,
  getReasoningTrainingUseCap,
} from '../reasoning/reasoning-egress-scope.js';
import { isLocalReasoningEndpoint } from '../reasoning/reasoning-provider-registry.js';
import {
  computeCompletionTokenBudget,
  estimateRequestInputTokens,
  resolveConfiguredContextWindowTokens,
} from './completion-token-budget.js';
import {
  StablePrefixGuard,
  type StablePrefixSnapshot,
} from '../reasoning/prompt-cache-discipline.js';
import type { ReasoningToolName, SamplingParams } from '../reasoning/reasoning-route-resolver.js';
import type { ConstrainedSampling } from '../reasoning/backend-capability-profile.js';
import {
  markDelegationExecutionStarted,
  readServedModel,
  reportDelegationResultMetadata,
  runStartReportingDelegation,
} from '../workforce/delegation-execution-tracker.js';

export type LocalLlmProviderPreset =
  'generic' | 'ollama' | 'vllm' | 'lmstudio' | 'llamacpp' | 'mlx' | 'localai';

export interface OpenAiCompatibleBackendOptions {
  baseURL: string;
  apiKey: string;
  /** Trusted factory-selected credential names, never derived from model output. */
  credentialKeys?: readonly string[];
  model: string;
  providerPreset?: LocalLlmProviderPreset;
  endpointPolicy?: 'local' | 'public';
  toolsEnabled?: boolean;
  allowedTools?: ReasoningToolName[];
  /** The selected public model is known to accept OpenAI vision message parts. */
  supportsVision?: boolean;
  timeoutMs?: number;
  /** KC-09: model context window in tokens; unset = unknown → no max_tokens sent. */
  contextWindowTokens?: number;
  /** KC-09: upper bound for the per-request completion budget. */
  maxCompletionTokens?: number;
  /** Provider-normalized sampling parameters. Unsupported values are rejected by the route resolver. */
  samplingParams?: SamplingParams;
}

export interface OpenAiCompatibleBackendAvailability {
  available: boolean;
  reason?: string;
}

export interface OpenAiCompatibleBackendEnvNames {
  baseURL: string[];
  apiKey: string[];
  model: string[];
  defaultModel: string;
  unavailableReason: string;
  probeLabel: string;
  providerPreset?: LocalLlmProviderPreset;
  endpointPolicy: 'local' | 'public';
}

export interface OpenAiCompatibleBackendOverrides {
  model?: string;
  samplingParams?: SamplingParams;
  contextWindowTokens?: number;
  maxCompletionTokens?: number;
  timeoutMs?: number;
  toolsEnabled?: boolean;
  allowedTools?: ReasoningToolName[];
}

type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

type ChatMessageContent = string | null | ChatContentPart[];

export interface ChatMessage {
  role: ChatRole;
  content?: ChatMessageContent;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }>;
  tool_choice?: 'auto' | 'none';
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  stop?: string | string[];
  response_format?: {
    type: 'json_schema';
    json_schema: {
      name: string;
      strict: boolean;
      schema: Record<string, unknown>;
    };
  };
}

export interface ChatCompletionResponse {
  choices: Array<{
    message: ChatMessage;
  }>;
  error?: {
    message?: string;
  };
  /** Provider-reported token usage; absent when the server did not report it. */
  usage?: ChatCompletionUsage;
  /** The model the server says served the request. */
  model?: string;
}

export interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function usageCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Keep only measured, well-formed token counts; `undefined` when none remain. */
function parseChatCompletionUsage(value: unknown): ChatCompletionUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const usage: ChatCompletionUsage = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const) {
    const count = usageCount(record[key]);
    if (count !== undefined) usage[key] = count;
  }
  return Object.keys(usage).length ? usage : undefined;
}

/**
 * Sum the usage of every completion one prompt turn made (a tool loop issues
 * several). A field stays absent unless every response reported it, so a
 * partially measured turn never under-reports as if it were complete.
 */
export function sumChatCompletionUsage(
  responses: ReadonlyArray<Pick<ChatCompletionResponse, 'usage'>>
): ChatCompletionUsage | undefined {
  if (!responses.length) return undefined;
  const total: ChatCompletionUsage = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const) {
    let sum = 0;
    let measured = true;
    for (const response of responses) {
      const value = response.usage?.[key];
      if (value === undefined) {
        measured = false;
        break;
      }
      sum += value;
    }
    if (measured && Number.isSafeInteger(sum)) total[key] = sum;
  }
  return Object.keys(total).length ? total : undefined;
}

const CHAT_ROLES = new Set<ChatRole>(['system', 'user', 'assistant', 'tool']);

function parseChatMessage(value: unknown, label: string): ChatMessage | null {
  try {
    const record = parseSafeJsonObjectValue(value, label);
    if (typeof record.role !== 'string' || !CHAT_ROLES.has(record.role as ChatRole)) return null;

    let content: ChatMessageContent | undefined;
    if (record.content === null || record.content === undefined) {
      content = record.content as null | undefined;
    } else if (typeof record.content === 'string') {
      content = record.content;
    } else if (Array.isArray(record.content)) {
      const parts: ChatContentPart[] = [];
      for (const [index, part] of record.content.entries()) {
        const parsedPart = parseSafeJsonObjectValue(part, `${label}.content[${index}]`);
        if (parsedPart.type === 'text' && typeof parsedPart.text === 'string') {
          parts.push({ type: 'text', text: parsedPart.text });
          continue;
        }
        if (parsedPart.type === 'image_url') {
          const imageUrl = parseSafeJsonObjectValue(
            parsedPart.image_url,
            `${label}.content[${index}].image_url`
          );
          if (
            typeof imageUrl.url === 'string' &&
            (imageUrl.detail === undefined ||
              imageUrl.detail === 'auto' ||
              imageUrl.detail === 'low' ||
              imageUrl.detail === 'high')
          ) {
            parts.push({
              type: 'image_url',
              image_url: {
                url: imageUrl.url,
                ...(imageUrl.detail !== undefined
                  ? { detail: imageUrl.detail as 'auto' | 'low' | 'high' }
                  : {}),
              },
            });
            continue;
          }
        }
        return null;
      }
      content = parts;
    } else {
      return null;
    }

    let toolCalls: ChatMessage['tool_calls'];
    if (record.tool_calls !== undefined) {
      if (!Array.isArray(record.tool_calls)) return null;
      toolCalls = [];
      for (const [index, call] of record.tool_calls.entries()) {
        const parsedCall = parseSafeJsonObjectValue(call, `${label}.tool_calls[${index}]`);
        const fn = parseSafeJsonObjectValue(
          parsedCall.function,
          `${label}.tool_calls[${index}].function`
        );
        if (
          typeof parsedCall.id !== 'string' ||
          parsedCall.type !== 'function' ||
          typeof fn.name !== 'string' ||
          typeof fn.arguments !== 'string'
        ) {
          return null;
        }
        toolCalls.push({
          id: parsedCall.id,
          type: 'function',
          function: { name: fn.name, arguments: fn.arguments },
        });
      }
    }

    return {
      role: record.role as ChatRole,
      ...(content !== undefined ? { content } : {}),
      ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
    };
  } catch {
    return null;
  }
}

function parseChatCompletionPayload(value: unknown): ChatCompletionResponse | null {
  try {
    const root = parseSafeJsonObjectValue(value, 'OpenAI-compatible response');
    let error: ChatCompletionResponse['error'];
    if (root.error !== undefined) {
      const parsedError = parseSafeJsonObjectValue(root.error, 'OpenAI-compatible response.error');
      if (typeof parsedError.message !== 'string') return null;
      error = { message: parsedError.message };
    }
    const usage = parseChatCompletionUsage(root.usage);
    const model = typeof root.model === 'string' && root.model.trim() ? root.model.trim() : '';
    const metadata = { ...(usage ? { usage } : {}), ...(model ? { model } : {}) };
    if (root.choices === undefined) return error ? { choices: [], error, ...metadata } : null;
    if (!Array.isArray(root.choices)) return null;
    const choices: ChatCompletionResponse['choices'] = [];
    for (const [index, choice] of root.choices.entries()) {
      const parsedChoice = parseSafeJsonObjectValue(
        choice,
        `OpenAI-compatible response.choices[${index}]`
      );
      const message = parseChatMessage(
        parsedChoice.message,
        `OpenAI-compatible response.choices[${index}].message`
      );
      if (!message) return null;
      choices.push({ message });
    }
    return { choices, ...(error ? { error } : {}), ...metadata };
  } catch {
    return null;
  }
}

function parseChatCompletionDelta(value: unknown): string | null {
  try {
    const root = parseSafeJsonObjectValue(value, 'OpenAI-compatible streaming response');
    if (!Array.isArray(root.choices) || !root.choices[0]) return null;
    const choice = parseSafeJsonObjectValue(
      root.choices[0],
      'OpenAI-compatible streaming response.choices[0]'
    );
    const delta = parseSafeJsonObjectValue(
      choice.delta,
      'OpenAI-compatible streaming response.choices[0].delta'
    );
    return typeof delta.content === 'string' ? delta.content : null;
  } catch {
    return null;
  }
}

function normalizeBaseUrl(baseURL: string, providerPreset?: LocalLlmProviderPreset): string {
  let trimmed = baseURL.trim();
  if (!trimmed) throw new Error('Missing baseURL for OpenAI-compatible backend');
  if (
    providerPreset === 'ollama' &&
    !trimmed.endsWith('/v1') &&
    !trimmed.endsWith('/v1/') &&
    (trimmed.includes(':11434') || trimmed.endsWith('/api'))
  ) {
    trimmed = trimmed.replace(/\/api\/?$/, '');
    trimmed = `${trimmed}/v1`;
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function resolveDefaultContextWindowForPreset(preset?: LocalLlmProviderPreset): number | undefined {
  // A runtime preset does not identify the loaded model or its tokenizer.
  // Context defaults belong to the model registry or an explicit operator
  // setting; guessing here silently creates truncation/overflow bugs.
  void preset;
  return undefined;
}

function isLocalHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::1'
  ) {
    return true;
  }
  if (/^127\.\d+\.\d+\.\d+$/.test(normalized)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(normalized)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(normalized)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(normalized)) return true;
  if (/^\[::ffff:127\./.test(normalized)) return true;
  return false;
}

function assertLocalCompatibleEndpoint(baseURL: string): URL {
  const url = new URL(normalizeBaseUrl(baseURL));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported local LLM protocol: ${url.protocol}`);
  }
  if (!isLocalHost(url.hostname)) {
    throw new Error(
      `Local LLM endpoint must resolve to localhost or a private address: ${url.hostname}`
    );
  }
  return url;
}

function assertHttpEndpoint(baseURL: string): URL {
  const url = new URL(normalizeBaseUrl(baseURL));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported OpenAI-compatible protocol: ${url.protocol}`);
  }
  return url;
}

function joinEndpoint(baseURL: string, suffix: string): string {
  const url = new URL(suffix.replace(/^\//, ''), normalizeBaseUrl(baseURL));
  return url.toString();
}

function buildAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): AbortSignal | undefined {
  if (!globalThis.AbortController) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  if (externalSignal) {
    const abort = () => controller.abort(externalSignal.reason);
    if (externalSignal.aborted) abort();
    else externalSignal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

function reasoningRedirectPolicy(endpoint: string): RequestRedirect | undefined {
  // A redirect would send the request to a destination the egress gate did
  // not inspect. In particular, 307 and 308 can resend the full POST body.
  return getReasoningTrainingUseCap() || isLocalReasoningEndpoint(endpoint) ? 'error' : undefined;
}

function extractTextContent(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .filter((part): part is Extract<ChatContentPart, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
      .join('');
  }
  return String(content);
}

function imageContentParts(images: readonly ReasoningImageAttachment[]): ChatContentPart[] {
  if (images.length > MAX_REASONING_IMAGES) {
    throw new Error(
      `[VISION_TOO_MANY_IMAGES] ${images.length} images exceeds the ${MAX_REASONING_IMAGES} per-call limit`
    );
  }
  validateReasoningImageAttachmentPaths(images);

  let totalBytes = 0;
  return images.map((image) => {
    const size = safeStat(image.path).size;
    if (size > 5 * 1024 * 1024) {
      throw new Error(`[VISION_IMAGE_TOO_LARGE] ${image.path} exceeds the 5MB per-image limit`);
    }
    totalBytes += size;
    if (totalBytes > MAX_REASONING_IMAGE_BYTES_TOTAL) {
      throw new Error('[VISION_PAYLOAD_TOO_LARGE] image payload exceeds the 20MB aggregate limit');
    }

    const raw = safeReadFile(image.path, { encoding: null }) as Buffer;
    const signature = raw.subarray(0, 12);
    const validSignature =
      (image.media_type === 'image/png' &&
        signature.length >= 8 &&
        signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
      (image.media_type === 'image/jpeg' && signature[0] === 0xff && signature[1] === 0xd8) ||
      (image.media_type === 'image/gif' &&
        /^GIF8[79]a$/u.test(signature.subarray(0, 6).toString('ascii'))) ||
      (image.media_type === 'image/webp' &&
        signature.subarray(0, 4).toString('ascii') === 'RIFF' &&
        signature.subarray(8, 12).toString('ascii') === 'WEBP');
    if (!validSignature) {
      throw new Error(`[VISION_MEDIA_TYPE_MISMATCH] image bytes do not match ${image.media_type}`);
    }

    return {
      type: 'image_url' as const,
      image_url: { url: `data:${image.media_type};base64,${raw.toString('base64')}` },
    };
  });
}

function createToolDefinitions(
  allowedTools: ReadonlySet<ReasoningToolName>
): ChatCompletionRequest['tools'] {
  const definitions: NonNullable<ChatCompletionRequest['tools']> = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read the contents of a file within the Kyberion workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path from project root' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Write or overwrite a file in the Kyberion workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path from project root' },
            content: { type: 'string', description: 'String content to write' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_directory',
        description: 'List the contents of a directory.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path from project root' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'shell_exec',
        description: 'Execute a shell command within the governed workspace.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command' },
          },
          required: ['command'],
        },
      },
    },
  ];
  return definitions.filter((tool) => allowedTools.has(tool.function.name as ReasoningToolName));
}

/** Convert the shared governed tool contract to the OpenAI function-tool wire. */
function createProvidedToolDefinitions(
  tools: readonly ToolDefinition[]
): NonNullable<ChatCompletionRequest['tools']> {
  const seen = new Set<string>();
  return tools.map((tool) => {
    const name = String(tool.name || '').trim();
    if (!name || seen.has(name)) {
      throw new Error(`[OPENAI_TOOL_INVALID] duplicate or empty tool name: ${name || '<empty>'}`);
    }
    if (!tool.description?.trim() || !tool.inputSchema || tool.inputSchema.type !== 'object') {
      throw new Error(
        `[OPENAI_TOOL_INVALID] tool '${name}' must have a description and object schema`
      );
    }
    seen.add(name);
    return {
      type: 'function' as const,
      function: {
        name,
        description: tool.description,
        parameters: tool.inputSchema as Record<string, unknown>,
      },
    };
  });
}

function safeJsonParse(text: string): unknown {
  try {
    return parseSafeJsonInput(text, 'OpenAI-compatible response');
  } catch {
    return null;
  }
}

function firstConfiguredEnv(env: NodeJS.ProcessEnv, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function buildBackendFromEnvNames(
  env: NodeJS.ProcessEnv,
  names: OpenAiCompatibleBackendEnvNames,
  overrides: OpenAiCompatibleBackendOverrides = {}
): OpenAiCompatibleBackend | null {
  const baseURL = firstConfiguredEnv(env, names.baseURL);
  if (!baseURL) return null;
  const apiKey =
    selectProviderCredential(names.apiKey, firstConfiguredEnv(env, names.apiKey) ?? '') ||
    'not-needed';
  const model = overrides.model || firstConfiguredEnv(env, names.model) || names.defaultModel;
  return new OpenAiCompatibleBackend({
    baseURL,
    apiKey,
    credentialKeys: names.apiKey,
    model,
    providerPreset: names.providerPreset,
    endpointPolicy: names.endpointPolicy,
    samplingParams: overrides.samplingParams,
    contextWindowTokens: overrides.contextWindowTokens,
    maxCompletionTokens: overrides.maxCompletionTokens,
    timeoutMs: overrides.timeoutMs,
    toolsEnabled: overrides.toolsEnabled,
    allowedTools: overrides.allowedTools,
  });
}

async function probeBackendAvailabilityFromEnvNames(
  env: NodeJS.ProcessEnv,
  names: OpenAiCompatibleBackendEnvNames,
  options: { allowPublicEndpoint: boolean }
): Promise<OpenAiCompatibleBackendAvailability> {
  const baseURL = firstConfiguredEnv(env, names.baseURL);
  if (!baseURL) {
    return {
      available: false,
      reason: `${names.unavailableReason} is not set`,
    };
  }

  try {
    const url = options.allowPublicEndpoint
      ? assertHttpEndpoint(normalizeBaseUrl(baseURL, names.providerPreset))
      : assertLocalCompatibleEndpoint(normalizeBaseUrl(baseURL, names.providerPreset));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    try {
      const headers: Record<string, string> = {};
      const apiKey = selectProviderCredential(
        names.apiKey,
        firstConfiguredEnv(env, names.apiKey) ?? ''
      );
      if (apiKey && apiKey !== 'not-needed') {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const response = await fetch(new URL('models', url).toString(), {
        method: 'GET',
        signal: controller.signal,
        headers,
      });
      if (!response.ok) {
        return {
          available: false,
          reason: `${names.probeLabel} probe returned HTTP ${response.status}`,
        };
      }
      return { available: true };
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    return { available: false, reason: err?.message ?? String(err) };
  }
}

/**
 * KD-08: this backend never edits `messages[0]` (the fixed system message) or
 * recomputes `tools` from anything but constructor-level state, so the
 * stable-prefix invariant already holds by construction; `StablePrefixGuard`
 * in `prompt()` only makes that invariant an assertion instead of an
 * assumption. Note also this class does not attempt any mid-history rewrite
 * of earlier turns (kimi-code's rejected "micro-compaction" — see
 * prompt-cache-discipline.ts) — the only history-shrinking path is OH-01's
 * boundary compaction in `worker-context-compaction.ts`.
 */
export class OpenAiCompatibleBackend implements ReasoningBackend {
  readonly name: string = 'openai-compatible';
  readonly egressEndpoint: string;
  readonly providerPreset: LocalLlmProviderPreset;
  readonly supportsVision: boolean;
  private readonly baseURL: string;
  private readonly operatorApiKey: string;
  private readonly credentialKeys: readonly string[];
  private readonly credentialOwner = credentialExecutionIdentity();

  private get apiKey(): string {
    assertCredentialOwner(this.credentialOwner);
    return resolveProviderApiCredential(this.credentialKeys, this.operatorApiKey);
  }
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly contextWindowTokens: number | undefined;
  private readonly maxCompletionTokens: number | undefined;
  private readonly samplingParams: SamplingParams;
  private readonly toolsEnabled: boolean;
  private readonly allowedTools: ReadonlySet<ReasoningToolName>;

  constructor(options: OpenAiCompatibleBackendOptions) {
    this.providerPreset = options.providerPreset ?? 'generic';
    this.supportsVision = options.supportsVision === true;
    const normalizedBaseURL = normalizeBaseUrl(options.baseURL, this.providerPreset);
    if ((options.endpointPolicy ?? 'local') === 'local')
      assertLocalCompatibleEndpoint(normalizedBaseURL);
    else validateUrl(normalizedBaseURL);
    this.baseURL = normalizedBaseURL;
    this.egressEndpoint = normalizedBaseURL;
    this.credentialKeys = Object.freeze([...(options.credentialKeys ?? [])]);
    this.operatorApiKey = resolveProviderApiCredential(this.credentialKeys, options.apiKey);
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.contextWindowTokens =
      options.contextWindowTokens ??
      resolveConfiguredContextWindowTokens() ??
      resolveDefaultContextWindowForPreset(this.providerPreset);
    this.maxCompletionTokens = options.maxCompletionTokens;
    this.samplingParams = { ...(options.samplingParams || {}) };
    this.toolsEnabled = options.toolsEnabled === true;
    this.allowedTools = new Set(options.allowedTools ?? []);
  }

  /**
   * KD-08: the (system message, tool allowlist) pair as sent by
   * `fetchChatCompletion` — the stable prefix a prompt cache keys on.
   * `messages[0]` is always this backend's fixed system message; tools are a
   * pure function of constructor-level state, so this is invariant across a
   * `prompt()` call's tool-loop iterations by construction. `StablePrefixGuard`
   * asserts that invariant on every iteration so a future change that starts
   * mutating either mid-loop fails fast instead of silently invalidating the
   * cache — see `prompt-cache-discipline.ts` for the full contract.
   */
  private stablePrefixSnapshot(messages: readonly ChatMessage[]): StablePrefixSnapshot {
    return {
      system: messages[0],
      tools: this.toolsEnabled && this.allowedTools.size > 0 ? [...this.allowedTools].sort() : null,
    };
  }

  /** KC-09: budget only when a window is explicitly configured — unknown window leaves the request untouched. */
  private completionBudget(body: ChatCompletionRequest): number | undefined {
    if (this.contextWindowTokens === undefined) return undefined;
    const budget = computeCompletionTokenBudget({
      contextWindowTokens: this.contextWindowTokens,
      estimatedInputTokens: estimateRequestInputTokens(body),
      configuredMaxTokens: this.maxCompletionTokens ?? this.contextWindowTokens,
    });
    if (budget < 1) {
      throw new Error(
        '[CONTEXT_LIMIT] No completion tokens remain after input estimate; compact the context and retry.'
      );
    }
    return budget;
  }

  protected async fetchChatCompletion(
    messages: ChatMessage[],
    opts: {
      useTools?: boolean;
      signal?: AbortSignal;
      toolDefinitions?: readonly ToolDefinition[];
      constrainedSampling?: ConstrainedSampling;
    } = {}
  ): Promise<ChatCompletionResponse> {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new Error('[DELEGATION_CANCELLED] local reasoning operation aborted');
    }
    assertReasoningEgressAllowedAtEndpoint(this.name, this.baseURL);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.apiKey && this.apiKey !== 'not-needed') {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const useTools = opts.useTools ?? this.toolsEnabled;
    const providedTools =
      useTools && opts.toolDefinitions
        ? createProvidedToolDefinitions(opts.toolDefinitions)
        : undefined;
    const routeTools =
      useTools && !providedTools && this.toolsEnabled && this.allowedTools.size > 0
        ? createToolDefinitions(this.allowedTools)
        : undefined;
    const body: ChatCompletionRequest = {
      model: this.model,
      messages: redactSensitiveObject(messages),
      ...(providedTools?.length || routeTools?.length
        ? { tools: providedTools ?? routeTools, tool_choice: 'auto' }
        : {}),
      ...this.samplingParams,
    };
    if (opts.constrainedSampling) {
      if ('grammar' in opts.constrainedSampling) {
        throw new Error(
          '[openai-compatible] grammar constrained sampling is not supported by this adapter'
        );
      }
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'kyberion_structured_output',
          strict: opts.constrainedSampling.strict === 'require',
          schema: opts.constrainedSampling.jsonSchema,
        },
      };
    }
    const maxTokens = this.completionBudget(body);
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const response = await fetch(joinEndpoint(this.baseURL, 'chat/completions'), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: reasoningRedirectPolicy(this.baseURL),
      signal: buildAbortSignal(this.timeoutMs, opts.signal),
    });

    const text = await response.text();
    const parsed = parseChatCompletionPayload(safeJsonParse(text));
    if (!response.ok) {
      const message = parsed?.error?.message || text || `HTTP ${response.status}`;
      throw new Error(`[openai-compatible] chat completion failed: ${message}`);
    }
    if (!parsed || !parsed.choices || parsed.choices.length === 0) {
      throw new Error(
        `[openai-compatible] invalid chat completion response: ${text.slice(0, 500)}`
      );
    }
    return parsed;
  }

  private async *fetchStreamingChatCompletion(
    messages: ChatMessage[],
    signal?: AbortSignal
  ): AsyncGenerator<string> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('[DELEGATION_CANCELLED] local reasoning operation aborted');
    }
    assertReasoningEgressAllowedAtEndpoint(this.name, this.baseURL);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey && this.apiKey !== 'not-needed') {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    const body: ChatCompletionRequest = {
      model: this.model,
      messages: redactSensitiveObject(messages),
      stream: true,
      ...this.samplingParams,
    };
    const maxTokens = this.completionBudget(body);
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const response = await fetch(joinEndpoint(this.baseURL, 'chat/completions'), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: reasoningRedirectPolicy(this.baseURL),
      signal: buildAbortSignal(this.timeoutMs, signal),
    });
    if (!response.ok) {
      const text = await response.text();
      const parsed = parseChatCompletionPayload(safeJsonParse(text));
      throw new Error(
        `[openai-compatible] streaming chat completion failed: ${parsed?.error?.message || text || `HTTP ${response.status}`}`
      );
    }
    if (!response.body) throw new Error('[openai-compatible] streaming response has no body');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const consumeLine = (line: string): string | null => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return null;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') return null;
      return parseChatCompletionDelta(safeJsonParse(data));
    };

    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const delta = consumeLine(line);
        if (delta) yield delta;
      }
      if (done) break;
    }
    const finalDelta = consumeLine(buffer);
    if (finalDelta) yield finalDelta;
  }

  private async handleToolCall(name: string, rawArguments: string): Promise<string> {
    if (!this.toolsEnabled || !this.allowedTools.has(name as ReasoningToolName)) {
      return `Error: Tool ${name} is not enabled for this reasoning route.`;
    }
    let args: Record<string, unknown>;
    try {
      args = parseSafeJsonObjectValue(
        safeJsonParse(rawArguments),
        `OpenAI-compatible tool '${name}' arguments`
      );
    } catch {
      return `Error: Tool ${name} arguments must be a JSON object.`;
    }
    markDelegationExecutionStarted();
    logger.info(`[LOCAL_LLM] Tool Call: ${name}(${JSON.stringify(redactSensitiveObject(args))})`);

    try {
      switch (name) {
        case 'read_file':
          return readTextFile(assertSafeRepositoryPath(String(args.path ?? '')));
        case 'write_file': {
          const filePath = assertSafeRepositoryPath(String(args.path ?? ''), {
            allowMissingLeaf: true,
          });
          safeWriteFile(filePath, String(args.content ?? ''), {
            mkdir: true,
            encoding: 'utf8',
          });
          return 'Success: File written.';
        }
        case 'list_directory':
          return JSON.stringify(safeReaddir(assertSafeRepositoryPath(String(args.path ?? ''))));
        case 'shell_exec':
          return safeExecShellScript('bash', String(args.command ?? ''), {
            login: true,
            cwd: pathResolver.rootDir(),
          });
        default:
          return `Error: Unknown tool ${name}`;
      }
    } catch (err: any) {
      return `Error: ${err?.message ?? String(err)}`;
    }
  }

  private async completePromptMessages(
    messages: ChatMessage[],
    options?: Pick<ReasoningCallOptions, 'signal' | 'constrainedSampling'>
  ): Promise<string> {
    let response = await this.fetchChatCompletion(messages, {
      signal: options?.signal,
      constrainedSampling: options?.constrainedSampling,
    });
    // R5: report the turn's measured usage after every completion, so a tool
    // loop that fails midway still carries what it consumed.
    const responses: ChatCompletionResponse[] = [];
    const servedModels = new Set<string | undefined>();
    const reportUsage = (latest: ChatCompletionResponse): void => {
      responses.push(latest);
      servedModels.add(readServedModel(latest.model));
      const usage = sumChatCompletionUsage(responses);
      reportDelegationResultMetadata({
        ...(usage
          ? {
              usage: {
                input_tokens: usage.prompt_tokens,
                output_tokens: usage.completion_tokens,
                total_tokens: usage.total_tokens,
              },
            }
          : {}),
        served_model: servedModels.size === 1 ? readServedModel(latest.model) : undefined,
      });
    };
    reportUsage(response);
    let message = response.choices[0].message;
    let guardrailState = createToolLoopGuardrailState();
    // KD-08: record the stable-prefix baseline for this turn before any tool
    // round trip, then re-assert it after every round trip completes — the
    // prefix must stay closed while a tool call is in flight (delayed
    // results grow the message array; they must never touch system/tools).
    const prefixGuard = new StablePrefixGuard();
    prefixGuard.assertStable(this.stablePrefixSnapshot(messages));

    while (message.tool_calls && message.tool_calls.length > 0) {
      messages.push({
        role: 'assistant',
        content: extractTextContent(message.content),
        tool_calls: message.tool_calls,
      });
      for (const toolCall of message.tool_calls) {
        const guardrailDecision = advanceToolLoopGuardrail(guardrailState, {
          name: toolCall.function.name,
          arguments: toolCall.function.arguments,
        });
        guardrailState = guardrailDecision.state;
        if (guardrailDecision.shouldStop) {
          logger.warn(`[LOCAL_LLM] Tool loop guardrail triggered: ${guardrailDecision.reason}`);
          return `${extractTextContent(message.content)}\n\n${guardrailDecision.reason}`.trim();
        }
        const result = await this.handleToolCall(
          toolCall.function.name,
          toolCall.function.arguments
        );
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: result,
        });
      }
      prefixGuard.assertStable(this.stablePrefixSnapshot(messages));
      response = await this.fetchChatCompletion(messages, {
        signal: options?.signal,
        constrainedSampling: options?.constrainedSampling,
      });
      reportUsage(response);
      message = response.choices[0].message;
    }

    return extractTextContent(message.content);
  }

  async prompt(
    prompt: string,
    contextOrOptions?: unknown,
    options?: ReasoningCallOptions
  ): Promise<string> {
    const optionsWithSignal =
      options ??
      (contextOrOptions && typeof contextOrOptions === 'object' && 'signal' in contextOrOptions
        ? (contextOrOptions as ReasoningCallOptions)
        : undefined);
    const context = optionsWithSignal === contextOrOptions ? undefined : contextOrOptions;
    const redactedContext = context === undefined ? undefined : redactSensitiveObject(context);
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are Kyberion. Use the provided tools for workspace file operations. ' +
          'Prefer governed, minimal edits and explain the reasoning when useful.',
      },
      {
        role: 'user',
        content: [
          prompt,
          redactedContext
            ? `Context:\n${typeof redactedContext === 'string' ? redactedContext : JSON.stringify(redactedContext, null, 2)}`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ];
    return this.completePromptMessages(messages, optionsWithSignal);
  }

  async promptWithImages(
    prompt: string,
    images: ReasoningImageAttachment[],
    options?: ReasoningCallOptions
  ): Promise<string> {
    if (!this.supportsVision) {
      throw new Error('[VISION_UNSUPPORTED] this OpenAI-compatible backend is text-only');
    }
    if (images.length === 0) return this.prompt(prompt, options);
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          "You are Kyberion's multimodal reasoning backend. Analyze the supplied images and answer the user's request directly.",
      },
      {
        role: 'user',
        content: [...imageContentParts(images), { type: 'text', text: prompt }],
      },
    ];
    return this.completePromptMessages(messages, options);
  }

  /**
   * Run one governed tool-capable turn and return tool calls to the caller.
   * The backend deliberately does not execute caller-provided tools here;
   * execution remains in the worker/ADF governance boundary. This is the
   * OpenAI-compatible counterpart to the shared ReasoningBackend contract.
   */
  async generateWithTools(
    prompt: string,
    tools: ToolDefinition[],
    options?: ReasoningCallOptions
  ): Promise<GenerateWithToolsResult> {
    if (tools.length === 0) return { text: await this.prompt(prompt, options) };
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are Kyberion. Use only the governed tools supplied for this turn. ' +
          'Tool calls are returned to the runtime for policy-checked execution.',
      },
      { role: 'user', content: prompt },
    ];
    const response = await this.fetchChatCompletion(messages, {
      useTools: true,
      signal: options?.signal,
      toolDefinitions: tools,
    });
    const message = response.choices[0].message;
    const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
    const toolCalls = (message.tool_calls ?? []).map((call) => {
      const tool = toolsByName.get(call.function.name);
      if (!tool) {
        throw new Error(
          `[OPENAI_TOOL_CALL_UNKNOWN] tool '${call.function.name}' was not provided for this turn`
        );
      }
      const parsed = safeJsonParse(call.function.arguments);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`[OPENAI_TOOL_ARGUMENTS_INVALID] tool '${call.function.name}' arguments`);
      }
      const validateInput = createAjv().compile(tool.inputSchema);
      if (!validateInput(parsed)) {
        throw new Error(
          `[OPENAI_TOOL_ARGUMENTS_SCHEMA_INVALID] tool '${call.function.name}' arguments do not match its schema`
        );
      }
      return {
        name: call.function.name,
        input: parsed as Record<string, unknown>,
      };
    });
    const text = extractTextContent(message.content);
    if (toolCalls.length === 0 && !text) {
      throw new Error(
        '[OPENAI_TOOL_CALL_MISSING] model returned neither a valid tool call nor text'
      );
    }
    return {
      ...(text ? { text } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  async *streamPrompt(prompt: string, options?: ReasoningCallOptions): AsyncGenerator<string> {
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          'You are Kyberion. Return only the natural spoken reply when the caller requests voice output. ' +
          'Do not use tools or explain internal processing.',
      },
      { role: 'user', content: prompt },
    ];
    yield* this.fetchStreamingChatCompletion(messages, options?.signal);
  }

  /** Single toolless completion returning raw model text — used for structured reasoning. */
  private async completeStructured(systemPrompt: string, userPrompt: string): Promise<string> {
    const response = await this.fetchChatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { useTools: false }
    );
    return extractTextContent(response.choices[0].message.content);
  }

  private readonly runStructured = (systemPrompt: string, userPrompt: string) =>
    this.completeStructured(systemPrompt, userPrompt);

  async divergePersonas(input: DivergeHypothesisInput): Promise<HypothesisSketch[]> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.divergePersonas,
      input,
      this.runStructured
    );
  }

  async crossCritique(input: CritiqueInput): Promise<CritiqueResult> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.crossCritique,
      input,
      this.runStructured
    );
  }

  async synthesizePersona(input: PersonaSynthesisInput): Promise<SynthesizedPersona> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.synthesizePersona,
      input,
      this.runStructured
    );
  }

  async forkBranches(input: BranchForkInput): Promise<ForkedBranch[]> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.forkBranches,
      input,
      this.runStructured
    );
  }

  async simulateBranches(input: SimulationInput): Promise<SimulationResult> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.simulateBranches,
      input,
      this.runStructured
    );
  }

  async extractRequirements(input: ExtractRequirementsInput): Promise<ExtractedRequirements> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.extractRequirements,
      input,
      this.runStructured
    );
  }

  async extractDesignSpec(input: ExtractDesignSpecInput): Promise<ExtractedDesignSpec> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.extractDesignSpec,
      input,
      this.runStructured
    );
  }

  async extractTestPlan(input: ExtractTestPlanInput): Promise<ExtractedTestPlan> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.extractTestPlan,
      input,
      this.runStructured
    );
  }

  async decomposeIntoTasks(input: DecomposeIntoTasksInput): Promise<DecomposedTaskPlan> {
    return runStructuredReasoningOp(
      structuredReasoningSpecs.decomposeIntoTasks,
      input,
      this.runStructured
    );
  }

  async delegateTask(
    instruction: string,
    context?: string,
    options?: ReasoningCallOptions
  ): Promise<string> {
    // R5: chat completions run no local side effects; the tool loop marks the
    // start before its first tool executes (handleToolCall).
    return runStartReportingDelegation(() =>
      this.prompt(`Task: ${instruction}\nContext: ${context ?? 'none'}`, undefined, options)
    );
  }
}

const LOCAL_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'llama3',
  unavailableReason: 'KYBERION_LOCAL_LLM_URL',
  probeLabel: 'local LLM',
  providerPreset: 'generic',
  endpointPolicy: 'local',
};

const OLLAMA_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_OLLAMA_URL', 'OLLAMA_HOST', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_OLLAMA_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_OLLAMA_MODEL', 'OLLAMA_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'llama3.2',
  unavailableReason: 'KYBERION_OLLAMA_URL',
  probeLabel: 'Ollama API',
  providerPreset: 'ollama',
  endpointPolicy: 'local',
};

const VLLM_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_VLLM_URL'],
  apiKey: ['KYBERION_VLLM_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_VLLM_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'vllm-model',
  unavailableReason: 'KYBERION_VLLM_URL',
  probeLabel: 'vLLM API',
  providerPreset: 'vllm',
  endpointPolicy: 'local',
};

const LMSTUDIO_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_LMSTUDIO_URL', 'KYBERION_LM_STUDIO_URL', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_LMSTUDIO_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_LMSTUDIO_MODEL', 'KYBERION_LM_STUDIO_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'lmstudio-model',
  unavailableReason: 'KYBERION_LMSTUDIO_URL',
  probeLabel: 'LM Studio API',
  providerPreset: 'lmstudio',
  endpointPolicy: 'local',
};

const LLAMACPP_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_LLAMACPP_URL', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_LLAMACPP_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_LLAMACPP_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'llama-model',
  unavailableReason: 'KYBERION_LLAMACPP_URL',
  probeLabel: 'llama.cpp API',
  providerPreset: 'llamacpp',
  endpointPolicy: 'local',
};

const MLX_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_MLX_URL', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_MLX_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_MLX_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'mlx-model',
  unavailableReason: 'KYBERION_MLX_URL',
  probeLabel: 'MLX-LM API',
  providerPreset: 'mlx',
  endpointPolicy: 'local',
};

const LOCALAI_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_LOCALAI_URL', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_LOCALAI_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_LOCALAI_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'localai-model',
  unavailableReason: 'KYBERION_LOCALAI_URL',
  probeLabel: 'LocalAI API',
  providerPreset: 'localai',
  endpointPolicy: 'local',
};

const NEMOTRON_OPENAI_COMPATIBLE_ENV: OpenAiCompatibleBackendEnvNames = {
  baseURL: ['KYBERION_NEMOTRON_URL', 'KYBERION_LOCAL_LLM_URL'],
  apiKey: ['KYBERION_NEMOTRON_KEY', 'KYBERION_LOCAL_LLM_KEY'],
  model: ['KYBERION_NEMOTRON_MODEL', 'KYBERION_LOCAL_LLM_MODEL'],
  defaultModel: 'nemotron',
  unavailableReason: 'KYBERION_NEMOTRON_URL',
  probeLabel: 'Nemotron API',
  endpointPolicy: 'public',
};

export function buildOpenAiCompatibleBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, LOCAL_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildOllamaBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, OLLAMA_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildVllmBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, VLLM_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildLmStudioBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, LMSTUDIO_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildLlamaCppBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, LLAMACPP_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildMlxBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, MLX_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildLocalAiBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, LOCALAI_OPENAI_COMPATIBLE_ENV, overrides);
}

export function buildNemotronBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, NEMOTRON_OPENAI_COMPATIBLE_ENV, overrides);
}

export async function probeOpenAiCompatibleBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, LOCAL_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeOllamaBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, OLLAMA_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeVllmBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, VLLM_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeLmStudioBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, LMSTUDIO_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeLlamaCppBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, LLAMACPP_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeMlxBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, MLX_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeLocalAiBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, LOCALAI_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: false,
  });
}

export async function probeNemotronBackendAvailability(
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  return probeBackendAvailabilityFromEnvNames(env, NEMOTRON_OPENAI_COMPATIBLE_ENV, {
    allowPublicEndpoint: true,
  });
}

/**
 * RS-01: env/endpoint presets of the openai-compatible adapter, keyed by the
 * descriptor's `openai_compatible_preset`. Providers on this adapter are
 * registered in `reasoning-providers/*.json`; this table is the adapter's own
 * configuration, not a provider list for callers.
 */
const OPENAI_COMPATIBLE_PRESETS: Readonly<Record<string, OpenAiCompatibleBackendEnvNames>> = {
  local: LOCAL_OPENAI_COMPATIBLE_ENV,
  ollama: OLLAMA_OPENAI_COMPATIBLE_ENV,
  vllm: VLLM_OPENAI_COMPATIBLE_ENV,
  lmstudio: LMSTUDIO_OPENAI_COMPATIBLE_ENV,
  llamacpp: LLAMACPP_OPENAI_COMPATIBLE_ENV,
  mlx: MLX_OPENAI_COMPATIBLE_ENV,
  localai: LOCALAI_OPENAI_COMPATIBLE_ENV,
  nemotron: NEMOTRON_OPENAI_COMPATIBLE_ENV,
};

export function hasOpenAiCompatiblePreset(preset: string): boolean {
  return Object.hasOwn(OPENAI_COMPATIBLE_PRESETS, preset);
}

function requirePreset(preset: string): OpenAiCompatibleBackendEnvNames {
  const names = OPENAI_COMPATIBLE_PRESETS[preset];
  if (!names || !Object.hasOwn(OPENAI_COMPATIBLE_PRESETS, preset)) {
    throw new Error(
      `[OPENAI_COMPATIBLE_PRESET_UNSUPPORTED] ${preset} — declare a known openai_compatible_preset (${Object.keys(OPENAI_COMPATIBLE_PRESETS).join(', ')})`
    );
  }
  return names;
}

export function buildOpenAiCompatibleBackendForPreset(
  preset: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OpenAiCompatibleBackendOverrides
): OpenAiCompatibleBackend | null {
  return buildBackendFromEnvNames(env, requirePreset(preset), overrides);
}

export async function probeOpenAiCompatiblePresetAvailability(
  preset: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<OpenAiCompatibleBackendAvailability> {
  const names = requirePreset(preset);
  return probeBackendAvailabilityFromEnvNames(env, names, {
    allowPublicEndpoint: names.endpointPolicy === 'public',
  });
}
