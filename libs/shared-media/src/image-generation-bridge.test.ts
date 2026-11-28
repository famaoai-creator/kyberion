import * as path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { pathResolver } from '@agent/core/path-resolver';
import {
  AdaptivePolicyRouter,
  ComfyUiImageGenerationProvider,
  CodexHostBridgeImageGenerationProvider,
  AgyHostBridgeImageGenerationProvider,
  CursorHostBridgeImageGenerationProvider,
  ApplePlaygroundImageGenerationProvider,
  GeminiFastImageGenerationProvider,
  GeminiServiceImageGenerationProvider,
  LocalFluxImageGenerationProvider,
  LlmApiImageGenerationProvider,
  HostAgentImageGenerationProvider,
  isRateLimitOrQuotaError,
} from './image-generation-bridge.js';
import { resolveLocalFluxGenerationPolicy } from './image-generation-policy.js';
import { ImageGenerationProvider } from './image-generation-types.js';
import { governImageProvider } from './image-generation/admission.js';
// Transport/routing tests; real admission is covered separately.
vi.mock('@agent/core/governance/external-operation', () => ({
  runExternalOperation: vi.fn(async (_input, execute) => execute()),
}));

const mocks = vi.hoisted(() => {
  const executeServicePreset = vi.fn();
  const safeExecResult = vi.fn();
  const safeExistsSync = vi.fn();
  const safeMkdir = vi.fn();
  const probeToolRuntime = vi.fn();
  const probeServiceRuntime = vi.fn();
  const generateImageLocallyWithApplePlayground = vi.fn();
  const probeAppleImageGeneration = vi.fn();
  const isHostOutput = vi.fn(() => false);
  const recordHostRequest = vi.fn();
  return {
    actualSafeExistsSync: undefined as undefined | ((target: string) => boolean),
    isHostOutput,
    recordHostRequest,
    executeServicePreset,
    safeExecResult,
    safeExistsSync,
    safeMkdir,
    probeToolRuntime,
    probeServiceRuntime,
    generateImageLocallyWithApplePlayground,
    probeAppleImageGeneration,
  };
});

vi.mock('@agent/core/apple-intelligence-bridge', () => ({
  generateImageLocallyWithApplePlayground: mocks.generateImageLocallyWithApplePlayground,
  probeAppleImageGeneration: mocks.probeAppleImageGeneration,
}));

vi.mock('./host-image-handoff.js', () => ({
  isHostImageHandoffOutput: mocks.isHostOutput,
  recordHostImageHandoffRequest: mocks.recordHostRequest,
}));

vi.mock('@agent/core/service/service-engine', () => ({
  executeServicePreset: mocks.executeServicePreset,
}));

vi.mock('@agent/core/tool/tool-runtime-registry', async (load) => ({
  ...(await load<typeof import('@agent/core/tool/tool-runtime-registry')>()),
  probeToolRuntime: mocks.probeToolRuntime,
}));

vi.mock('@agent/core/service/service-runtime-registry', () => ({
  probeServiceRuntime: mocks.probeServiceRuntime,
}));

vi.mock('@agent/core/secure-io', async () => {
  const actual = (await vi.importActual('@agent/core/secure-io')) as any;
  mocks.actualSafeExistsSync = actual.safeExistsSync;
  return {
    ...actual,
    safeWriteFile: vi.fn(),
    safeExecResult: mocks.safeExecResult,
    safeExistsSync: mocks.safeExistsSync,
    safeMkdir: mocks.safeMkdir,
  };
});

const selectionMocks = vi.hoisted(() => ({
  record: vi.fn(),
  pinSeamProviderDecision: vi.fn(),
}));

vi.mock('@agent/core/governance/audit-chain', () => ({
  auditChain: { record: selectionMocks.record },
}));

vi.mock('@agent/core/provider/provider-pins-store', () => ({
  loadSeamProviderPin: () => null,
  pinSeamProviderDecision: selectionMocks.pinSeamProviderDecision,
}));

const globalFetch = global.fetch;

