import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  pathResolver,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '../index.js';

const { resolveActiveProfileRootMock } = vi.hoisted(() => ({
  resolveActiveProfileRootMock: vi.fn(),
}));

vi.mock('../authn/profile-root.js', () => ({
  resolveActiveProfileRoot: resolveActiveProfileRootMock,
}));

import {
  resolveReasoningRoute,
  resolveReasoningRouteCandidates,
  reasoningRoleInheritsDefault,
  resolveSamplingParams,
  normalizeReasoningRole,
  resolveStepReasoningRoute,
  isReasoningRole,
  _resetReasoningRoutePolicyCacheForTests,
} from './reasoning-route-resolver.js';

const TEST_PROFILE_ROOT = pathResolver.sharedTmp('reasoning-route-profile');

describe('reasoning-route-resolver', () => {
  beforeEach(() => {
    resolveActiveProfileRootMock.mockReturnValue(TEST_PROFILE_ROOT);
  });

  afterEach(() => {
    _resetReasoningRoutePolicyCacheForTests();
    try {
      safeRmSync(TEST_PROFILE_ROOT, { recursive: true, force: true });
    } catch {
      // The fixture may not have been created.
    }
  });

  it('inherits default auxiliary routes until a named or scoped route is configured', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        stub: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: {
        main: { mode: 'stub', model: 'main' },
        aux: { mode: 'stub', model: 'compact', timeout_ms: 1234 },
      },
      roles: {
        default: { candidates: ['main'] },
        context_compaction: { candidates: ['main'], inherit_default: true },
        background_review: { candidates: ['main'], inherit_default: true },
      },
      tenant_overrides: { acme: { roles: { context_compaction: { candidates: ['aux'] } } } },
      fallback: {
        max_attempts: 2,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };
    for (const role of ['context_compaction', 'background_review']) {
      const input = { role, policy, env: {}, userConfig: {} };
      expect(reasoningRoleInheritsDefault(input)).toBe(true);
      expect(resolveReasoningRoute(input)).toMatchObject({ role: 'default', model: 'main' });
      expect(resolveReasoningRouteCandidates(input)).toHaveLength(1);
      expect(
        resolveReasoningRoute({ ...input, userConfig: { roles: { [role]: { profile: 'aux' } } } })
      ).toMatchObject({ role, model: 'compact', limits: { timeoutMs: 1234 } });
    }
    const scoped = {
      role: 'context_compaction',
      policy,
      env: {},
      userConfig: {},
      scope: { tenant_slug: 'acme' },
    };
    expect(reasoningRoleInheritsDefault(scoped)).toBe(false);
    expect(resolveReasoningRoute(scoped)).toMatchObject({
      model: 'compact',
      limits: { timeoutMs: 1234 },
    });
  });

  it('routes runtime environment reads through the governed accessor', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('libs/core/reasoning/reasoning-route-resolver.ts'), {
        encoding: 'utf8',
      })
    );
    expect(source).not.toMatch(/env\.KYBERION_/u);
    expect(source).toContain('getRegisteredEnvText');
  });

  it('ignores an operator selection that is reached through a symlink', () => {
    const onboarding = path.join(TEST_PROFILE_ROOT, 'onboarding');
    const outside = path.join(TEST_PROFILE_ROOT, 'outside');
    const selection = path.join(onboarding, 'llm-selection.json');
    const policy = {
      version: 'test',
      runtime_adapters: {
        selected: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
        fallback: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: {
        selected: { mode: 'selected' },
        fallback: { mode: 'fallback' },
      },
      roles: { default: { candidates: ['fallback'] } },
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };

    safeMkdir(onboarding, { recursive: true });
    safeMkdir(outside, { recursive: true });
    safeWriteFile(
      path.join(outside, 'llm-selection.json'),
      JSON.stringify({ provider: 'selected' })
    );
    safeSymlinkSync(path.join(outside, 'llm-selection.json'), selection);

    const route = resolveReasoningRoute({ role: 'default', policy, env: {} });
    expect(route.profileRef).toBe('fallback');
  });

  it('resolves role, profile, model and provenance deterministically', () => {
    const route = resolveReasoningRoute({ role: 'code-architect', env: {} });
    expect(route.role).toBe('code_architect');
    expect(route.profileRef).toBe('code-architect-claude');
    expect(route.mode).toBe('anthropic');
    expect(route.provenance).toEqual(
      expect.arrayContaining([{ source: 'policy', field: 'roles.code_architect' }])
    );
  });

  it('accepts explicit role bindings without allowing arbitrary roles', () => {
    const route = resolveReasoningRoute({
      role: 'subagent',
      env: { KYBERION_REASONING_ROLE_SUBAGENT: 'ollama:Agents-A1-4B' },
    });
    expect(route.mode).toBe('ollama');
    expect(route.model).toBe('Agents-A1-4B');
    expect(() => normalizeReasoningRole('unknown-role')).toThrow(/Allowed roles/);
  });

  it('normalizes an unprefixed Gemini model env value through the approved model registry', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'gemini-api-default',
      env: {
        GEMINI_API_KEY: 'test-gemini-key',
        KYBERION_GEMINI_MODEL: 'gemini-flash-latest',
      },
    });
    expect(route.mode).toBe('gemini-api');
    expect(route.model).toBe('gemini:gemini-flash-latest');
    expect(route.capabilities).toEqual(expect.arrayContaining(['tools', 'vision', 'streaming']));
  });

  it('normalizes the OpenCode provider/model wire form through the model registry', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'opencode-cli-default',
      env: { KYBERION_OPENCODE_CLI_MODEL: 'opencode/glm-5.3-flash-free' },
    });
    expect(route.mode).toBe('opencode-cli');
    expect(route.model).toBe('opencode:glm-5.3-flash-free');
  });

  it('resolves the grok-api default profile against the approved xAI model', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'grok-api-default',
      env: { XAI_API_KEY: 'xai-test-key' },
    });
    expect(route.mode).toBe('grok-api');
    expect(route.model).toBe('xai:grok-4.7');
    expect(route.capabilities).toEqual(expect.arrayContaining(['tools', 'vision']));
  });

  it('resolves an explicitly requested Anthropic runtime outside the default role candidates', () => {
    const env = { ANTHROPIC_API_KEY: 'test-anthropic-key' };
    expect(
      resolveReasoningRoute({ role: 'default', requestedMode: 'anthropic', env })
    ).toMatchObject({ profileRef: 'anthropic-default', mode: 'anthropic' });
    expect(() =>
      resolveReasoningRoute({
        role: 'default',
        requestedMode: 'anthropic',
        requestedProfile: 'default-codex',
        env,
      })
    ).toThrow(/no eligible profile uses runtime 'anthropic'/);
    expect(() =>
      resolveReasoningRoute({
        role: 'default',
        requestedMode: 'anthropic',
        userConfig: { roles: { default: { candidates: ['default-codex'] } } },
        env,
      })
    ).toThrow(/no eligible profile uses runtime 'anthropic'/);
  });

  it('pins Claude default profiles and honors Anthropic model overrides', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'anthropic-default',
      env: { ANTHROPIC_API_KEY: 'test-anthropic-key' },
    });
    expect(route.model).toBe('anthropic:claude-opus-5-5');

    const overridden = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'anthropic-default',
      env: {
        ANTHROPIC_API_KEY: 'test-anthropic-key',
        KYBERION_ANTHROPIC_MODEL: 'claude-opus-4-8',
      },
    });
    expect(overridden.model).toBe('anthropic:claude-opus-4-8');
  });

  it('resolves graded thinking levels and constrained sampling at route selection', () => {
    const route = resolveReasoningRoute({
      requestedProfile: 'claude-cli-default',
      thinkingLevel: 'high',
      constrainedSampling: {
        jsonSchema: { type: 'object' },
        strict: 'prefer',
      },
      env: {},
    });
    expect(route.thinkingLevel).toEqual({ requested: 'high', wireValue: 'high' });
    expect(route.constrainedSampling.mode).toBe('fallback');
  });

  it('rejects a required constrained feature or hidden thinking level before execution', () => {
    expect(() =>
      resolveReasoningRoute({
        requestedProfile: 'claude-cli-default',
        constrainedSampling: {
          jsonSchema: { type: 'object' },
          strict: 'require',
        },
        env: {},
      })
    ).toThrow(/No usable reasoning route/);
    expect(() =>
      resolveReasoningRoute({ requestedProfile: 'ollama-default', thinkingLevel: 'high', env: {} })
    ).toThrow(/No usable reasoning route/);
  });

  it('does not let a Grok CLI model override the Grok API route', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'grok-api-default',
      env: {
        XAI_API_KEY: 'xai-test-key',
        KYBERION_GROK_CLI_MODEL: 'grok-4.5-build',
      },
    });
    expect(route.mode).toBe('grok-api');
    expect(route.model).toBe('xai:grok-4.7');
  });

  it('accepts the registered Grok Build model alias for the CLI route', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'grok-cli-default',
      env: { KYBERION_GROK_CLI_MODEL: 'grok-4.5-build' },
    });
    expect(route.mode).toBe('grok-cli');
    expect(route.model).toBe('xai:grok-4.5-build');
  });

  it('resolves agy-neon and gemini-api-neon profiles to gemini:gemini-4-neon', () => {
    const agyRoute = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'agy-neon',
      env: {},
    });
    expect(agyRoute.mode).toBe('agy-cli');
    expect(agyRoute.model).toBe('gemini:gemini-4-neon');

    const geminiApiRoute = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'gemini-api-neon',
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(geminiApiRoute.mode).toBe('gemini-api');
    expect(geminiApiRoute.model).toBe('gemini:gemini-4-neon');
  });

  it('rejects parameters unsupported by an adapter', () => {
    expect(() =>
      resolveSamplingParams({ mode: 'codex-cli', sampling: { temperature: 0.2 } })
    ).toThrow(/Unsupported parameters/);
  });

  it('rejects legacy sampling parameters for the current Gemini API route', () => {
    expect(() =>
      resolveSamplingParams({ mode: 'gemini-api', sampling: { temperature: 0.2 } })
    ).toThrow(/Unsupported parameters/);
  });

  it('does not silently pass through an unsafe translation policy', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        test: { adapter: 'test', capabilities: ['text'], supported_parameters: [] },
      },
      profiles: { test: { mode: 'test' } },
      roles: { default: { candidates: ['test'] } },
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'translate' as const,
      },
    };
    expect(() =>
      resolveSamplingParams({ mode: 'test', sampling: { temperature: 0.2 }, policy })
    ).toThrow(/no safe translation/);
  });

  it('accepts dynamic policy roles and profile-prefixed bindings', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        test: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: { test: { mode: 'test', model: 'local-model' } },
      roles: { reviewer: { candidates: ['test'] } },
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };
    const route = resolveReasoningRoute({
      role: 'reviewer',
      requestedProfile: 'profile:test',
      env: {},
      policy,
    });
    expect(route.role).toBe('reviewer');
    expect(route.profileRef).toBe('test');
  });

  it('does not let an incapable first candidate hide the next valid candidate', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requiredCapabilities: ['structured_output'],
      env: {},
    });
    expect(route.profileRef).toBe('default-codex');
    expect(route.rejectedCandidates).toEqual([]);
  });

  it('uses the backend capability profile as the transport authority', () => {
    const route = resolveReasoningRoute({
      role: 'default',
      requestedProfile: 'ollama-default',
      env: {},
    });
    expect(route.capabilities).toContain('structured_output');
    expect(route.backendProfile?.transport).toBe('local-server');
    expect(route.provenance).toContainEqual({
      source: 'backend-profile',
      field: 'ollama.capabilities',
    });
  });

  it('rejects a built-in backend when a route requires a capability it declares absent', () => {
    expect(() =>
      resolveReasoningRoute({
        role: 'reviewer',
        requiredCapabilities: ['vision'],
        env: {},
        policy: {
          version: 'test',
          runtime_adapters: {
            ollama: {
              adapter: 'test',
              model_policy: 'local-unregistered',
              capabilities: ['text', 'vision'],
              supported_parameters: [],
            },
          },
          profiles: { local: { mode: 'ollama', capabilities: ['text', 'vision'] } },
          roles: { reviewer: { candidates: ['local'] } },
          fallback: {
            max_attempts: 1,
            max_in_place_retries: 0,
            on_unsupported_parameter: 'reject',
          },
        },
      })
    ).toThrow(/missing capabilities: vision/);
  });

  it('applies canonical capability bounds to route declarations before serving', () => {
    expect(() =>
      resolveReasoningRoute({
        role: 'reviewer',
        requiredCapabilities: ['streaming'],
        env: {},
        policy: {
          version: 'test',
          runtime_adapters: {
            stub: {
              adapter: 'test',
              model_policy: 'local-unregistered',
              capabilities: ['text', 'structured_output', 'streaming'],
              supported_parameters: [],
            },
          },
          profiles: {
            'declared-streaming': {
              mode: 'stub',
              capabilities: ['text', 'structured_output', 'streaming'],
            },
          },
          roles: { reviewer: { candidates: ['declared-streaming'] } },
          fallback: {
            max_attempts: 1,
            max_in_place_retries: 0,
            on_unsupported_parameter: 'reject',
          },
        },
      })
    ).toThrow(/missing capabilities: streaming/);
  });

  it('resolves step routing by tag and records the winning layer', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        stub: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: {
        cheap: { mode: 'stub', model: 'cheap' },
        deep: { mode: 'stub', model: 'deep' },
      },
      roles: { default: { candidates: ['cheap'] } },
      routing: { tags: { judge: { profile: 'deep', permission_mode: 'readonly' as const } } },
      permission_floor: 'readonly' as const,
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };
    const route = resolveStepReasoningRoute({
      stepId: 'classify',
      tags: ['judge'],
      policy,
      env: {},
    });
    expect(route.profile).toBe('deep');
    expect(route.source).toBe('routing.tag');
    expect(route.provenance).toContain('routing.tags.judge');
  });

  it('promotes only after the declared failure threshold and enforces the permission floor', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        stub: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: { base: { mode: 'stub' }, promoted: { mode: 'stub', model: 'promoted' } },
      roles: { default: { candidates: ['base'] } },
      permission_floor: 'edit' as const,
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };
    const step = {
      permission_mode: 'edit' as const,
      promotion: [{ after_failures: 2, profile: 'promoted', permission_mode: 'edit' as const }],
    };
    expect(
      resolveStepReasoningRoute({ stepId: 'x', step, failures: 1, policy, env: {} }).profile
    ).toBe('base');
    expect(
      resolveStepReasoningRoute({ stepId: 'x', step, failures: 2, policy, env: {} }).profile
    ).toBe('promoted');
    expect(() =>
      resolveStepReasoningRoute({
        stepId: 'x',
        step: { profile: 'base', permission_mode: 'readonly' },
        policy,
        env: {},
      })
    ).toThrow(/PERMISSION_FLOOR/);
  });

  it('never treats an authority persona or the unknown sentinel as a reasoning role', () => {
    const policy = {
      version: 'test',
      runtime_adapters: {
        stub: {
          adapter: 'test',
          model_policy: 'local-unregistered' as const,
          capabilities: ['text'],
          supported_parameters: [],
        },
      },
      profiles: {
        cheap: { mode: 'stub', model: 'cheap' },
        deep: { mode: 'stub', model: 'deep' },
      },
      roles: {
        default: { candidates: ['cheap'] },
        ecosystem_architect: { candidates: ['deep'] },
      },
      permission_floor: 'readonly' as const,
      fallback: {
        max_attempts: 1,
        max_in_place_retries: 0,
        on_unsupported_parameter: 'reject' as const,
      },
    };
    expect(isReasoningRole('ecosystem_architect', policy)).toBe(true);
    expect(isReasoningRole('worker', policy)).toBe(false);
    expect(isReasoningRole('unknown', policy)).toBe(false);
    expect(isReasoningRole(undefined, policy)).toBe(false);

    // An authority persona that is not a reasoning role must fall back to the
    // default route instead of failing the step (previously it threw
    // `Unknown reasoning role "worker"`).
    expect(
      resolveStepReasoningRoute({ stepId: 's', persona: 'worker', policy, env: {} }).profile
    ).toBe('cheap');
    // The unresolved-identity sentinel must not be used as a role either.
    expect(
      resolveStepReasoningRoute({ stepId: 's', persona: 'unknown', policy, env: {} }).profile
    ).toBe('cheap');
    // A persona that *is* a declared reasoning role still selects its candidates.
    expect(
      resolveStepReasoningRoute({ stepId: 's', persona: 'ecosystem_architect', policy, env: {} })
        .profile
    ).toBe('deep');
  });
});