describe('AdaptivePolicyRouter', () => {
  let mockComfyUI: ImageGenerationProvider;
  let mockLocalDiffusion: ImageGenerationProvider;
  let mockLocalFlux: ImageGenerationProvider;
  let mockLlmApi: ImageGenerationProvider;
  let mockCodexHostBridge: ImageGenerationProvider;
  let mockAgyHostBridge: ImageGenerationProvider;
  let mockCursorHostBridge: ImageGenerationProvider;
  let mockHostAgent: ImageGenerationProvider;

  beforeEach(() => {
    mockComfyUI = {
      id: 'comfyui',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    mockLocalDiffusion = {
      id: 'local_diffusion',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    mockLocalFlux = {
      id: 'local_flux',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    mockLlmApi = {
      id: 'llm_api',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    mockCodexHostBridge = {
      id: 'codex_host_bridge',
      isAvailable: vi.fn().mockResolvedValue(false),
      generate: vi.fn(),
    };
    mockAgyHostBridge = {
      id: 'agy_host_bridge',
      isAvailable: vi.fn().mockResolvedValue(false),
      generate: vi.fn(),
    };
    mockCursorHostBridge = {
      id: 'cursor_host_bridge',
      isAvailable: vi.fn().mockResolvedValue(false),
      generate: vi.fn(),
    };
    mockHostAgent = {
      id: 'host_agent',
      isAvailable: vi.fn().mockResolvedValue(false),
      generate: vi.fn(),
    };
  });

  it('selects the preferred provider if it is available', async () => {
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
    ]);
    const provider = await router.selectProvider({
      prompt: 'a cat',
      providerPreference: ['llm_api'],
    });
    expect(provider.id).toBe('llm_api');
  });

  it('routes to local_flux by default in balanced mode', async () => {
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
    ]);
    const provider = await router.selectProvider({
      prompt: 'a cat',
    });
    expect(provider.id).toBe('local_flux');
  });

  it('lets a saved seam default lead the mode chain; explicit wins, ineligible falls back', async () => {
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
    ]);
    // The governed policy and saved defaults are read from disk.
    mocks.safeExistsSync.mockImplementation(mocks.actualSafeExistsSync);
    try {
      vi.stubEnv('KYBERION_SEAM_DEFAULTS', 'image-generation-provider=llm_api');
      expect((await router.selectProvider({ prompt: 'a cat' })).id).toBe('llm_api');
      expect(
        (await router.selectProvider({ prompt: 'a cat', providerPreference: ['comfyui'] })).id
      ).toBe('comfyui');

      vi.mocked(mockLlmApi.isAvailable).mockResolvedValue(false);
      expect((await router.selectProvider({ prompt: 'a cat' })).id).toBe('local_flux');
    } finally {
      vi.unstubAllEnvs();
      mocks.safeExistsSync.mockReset();
    }
  });

  it('routes to Apple Image Playground before local engines when native is available', async () => {
    const apple = {
      id: 'apple_playground',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    const router = new AdaptivePolicyRouter([apple, mockLocalFlux, mockComfyUI]);
    const provider = await router.selectProvider({ prompt: 'a cat' });
    expect(provider.id).toBe('apple_playground');
  });

  it('routes to local_flux first in privacy_first mode', async () => {
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
    ]);
    const provider = await router.selectProvider({
      prompt: 'a cat',
      mode: 'privacy_first',
    });
    expect(provider.id).toBe('local_flux');
  });

  it('prefers the cursor host bridge when it is available', async () => {
    vi.mocked(mockCursorHostBridge.isAvailable).mockResolvedValue(true);
    vi.mocked(mockCodexHostBridge.isAvailable).mockResolvedValue(true);
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
      mockCursorHostBridge,
      mockCodexHostBridge,
      mockAgyHostBridge,
      mockHostAgent,
    ]);

    const provider = await router.selectProvider({
      prompt: 'a cat',
      mode: 'artistic',
    });

    expect(provider.id).toBe('cursor_host_bridge');
  });

  it('prefers the codex host bridge when it is available', async () => {
    vi.mocked(mockCodexHostBridge.isAvailable).mockResolvedValue(true);
    const router = new AdaptivePolicyRouter([
      mockComfyUI,
      mockLocalDiffusion,
      mockLocalFlux,
      mockLlmApi,
      mockCursorHostBridge,
      mockCodexHostBridge,
      mockAgyHostBridge,
      mockHostAgent,
    ]);

    const provider = await router.selectProvider({
      prompt: 'a cat',
      mode: 'artistic',
    });

    expect(provider.id).toBe('codex_host_bridge');
  });

  it('filters out remote providers with zero_retention when mode is local_only', async () => {
    const remoteZeroRetentionProvider: ImageGenerationProvider = {
      id: 'remote_zero_retention',
      costTier: 'paid',
      dataPolicy: 'zero_retention',
      executionLocality: 'remote',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    const localProvider: ImageGenerationProvider = {
      id: 'local_flux',
      costTier: 'self_hosted',
      dataPolicy: 'local_only',
      executionLocality: 'local',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    const router = new AdaptivePolicyRouter([remoteZeroRetentionProvider, localProvider]);
    const candidates = await router.resolveCandidateChain({
      prompt: 'internal schema',
      mode: 'local_only',
      providerPreference: ['remote_zero_retention', 'local_flux'],
    });

    expect(candidates.map((c) => c.id)).not.toContain('remote_zero_retention');
    expect(candidates.map((c) => c.id)).toContain('local_flux');
  });

  it('enforces allowedProviders on preference, mode chain and plan paths', async () => {
    const provider = (id: string, extra: Partial<ImageGenerationProvider> = {}) =>
      ({
        id,
        executionLocality: 'local',
        isAvailable: vi.fn().mockResolvedValue(true),
        generate: vi.fn(),
        ...extra,
      }) as ImageGenerationProvider;
    const router = new AdaptivePolicyRouter([
      provider('cursor_host_bridge', { requiresInteractiveHandoff: true, dataEgress: 'cloud' }),
      provider('apple_playground'),
      provider('local_flux'),
    ]);
    const request = {
      prompt: 'x',
      providerPreference: ['cursor_host_bridge'],
      allowedProviders: ['local_flux'],
    };
    expect((await router.resolveCandidateChain(request)).map((c) => c.id)).toEqual(['local_flux']);
    expect((await router.planProvider(request))?.id).toBe('local_flux');
    expect(await router.listCandidates(request)).toContainEqual({
      id: 'apple_playground',
      eligible: false,
      unmet: ['not in the request allowlist (allowed_providers)'],
    });
  });

  it('filters out training_eligible providers when mode is privacy_first', async () => {
    const freeTrainingProvider: ImageGenerationProvider = {
      id: 'gemini_fast',
      costTier: 'free',
      dataPolicy: 'training_eligible',
      executionLocality: 'remote',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    const paidZeroRetentionProvider: ImageGenerationProvider = {
      id: 'gemini_service',
      costTier: 'paid',
      dataPolicy: 'zero_retention',
      executionLocality: 'remote',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn(),
    };
    const router = new AdaptivePolicyRouter([freeTrainingProvider, paidZeroRetentionProvider]);
    const candidates = await router.resolveCandidateChain({
      prompt: 'sensitive company diagram',
      mode: 'privacy_first',
      providerPreference: ['gemini_fast', 'gemini_service'],
    });

    expect(candidates.map((c) => c.id)).not.toContain('gemini_fast');
    expect(candidates.map((c) => c.id)).toContain('gemini_service');
  });

  it('does not send to a second provider after an external 429 receipt', async () => {
    const rateLimitedProvider: ImageGenerationProvider = {
      id: 'gemini_fast',
      costTier: 'free',
      dataPolicy: 'training_eligible',
      executionLocality: 'remote',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn().mockResolvedValue({
        status: 'failed',
        provider: 'gemini_fast',
        elapsedMs: 50,
        error: 'RESOURCE_EXHAUSTED: Rate limit exceeded (429)',
      }),
    };
    const fallbackProvider: ImageGenerationProvider = {
      id: 'gemini_service',
      costTier: 'paid',
      dataPolicy: 'zero_retention',
      executionLocality: 'remote',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn().mockResolvedValue({
        status: 'succeeded',
        provider: 'gemini_service',
        path: '/tmp/fallback-image.jpg',
        elapsedMs: 80,
      }),
    };

    const router = new AdaptivePolicyRouter([rateLimitedProvider, fallbackProvider]);
    const result = await router.generateWithFallback({
      prompt: 'a cat',
      providerPreference: ['gemini_fast', 'gemini_service'],
    });

    expect(result.status).toBe('failed');
    expect(result.provider).toBe('gemini_fast');
    expect(rateLimitedProvider.generate).toHaveBeenCalledTimes(1);
    expect(fallbackProvider.generate).not.toHaveBeenCalled();
  });

  it('does not change provider after an external exception', async () => {
    const throwingProvider: ImageGenerationProvider = {
      id: 'gemini_fast',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn().mockRejectedValue(new Error('Gemini API 429 Quota Exceeded')),
    };
    const fallbackProvider: ImageGenerationProvider = {
      id: 'local_flux',
      isAvailable: vi.fn().mockResolvedValue(true),
      generate: vi.fn().mockResolvedValue({
        status: 'succeeded',
        provider: 'local_flux',
        path: '/tmp/local-fallback.jpg',
        elapsedMs: 120,
      }),
    };

    const router = new AdaptivePolicyRouter([throwingProvider, fallbackProvider]);
    await expect(
      router.generateWithFallback({
        prompt: 'a dog',
        providerPreference: ['gemini_fast', 'local_flux'],
      })
    ).rejects.toThrow('429');
    expect(fallbackProvider.generate).not.toHaveBeenCalled();
  });

  it('detects rate limit or quota errors properly', () => {
    expect(isRateLimitOrQuotaError(new Error('429 Too Many Requests'))).toBe(true);
    expect(isRateLimitOrQuotaError(new Error('RESOURCE_EXHAUSTED'))).toBe(true);
    expect(isRateLimitOrQuotaError('Rate limit reached')).toBe(true);
    expect(isRateLimitOrQuotaError('Monthly quota exceeded')).toBe(true);
    expect(isRateLimitOrQuotaError(new Error('Invalid prompt content'))).toBe(false);
    expect(isRateLimitOrQuotaError(null)).toBe(false);
  });
});

describe('ComfyUiImageGenerationProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeServiceRuntime.mockResolvedValue({
      available: true,
      reason: 'probe_succeeded',
    });
  });

  it('calls executeServicePreset with correct action and prompt', async () => {
    mocks.executeServicePreset.mockResolvedValue({
      prompt_id: 'mock-prompt-123',
    });

    const provider = new ComfyUiImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'cyberpunk city',
      aspectRatio: '16:9',
      targetPath: 'output.png',
    });

    expect(result.status).toBe('submitted');
    expect(result.provider).toBe('comfyui');
    expect(result.promptId).toBe('mock-prompt-123');
    expect(mocks.executeServicePreset).toHaveBeenCalledWith(
      'media-generation',
      'generate_image',
      expect.objectContaining({
        prompt: 'cyberpunk city',
        aspect_ratio: '16:9',
        target_path: 'output.png',
        workflow: expect.objectContaining({
          '2': expect.objectContaining({
            class_type: 'CLIPTextEncode',
            inputs: expect.objectContaining({ text: 'cyberpunk city' }),
          }),
          '4': expect.objectContaining({
            class_type: 'EmptyLatentImage',
            inputs: expect.objectContaining({ width: 1024, height: 576 }),
          }),
        }),
      })
    );
  });

  it('uses service runtime probe for availability', async () => {
    const provider = new ComfyUiImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
    expect(mocks.probeServiceRuntime).toHaveBeenCalledWith('comfyui', 'trial');
  });
});

describe('GeminiServiceImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('calls the gemini service preset and writes the returned image bytes', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key';
    mocks.executeServicePreset.mockResolvedValue({
      imageBytes: 'bW9jay1nZW1pbmktYnl0ZXM=',
    });

    const provider = new GeminiServiceImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'a glowing fox in a glass city',
      aspectRatio: '16:9',
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('gemini_service');
    expect(mocks.executeServicePreset).toHaveBeenCalledWith(
      'gemini',
      'generate_image',
      expect.objectContaining({
        prompt: 'a glowing fox in a glass city',
        aspect_ratio: '16:9',
      }),
      'secret-guard'
    );
  });

  it('does not advertise Gemini service availability from GOOGLE_API_KEY alone', async () => {
    process.env.GOOGLE_API_KEY = 'mock-google-key';

    const provider = new GeminiServiceImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(false);
  });
});

describe('GeminiFastImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('calls the gemini service generate_image_fast preset and returns succeeded', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key';
    mocks.executeServicePreset.mockResolvedValue({
      imageBytes: 'bW9jay1mYXN0LWJ5dGVz',
    });

    const provider = new GeminiFastImageGenerationProvider();
    expect(provider.costTier).toBe('free');
    expect(provider.dataPolicy).toBe('training_eligible');
    expect(provider.executionLocality).toBe('remote');

    const result = await provider.generate({
      prompt: 'a fast running rabbit',
      aspectRatio: '1:1',
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('gemini_fast');
    expect(mocks.executeServicePreset).toHaveBeenCalledWith(
      'gemini',
      'generate_image_fast',
      expect.objectContaining({
        prompt: 'a fast running rabbit',
        aspect_ratio: '1:1',
      }),
      'secret-guard'
    );
  });

  it('returns failed status if preset throws an error', async () => {
    process.env.GEMINI_API_KEY = 'mock-gemini-key';
    mocks.executeServicePreset.mockRejectedValue(new Error('RESOURCE_EXHAUSTED 429'));

    const provider = new GeminiFastImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'a running rabbit',
    });

    expect(result.status).toBe('failed');
    expect(result.provider).toBe('gemini_fast');
    expect(result.error).toContain('RESOURCE_EXHAUSTED 429');
  });
});

describe('LlmApiImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = globalFetch;
  });

  it('calls Gemini Imagen API when GEMINI_API_KEY is available', async () => {
    process.env.GEMINI_API_KEY = 'mock-imagen-key';
    const mockResponse = {
      generatedImages: [{ image: { imageBytes: 'bW9jay1ieXRlcw==' } }], // Base64 for 'mock-bytes'
    };
    (global.fetch as any).mockResolvedValue({
      ok: true,
      json: async () => mockResponse,
    });

    const provider = new LlmApiImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'futuristic robot',
      aspectRatio: '16:9',
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('gemini_imagen');
    expect(result.path).toContain('generated-');
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('imagen-3.0-generate-002:generateImages'),
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('16:9'),
      })
    );
  });

  it('calls OpenAI DALL-E API when OPENAI_API_KEY is available', async () => {
    process.env.OPENAI_API_KEY = 'mock-dalle-key';
    const mockResponse = {
      data: [{ b64_json: 'bW9jay1ieXRlcw==' }],
    };
    (global.fetch as any).mockResolvedValue({
      ok: true,
      json: async () => mockResponse,
    });

    const provider = new LlmApiImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'magical forest',
      aspectRatio: '16:9',
      providerPreference: ['openai'],
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('dalle_3');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/images/generations',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer mock-dalle-key',
        }),
        body: expect.stringContaining('1792x1024'), // DALL-E 16:9 mapping size
      })
    );
  });

  it('fails closed when an image response has a malformed nested payload', async () => {
    process.env.GEMINI_API_KEY = 'mock-imagen-key';
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ generatedImages: [{ image: { imageBytes: { leaked: true } } }] }),
    } as Response);

    await expect(
      new LlmApiImageGenerationProvider().generate({
        prompt: 'malformed image response',
        providerPreference: ['gemini'],
      })
    ).rejects.toThrow('Gemini Imagen API returned no image bytes');
  });

  it('fails closed when image bytes are not valid base64', async () => {
    process.env.GEMINI_API_KEY = 'mock-imagen-key';
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ generatedImages: [{ image: { imageBytes: 'not-base64!' } }] }),
    } as Response);

    await expect(
      new LlmApiImageGenerationProvider().generate({
        prompt: 'invalid image bytes',
        providerPreference: ['gemini'],
      })
    ).rejects.toThrow('Gemini Imagen API returned no image bytes');
  });

  it('fails closed when the DALL-E response shape or image bytes are malformed', async () => {
    process.env.OPENAI_API_KEY = 'mock-dalle-key';
    for (const payload of [
      [],
      { data: [{ b64_json: 'invalid!' }] },
      { data: [{ b64_json: 'bW9jay1ieXRlcw==', constructor: {} }] },
      { data: ['bW9jay1ieXRlcw=='] },
    ]) {
      vi.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => payload,
      } as Response);

      await expect(
        new LlmApiImageGenerationProvider().generate({
          prompt: 'malformed DALL-E response',
          providerPreference: ['openai'],
        })
      ).rejects.toThrow('OpenAI DALL-E API returned no image bytes');
    }
  });
});

describe('LocalFluxImageGenerationProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.safeExistsSync.mockReturnValue(true);
    mocks.safeExecResult.mockImplementation((command: string, args: string[]) => {
      if (command === 'which' && args[0] === 'uvx') {
        return { stdout: '/Users/famao/.local/bin/uvx\n', stderr: '', status: 0 };
      }
      if (command === 'which' && args[0] === 'uv') {
        return { stdout: '/opt/homebrew/bin/uv\n', stderr: '', status: 0 };
      }
      if (command === 'uvx') {
        return { stdout: '', stderr: '', status: 0 };
      }
      return { stdout: '', stderr: '', status: 1 };
    });
    mocks.probeToolRuntime.mockReturnValue({
      selected_action: 'run_trial',
      selected_backend: {
        kind: 'uvx',
        command: 'uvx',
        args: ['--from', 'mflux', 'mflux-generate'],
      },
      trial_backend: {
        kind: 'uvx',
        command: 'uvx',
        args: ['--from', 'mflux', 'mflux-generate'],
      },
      install_backend: null,
      installed_backend: null,
      installed: false,
      requires_install: false,
      managed_env_path: '/tmp/tool-runtime/mflux',
      state_path: '/tmp/tool-runtime/mflux/state.json',
      available_commands: ['uvx'],
      reason: 'mocked tool runtime',
    });
  });

  it.each(['disabled', 'unsupported'])('does not launch a %s tool', async (selected_action) => {
    mocks.probeToolRuntime.mockReturnValue({
      selected_action,
      selected_backend: null,
      trial_backend: { kind: 'system', command: 'fixture-fallback', args: [] },
    });
    const result = await new LocalFluxImageGenerationProvider().generate({
      prompt: 'Fixture request',
      targetPath: 'active/shared/tmp/local-image.png',
    });
    expect(result).toMatchObject({ status: 'failed', error: `mflux_${selected_action}` });
    expect(mocks.safeExecResult).not.toHaveBeenCalled();
  });

  it('invokes mflux via uvx and writes to the requested target path', async () => {
    const provider = new LocalFluxImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'a ceramic fox on a desk',
      aspectRatio: '16:9',
      targetPath: 'active/shared/exports/local-flux.png',
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('local_flux');
    expect(result.path).toBe('active/shared/exports/local-flux.png');
    expect(mocks.safeExecResult).toHaveBeenCalledWith(
      'uvx',
      expect.arrayContaining([
        '--from',
        'mflux',
        'mflux-generate',
        '--model',
        'schnell',
        '--prompt',
        'a ceramic fox on a desk',
        '--width',
        '1344',
        '--height',
        '768',
        '--output',
        'active/shared/exports/local-flux.png',
      ]),
      expect.objectContaining({
        timeoutMs: expect.any(Number),
        maxOutputMB: 50,
      })
    );
  });
});

describe('ApplePlaygroundImageGenerationProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.safeExistsSync.mockReturnValue(false);
    mocks.probeAppleImageGeneration.mockResolvedValue({ available: true });
    mocks.generateImageLocallyWithApplePlayground.mockResolvedValue({
      path: 'active/shared/exports/native.png',
      style: 'illustration',
    });
  });

  it('probes Image Playground availability independently', async () => {
    const provider = new ApplePlaygroundImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
    expect(mocks.probeAppleImageGeneration).toHaveBeenCalledOnce();
  });

  it('generates a PNG through the native bridge and forwards the style', async () => {
    const provider = new ApplePlaygroundImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'a ceramic fox on a desk',
      targetPath: 'active/shared/exports/native.jpg',
      style: 'illustration',
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      provider: 'apple_playground',
      path: 'active/shared/exports/native.png',
    });
    expect(mocks.generateImageLocallyWithApplePlayground).toHaveBeenCalledWith(
      'a ceramic fox on a desk',
      'active/shared/exports/native.png',
      { style: 'illustration' }
    );
    expect(mocks.safeMkdir).toHaveBeenCalled();
  });
});

describe('AdaptivePolicyRouter with Gemini service', () => {
  it('can resolve gemini_service when explicitly preferred', async () => {
    const router = new AdaptivePolicyRouter([
      {
        id: 'gemini_service',
        isAvailable: vi.fn().mockResolvedValue(true),
        generate: vi.fn(),
      },
      {
        id: 'comfyui',
        isAvailable: vi.fn().mockResolvedValue(true),
        generate: vi.fn(),
      },
      {
        id: 'local_flux',
        isAvailable: vi.fn().mockResolvedValue(true),
        generate: vi.fn(),
      },
      {
        id: 'llm_api',
        isAvailable: vi.fn().mockResolvedValue(true),
        generate: vi.fn(),
      },
    ]);

    const provider = await router.selectProvider({
      prompt: 'a cat',
      providerPreference: ['gemini_service'],
    });

    expect(provider.id).toBe('gemini_service');
  });
});

describe('resolveLocalFluxGenerationPolicy', () => {
  it('uses environment overrides for mflux settings', () => {
    const policy = resolveLocalFluxGenerationPolicy({
      KYBERION_MFLUX_PACKAGE: 'mflux',
      KYBERION_MFLUX_MODEL: 'dev',
      KYBERION_MFLUX_STEPS: '28',
      KYBERION_MFLUX_QUANTIZE: '4',
      KYBERION_MFLUX_TIMEOUT_MS: '120000',
    } as NodeJS.ProcessEnv);

    expect(policy).toEqual({
      packageSpec: 'mflux',
      model: 'dev',
      steps: 28,
      quantize: 4,
      timeoutMs: 120000,
    });
  });
});

describe('HostAgentImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('reports unavailable by default when KYBERION_HOST_AGENT_ACTIVE is not set', async () => {
    const provider = new HostAgentImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(false);
  });

  it('reports available when KYBERION_HOST_AGENT_ACTIVE is true', async () => {
    process.env.KYBERION_HOST_AGENT_ACTIVE = 'true';
    const provider = new HostAgentImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
  });

  it('collects an existing target only when it answers a pending hand-off request', async () => {
    process.env.KYBERION_HOST_AGENT_ACTIVE = 'true';
    mocks.safeExistsSync.mockReturnValue(true);
    mocks.isHostOutput.mockReturnValueOnce(true);

    const provider = new HostAgentImageGenerationProvider();
    const result = await provider.generate({
      prompt: 'test prompt',
      targetPath: 'already-exists.png',
    });

    expect(result.status).toBe('succeeded');
    expect(result.provider).toBe('host_agent');
    expect(result.path).toBe('already-exists.png');
    expect(mocks.isHostOutput).toHaveBeenCalledWith('already-exists.png', 'test prompt');
    expect(mocks.recordHostRequest).not.toHaveBeenCalled();
  });

  it('requests a fresh image when the existing target was not produced for this request', async () => {
    process.env.KYBERION_HOST_AGENT_ACTIVE = 'true';
    mocks.safeExistsSync.mockReturnValue(true);
    mocks.isHostOutput.mockReturnValueOnce(false);

    const provider = new HostAgentImageGenerationProvider();
    await expect(
      provider.generate({ prompt: 'test prompt', targetPath: 'stale.png' })
    ).rejects.toThrow('HOST_AGENT_IMAGE_GENERATION_REQUIRED');
    expect(mocks.recordHostRequest).toHaveBeenCalledWith({
      providerId: 'host_agent',
      targetPath: 'stale.png',
      prompt: 'test prompt',
    });
  });

  it('does not request external generation if the collected output disappears', async () => {
    mocks.isHostOutput.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const provider = governImageProvider(new HostAgentImageGenerationProvider());

    await expect(
      provider.generate({ prompt: 'test prompt', targetPath: 'removed.png' })
    ).rejects.toThrow('HOST_IMAGE_OUTPUT_CHANGED');
    expect(mocks.recordHostRequest).not.toHaveBeenCalled();
  });

  it('writes request metadata and throws exception if file does not exist', async () => {
    process.env.KYBERION_HOST_AGENT_ACTIVE = 'true';
    mocks.safeExistsSync.mockReturnValue(false);

    const provider = new HostAgentImageGenerationProvider();
    await expect(
      provider.generate({
        prompt: 'test prompt',
        targetPath: 'needs-gen.png',
      })
    ).rejects.toThrow('HOST_AGENT_IMAGE_GENERATION_REQUIRED');
  });

  it('rejects an external target path before creating a host bridge request', async () => {
    process.env.KYBERION_HOST_AGENT_ACTIVE = 'true';
    const provider = new HostAgentImageGenerationProvider();

    await expect(
      provider.generate({
        prompt: 'test prompt',
        targetPath: '/tmp/outside-image.png',
      })
    ).rejects.toThrow('[RESOURCE_PATH_SCOPE]');
  });
});

describe('CodexHostBridgeImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    // Harness detection reads the reasoning-provider registry from disk.
    mocks.safeExistsSync.mockImplementation((target: string) =>
      mocks.actualSafeExistsSync!(target)
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('reports available in a codex CLI environment', async () => {
    process.env.CODEX_CLI = '1';
    const provider = new CodexHostBridgeImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
  });

  it('throws a host bridge required error when no request output exists', async () => {
    process.env.CODEX_VERSION = '1.0.0';
    mocks.safeExistsSync.mockReturnValue(false);

    const provider = new CodexHostBridgeImageGenerationProvider();
    await expect(
      provider.generate({
        prompt: 'test prompt',
        targetPath: 'needs-codex-gen.png',
      })
    ).rejects.toThrow('HOST_BRIDGE_IMAGE_GENERATION_REQUIRED');
  });
});

describe('AgyHostBridgeImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    mocks.safeExistsSync.mockImplementation((target: string) =>
      mocks.actualSafeExistsSync!(target)
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('reports available in an agy CLI environment', async () => {
    process.env.AGY_CLI = '1';
    const provider = new AgyHostBridgeImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
  });
});

describe('CursorHostBridgeImageGenerationProvider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CURSOR_CLI;
    delete process.env.CURSOR_AGENT;
    delete process.env.CURSOR_API_KEY;
    delete process.env.KYBERION_CURSOR_CLI_BIN;
    mocks.safeExistsSync.mockImplementation((target: string) =>
      mocks.actualSafeExistsSync!(target)
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('reports available in a Cursor agent environment', async () => {
    process.env.CURSOR_AGENT = '1';
    const provider = new CursorHostBridgeImageGenerationProvider();
    await expect(provider.isAvailable()).resolves.toBe(true);
  });

  it('throws a host bridge required error when no request output exists', async () => {
    process.env.CURSOR_CLI = '1';
    mocks.safeExistsSync.mockReturnValue(false);

    const provider = new CursorHostBridgeImageGenerationProvider();
    await expect(
      provider.generate({
        prompt: 'test prompt',
        targetPath: 'needs-cursor-gen.png',
      })
    ).rejects.toThrow('HOST_BRIDGE_IMAGE_GENERATION_REQUIRED');
  });
});

describe('AdaptivePolicyRouter purpose-driven selection', () => {
  const provider = (
    id: string,
    traits: Partial<ImageGenerationProvider> = {},
    available = true
  ): ImageGenerationProvider => ({
    id,
    ...traits,
    isAvailable: vi.fn().mockResolvedValue(available),
    generate: vi.fn().mockResolvedValue({ status: 'succeeded', provider: id, elapsedMs: 1 }),
  });
  const local: Partial<ImageGenerationProvider> = {
    costTier: 'self_hosted',
    dataPolicy: 'local_only',
    executionLocality: 'local',
  };
  const zeroRetention: Partial<ImageGenerationProvider> = {
    costTier: 'paid',
    dataPolicy: 'zero_retention',
    executionLocality: 'remote',
  };
  const training: Partial<ImageGenerationProvider> = {
    costTier: 'free',
    dataPolicy: 'training_eligible',
    executionLocality: 'remote',
  };
  const hostBridge: Partial<ImageGenerationProvider> = {
    costTier: 'environment',
    dataPolicy: 'zero_retention',
    executionLocality: 'local',
    requiresInteractiveHandoff: true,
  };
  const build = (overrides: Record<string, boolean> = {}) =>
    new AdaptivePolicyRouter([
      provider('comfyui', local, overrides.comfyui ?? true),
      provider('gemini_fast', training, overrides.gemini_fast ?? true),
      provider('gemini_service', zeroRetention, overrides.gemini_service ?? true),
      provider('local_flux', local, overrides.local_flux ?? true),
      provider('apple_playground', local, overrides.apple_playground ?? true),
      provider('cursor_host_bridge', hostBridge, overrides.cursor_host_bridge ?? true),
    ]);
  const ids = (chain: ImageGenerationProvider[]) => chain.map((p) => p.id);

  beforeEach(async () => {
    vi.stubEnv('MISSION_ID', '');
    // The governed policy is read from disk; other suites stub safeExistsSync.
    const actual =
      await vi.importActual<typeof import('@agent/core/secure-io')>('@agent/core/secure-io');
    mocks.safeExistsSync.mockReset().mockImplementation(actual.safeExistsSync);
    selectionMocks.record.mockClear();
    selectionMocks.pinSeamProviderDecision.mockClear();
  });
  afterEach(() => {
    mocks.safeExistsSync.mockReset();
    vi.unstubAllEnvs();
  });

  it('orders the whole chain by the purpose ranking and records the decision', async () => {
    expect(ids(await build().resolveCandidateChain({ prompt: 'x', purpose: 'speed' }))).toEqual([
      'gemini_fast',
      'gemini_service',
      'apple_playground',
      'comfyui',
      'local_flux',
    ]);
    expect(ids(await build().resolveCandidateChain({ prompt: 'x', purpose: 'quality' }))[0]).toBe(
      'gemini_service'
    );
    expect(
      ids(await build().resolveCandidateChain({ prompt: 'x', purpose: 'privacy' })).slice(0, 2)
    ).toEqual(['comfyui', 'local_flux']);
    expect(selectionMocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'provider_selection' })
    );
    expect(selectionMocks.pinSeamProviderDecision).not.toHaveBeenCalled();
  });

  it('keeps the mode hard filters and availability as eligibility', async () => {
    const chain = await build({ gemini_service: false }).resolveCandidateChain({
      prompt: 'x',
      purpose: 'speed',
      mode: 'local_only',
    });
    expect(ids(chain)).toEqual(['apple_playground', 'comfyui', 'local_flux']);
    const decision = selectionMocks.record.mock.calls.at(-1)?.[0]?.metadata;
    expect(decision.excluded).toEqual(
      expect.arrayContaining([
        { id: 'gemini_fast', unmet: ['mode local_only excludes training_eligible data policy'] },
        { id: 'gemini_service', unmet: ['mode local_only excludes remote execution'] },
      ])
    );
  });

  it('excludes interactive host bridges unless hand-off is explicitly allowed', async () => {
    const unattended = await build().resolveCandidateChain({ prompt: 'x', purpose: 'quality' });
    expect(ids(unattended)).not.toContain('cursor_host_bridge');
    const excluded = selectionMocks.record.mock.calls.at(-1)?.[0]?.metadata.excluded;
    expect(excluded).toContainEqual({
      id: 'cursor_host_bridge',
      unmet: ['interactive host hand-off not allowed (allow_host_handoff)'],
    });

    const handoff = await build().resolveCandidateChain({
      prompt: 'x',
      purpose: 'quality',
      allowHostHandoff: true,
    });
    expect(ids(handoff)).toContain('cursor_host_bridge');
  });

  it('lets an explicit provider preference win over the purpose', async () => {
    const chain = await build().resolveCandidateChain({
      prompt: 'x',
      purpose: 'speed',
      providerPreference: ['local_flux'],
    });
    expect(ids(chain)[0]).toBe('local_flux');
    expect(selectionMocks.record).not.toHaveBeenCalled();
  });

  it('leaves the chain unchanged when no purpose is given', async () => {
    const chain = await build().resolveCandidateChain({ prompt: 'x' });
    expect(ids(chain)[0]).toBe('cursor_host_bridge');
    expect(selectionMocks.record).not.toHaveBeenCalled();
  });

  it('throws on an unknown purpose naming the known ones', async () => {
    await expect(build().resolveCandidateChain({ prompt: 'x', purpose: 'vibes' })).rejects.toThrow(
      /unknown purpose 'vibes'.*known: cost, privacy, quality, speed/
    );
  });

  it('throws when no provider is eligible for the purpose', async () => {
    const router = new AdaptivePolicyRouter([provider('gemini_fast', training)]);
    await expect(
      router.resolveCandidateChain({ prompt: 'x', purpose: 'speed', mode: 'privacy_first' })
    ).rejects.toThrow(/no provider can run this task/);
  });

  describe('operator rules without a purpose', () => {
    const rulesDir = path.join(
      pathResolver.sharedTmp('image-generation-rules-test'),
      String(process.pid)
    );
    const rulesFile = path.join(rulesDir, 'rules.json');
    const writeRules = async (rules: Array<Record<string, unknown>>) => {
      const actual =
        await vi.importActual<typeof import('@agent/core/secure-io')>('@agent/core/secure-io');
      actual.safeMkdir(rulesDir, { recursive: true });
      actual.safeWriteFile(
        rulesFile,
        JSON.stringify({
          version: '1.0.0',
          rules: rules.map((rule) => ({
            seam: 'image-generation-provider',
            set_by: 'test',
            set_at: '2026-09-22T00:00:00.000Z',
            ...rule,
          })),
        })
      );
    };
    beforeEach(() => vi.stubEnv('KYBERION_SEAM_SELECTION_RULES_PATH', rulesFile));
    afterEach(async () => {
      const actual =
        await vi.importActual<typeof import('@agent/core/secure-io')>('@agent/core/secure-io');
      actual.safeRmSync(rulesDir, { recursive: true, force: true });
    });

    it('lets a matching rule lead the mode chain and records it under the default key', async () => {
      await writeRules([
        { rule_id: 'fast-local', when: { context: { mode: 'fast' } }, prefer: ['local_flux'] },
      ]);
      const chain = await build().resolveCandidateChain({ prompt: 'x', mode: 'fast' });
      expect(ids(chain)).toEqual([
        'local_flux',
        'gemini_fast',
        'gemini_service',
        'apple_playground',
        'comfyui',
        'cursor_host_bridge',
      ]);
      const decision = selectionMocks.record.mock.calls.at(-1)?.[0]?.metadata;
      expect(decision).toEqual(
        expect.objectContaining({
          strategy: 'rule',
          rule_id: 'fast-local',
          decision_key: 'default',
          context: { mode: 'fast' },
        })
      );
    });

    it('keeps the mode chain and records nothing when no rule matches', async () => {
      await writeRules([
        { rule_id: 'quality-only', when: { purpose: 'quality' }, prefer: ['comfyui'] },
      ]);
      const chain = await build().resolveCandidateChain({ prompt: 'x' });
      expect(ids(chain)[0]).toBe('cursor_host_bridge');
      expect(selectionMocks.record).not.toHaveBeenCalled();
    });

    it('keeps the mode chain when the matching rule prefers only ineligible providers', async () => {
      await writeRules([{ rule_id: 'native-only', when: {}, prefer: ['windows_native'] }]);
      const chain = await build().resolveCandidateChain({ prompt: 'x' });
      expect(ids(chain)[0]).toBe('cursor_host_bridge');
      expect(selectionMocks.record).not.toHaveBeenCalled();
    });

    it('does not let an operator rule bypass the interactive hand-off gate', async () => {
      await writeRules([{ rule_id: 'host-only', when: {}, prefer: ['cursor_host_bridge'] }]);

      const unattended = await build().resolveCandidateChain({
        prompt: 'x',
        mode: 'local_only',
      });
      expect(ids(unattended)).not.toContain('cursor_host_bridge');

      const handoff = await build().resolveCandidateChain({
        prompt: 'x',
        mode: 'local_only',
        allowHostHandoff: true,
      });
      expect(ids(handoff)[0]).toBe('cursor_host_bridge');
    });

    it('lets an explicit provider preference win over a rule', async () => {
      await writeRules([{ rule_id: 'always-flux', when: {}, prefer: ['local_flux'] }]);
      const chain = await build().resolveCandidateChain({
        prompt: 'x',
        providerPreference: ['comfyui'],
      });
      expect(ids(chain)[0]).toBe('comfyui');
      expect(selectionMocks.record).not.toHaveBeenCalled();
    });

    it('passes request context to rules on the purpose path', async () => {
      await writeRules([
        {
          rule_id: 'square-speed',
          when: { purpose: 'speed', context: { aspect_ratio: '1:1' } },
          prefer: ['comfyui'],
        },
      ]);
      const square = await build().resolveCandidateChain({
        prompt: 'x',
        purpose: 'speed',
        aspectRatio: '1:1',
      });
      expect(ids(square)[0]).toBe('comfyui');
      const wide = await build().resolveCandidateChain({
        prompt: 'x',
        purpose: 'speed',
        aspectRatio: '16:9',
      });
      expect(ids(wide)[0]).toBe('gemini_fast');
    });
  });

  it('keeps ranked selection without executing fallback candidates', async () => {
    const router = build();
    const [first, second] = await router.resolveCandidateChain({ prompt: 'x', purpose: 'speed' });
    const result = await router.generateWithFallback({ prompt: 'x', purpose: 'speed' });
    expect(result.provider).toBe(first.id);
    expect(second.id).not.toBe(first.id);
  });
});
