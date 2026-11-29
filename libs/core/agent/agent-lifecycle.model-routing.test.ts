import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentLifecycle,
  resolveAgentLifecycleModelId,
  type SpawnOptions,
} from './agent-lifecycle.js';
import { agentRegistry, resolveAgentTrustScore } from './agent-registry.js';
import { trustEngine } from '../governance/trust-engine.js';
import { ACPMediator } from '../mesh/acp-mediator.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeReadFile, safeRmSync } from '../secure-io.js';
import { getAgentIdentity, resetAgentIdentityServiceForTests } from './agent-identity.js';
import { runtimeSupervisor } from '../tool/runtime-supervisor.js';
import * as providerDiscovery from '../provider/provider-discovery.js';
import * as providerResolution from './agent-provider-resolution.js';
import * as execAdapterBridge from './agent-exec-adapter-bridge.js';
import * as taskTools from '../workforce/task-tool-runtime.js';

describe('agent-lifecycle model routing', () => {
  it('routes task model routing environment reads through the governed accessor', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('libs/core/agent/agent-lifecycle.ts'), {
        encoding: 'utf8',
      })
    );
    expect(source).not.toMatch(/env\.KYBERION_/u);
    expect(source).toContain('getRegisteredEnvText');
  });

  it('does not enter explicit selection parsing for absent legacy metadata', () => {
    const parse = vi
      .spyOn(providerResolution, 'parseAgentRequestedSelection')
      .mockImplementation(() => {
        throw new Error('Legacy requests must not invoke the explicit selection parser');
      });
    try {
      expect(resolveAgentLifecycleModelId({ modelId: 'legacy-model' }, {})).toBe('legacy-model');
      expect(
        resolveAgentLifecycleModelId({ modelId: 'legacy-model', runtimeMetadata: {} }, {})
      ).toBe('legacy-model');
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it.each([null, 'fixed', {}, { mode: 'invalid' }])(
    'rejects explicitly malformed selection metadata %j',
    (requested_selection) => {
      expect(() =>
        resolveAgentLifecycleModelId(
          {
            modelId: 'legacy-model',
            runtimeMetadata: { requested_selection },
          },
          {}
        )
      ).toThrow(/AGENT_SELECTION_INVALID/);
    }
  );

  it('keeps the manifest model in advisory mode', () => {
    expect(
      resolveAgentLifecycleModelId(
        {
          modelId: 'openai:gpt-5.4-mini',
          runtimeMetadata: {
            task_model_hint: {
              tier: 'large',
              effort: 'high',
              model_id: 'openai:gpt-5.5',
              route_reason: 'test',
            },
          },
        },
        {
          KYBERION_TASK_MODEL_ROUTING: 'advisory',
        }
      )
    ).toBe('openai:gpt-5.4-mini');
  });

  it('prefers the task hint when routing is enforced', () => {
    expect(
      resolveAgentLifecycleModelId(
        {
          modelId: 'openai:gpt-5.4-mini',
          runtimeMetadata: {
            task_model_hint: {
              tier: 'large',
              effort: 'high',
              model_id: 'openai:gpt-5.5',
              route_reason: 'test',
            },
          },
        },
        {
          KYBERION_TASK_MODEL_ROUTING: 'enforce',
        }
      )
    ).toBe('openai:gpt-5.5');
  });

  it('rejects enforced task model replacement of an explicit fixed model', () => {
    expect(() =>
      resolveAgentLifecycleModelId(
        {
          modelId: 'exact',
          runtimeMetadata: {
            requested_selection: { mode: 'fixed', model_id: 'exact' },
            task_model_hint: {
              tier: 'large',
              effort: 'high',
              model_id: 'other',
              route_reason: 'test',
            },
          },
        },
        { KYBERION_TASK_MODEL_ROUTING: 'enforce' }
      )
    ).toThrow(/AGENT_SELECTION_ROUTING_CONFLICT/);
  });

  it('preserves fixed models in advisory mode and accepts matching enforced hints', () => {
    const options = {
      modelId: 'other',
      runtimeMetadata: {
        requested_selection: { mode: 'fixed', model_id: 'exact' },
        task_model_hint: { tier: 'large', effort: 'high', model_id: 'exact', route_reason: 'test' },
      },
    };
    expect(resolveAgentLifecycleModelId(options, { KYBERION_TASK_MODEL_ROUTING: 'advisory' })).toBe(
      'exact'
    );
    expect(resolveAgentLifecycleModelId(options, { KYBERION_TASK_MODEL_ROUTING: 'enforce' })).toBe(
      'exact'
    );
    const equivalent = {
      runtimeMetadata: {
        requested_selection: { mode: 'fixed', model_id: 'gpt-5.6-luna' },
        task_model_hint: {
          tier: 'small',
          effort: 'low',
          model_id: 'openai:gpt-5.6-luna',
          route_reason: 'governed',
        },
      },
    };
    expect(
      resolveAgentLifecycleModelId(equivalent, { KYBERION_TASK_MODEL_ROUTING: 'enforce' })
    ).toBe('gpt-5.6-luna');
  });

  it('uses the trust engine score instead of a fixed bootstrap value', () => {
    const agentId = `agent-${Date.now()}-trust`;
    trustEngine.initialize(agentId, 742);

    expect(resolveAgentTrustScore(agentId)).toBe(742);
    expect(resolveAgentTrustScore(`${agentId}-missing`)).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// NI-01: spawn/shutdown wiring against the durable AgentIdentity ledger.
// Hermetic: the identity journal is repointed at a per-test tmp path and the
// ACP mediator is fully mocked (no process is ever spawned).
// ---------------------------------------------------------------------------

describe('agent-lifecycle NI-01 identity wiring', () => {
  const TMP_DIR = `active/shared/tmp/agent-lifecycle-ni01-${process.pid}`;
  let counter = 0;
  let previousMissionRole: string | undefined;

  beforeEach(() => {
    counter += 1;
    resetAgentIdentityServiceForTests(`${TMP_DIR}/agent-identities-${counter}.jsonl`);
    previousMissionRole = process.env.MISSION_ROLE;
    process.env.MISSION_ROLE = 'mission_controller';
    vi.spyOn(ACPMediator.prototype, 'boot').mockResolvedValue();
    vi.spyOn(ACPMediator.prototype, 'shutdown').mockResolvedValue();
  });

  afterEach(() => {
    if (previousMissionRole === undefined) delete process.env.MISSION_ROLE;
    else process.env.MISSION_ROLE = previousMissionRole;
    vi.restoreAllMocks();
    resetAgentIdentityServiceForTests();
  });

  afterAll(() => {
    const dir = pathResolver.rootResolve(TMP_DIR);
    if (safeExistsSync(dir)) safeRmSync(dir, { recursive: true, force: true });
  });

  it.each(['task', 'tier', 'owner', 'lease', 'profile'] as const)(
    'rejects a concurrent %s binding change while preserving same-contract boot reuse',
    async (changed) => {
      const agentId = `pending-binding-${changed}`;
      let releaseBoot: () => void = () => {};
      const bootGate = new Promise<void>((resolve) => {
        releaseBoot = resolve;
      });
      const boot = vi.fn(() => bootGate);
      const scope = {
        tier: 'public' as const,
        mission_id: 'MSN-PENDING-BINDING',
        task_id: 'task-a',
      };
      const runtime = {
        binding: {
          scope,
          missionId: scope.mission_id,
          taskId: scope.task_id,
          capabilityProfile: 'explorer',
          externalEgress: 'allow',
        },
        assertCurrent: vi.fn(),
        assertComplete: vi.fn(),
      } as unknown as taskTools.TaskToolRuntime;
      vi.spyOn(taskTools, 'createRuntimeForTask').mockReturnValue(runtime);
      const ask = vi.fn(async () => ({ text: 'original task result', stopReason: 'completed' }));
      const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
        boot,
        ask,
        shutdown: vi.fn(async () => {}),
      });
      const base: SpawnOptions = {
        agentId,
        provider: 'codex',
        modelId: 'fixture',
        missionId: scope.mission_id,
        scope,
        runtimeOwnerId: 'owner-a',
        runtimeOwnerType: 'workitem',
        runtimeMetadata: {
          skip_provider_resolution: true,
          work_item_id: 'work-a',
          lease_id: 'lease-a',
          capability_profile: 'explorer',
          team_role: 'explorer',
        },
      };
      const other: SpawnOptions = { ...base, runtimeMetadata: { ...base.runtimeMetadata } };
      if (changed === 'task') {
        other.scope = { ...scope, task_id: 'task-b' };
        other.runtimeMetadata!.work_item_id = 'work-b';
      }
      if (changed === 'tier')
        other.scope = { ...scope, tier: 'confidential', tenant_slug: 'tenant-b' };
      if (changed === 'owner') other.runtimeOwnerId = 'owner-b';
      if (changed === 'lease') other.runtimeMetadata!.lease_id = 'lease-b';
      if (changed === 'profile') other.runtimeMetadata!.capability_profile = 'implementer';
      const first = agentLifecycle.spawn(base);
      try {
        await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
        await expect(agentLifecycle.spawn(other)).rejects.toThrow('AGENT_RUNTIME_BINDING_CONFLICT');
        const same = agentLifecycle.spawn({ ...base, scope: { ...scope } });
        releaseBoot();
        const handle = await first;
        expect(await same).toBe(handle);
        expect(create).toHaveBeenCalledOnce();
        expect(handle.getRecord()?.scope).toMatchObject(scope);
        expect(await handle.ask('Only the original task')).toBe('original task result');
        expect(runtime.assertCurrent).toHaveBeenCalled();
        expect(ask).toHaveBeenCalledOnce();
      } finally {
        releaseBoot();
        await first.catch(() => undefined);
        await agentLifecycle.shutdown(agentId);
      }
    }
  );

  it('applies enforced hints consistently to new, concurrent and resident runtimes', async () => {
    vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'enforce');
    const agentId = 'resident-model-hint';
    vi.spyOn(providerDiscovery, 'discoverProviders').mockReturnValue([
      {
        provider: 'codex',
        installed: true,
        healthy: true,
        version: 'test',
        protocol: 'exec',
        models: ['gpt-5.6-luna', 'openai:gpt-6-sol'],
        capabilities: [],
      },
    ]);
    let releaseBoot!: () => void;
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const boot = vi.fn(() => bootGate);
    const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
      boot,
      ask: async () => ({ text: 'ok', stopReason: 'completed' }),
      shutdown: async () => {},
    });
    const options = (model_id: string): SpawnOptions => ({
      agentId,
      provider: 'codex',
      runtimeMetadata: {
        task_model_hint: { tier: 'standard', effort: 'medium', route_reason: 'test', model_id },
      },
    });
    const original = options('gpt-5.6-luna');
    const alias = options('openai:gpt-5.6-luna');
    const changed = options('openai:gpt-6-sol');
    const unavailable = options('unavailable');
    try {
      await expect(agentLifecycle.spawn(unavailable)).rejects.toThrow(
        'AGENT_SELECTION_MODEL_UNAVAILABLE'
      );
      await expect(
        agentLifecycle.spawn({
          ...original,
          provider: 'claude',
          runtimeMetadata: { ...original.runtimeMetadata, provider_strategy: 'strict' },
        })
      ).rejects.toThrow('AGENT_SELECTION_PROVIDER_UNAVAILABLE');
      expect(create).not.toHaveBeenCalled();
      const first = agentLifecycle.spawn(original);
      await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
      const matchingBoot = agentLifecycle.spawn(alias);
      const conflictingBoot = expect(agentLifecycle.spawn(changed)).rejects.toThrow(
        'AGENT_SELECTION_RUNTIME_CONFLICT'
      );
      releaseBoot();
      const handle = await first;
      await conflictingBoot;
      expect(await matchingBoot).toBe(handle);
      expect(await agentLifecycle.spawn(alias)).toBe(handle);
      await expect(agentLifecycle.spawn(unavailable)).rejects.toThrow(
        'AGENT_SELECTION_MODEL_UNAVAILABLE'
      );
      expect(handle.getRecord()?.modelId).toBe('gpt-5.6-luna');
      expect(create).toHaveBeenCalledOnce();
      agentRegistry.updateStatus(agentId, 'busy');
      await expect(agentLifecycle.spawn(changed)).rejects.toThrow(
        'AGENT_SELECTION_RUNTIME_CONFLICT'
      );
      agentRegistry.updateStatus(agentId, 'ready');
      const replacement = await agentLifecycle.spawn(changed);
      expect(replacement).not.toBe(handle);
      expect(replacement.getRecord()?.modelId).toBe('openai:gpt-6-sol');
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      releaseBoot();
      await agentLifecycle.shutdown(agentId);
      vi.unstubAllEnvs();
    }
  });

  it.each(['auto', 'preferred', 'adaptive'] as const)(
    'enforces the exact model across eligible %s fallback providers',
    async (mode) => {
      vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'enforce');
      const agentId = 'enforced-fallback-' + mode;
      const advertised = {
        installed: true,
        healthy: true,
        version: 'test',
        protocol: 'exec' as const,
      };
      vi.spyOn(providerDiscovery, 'discoverProviders').mockReturnValue([
        { ...advertised, provider: 'claude', models: ['different'], capabilities: ['code'] },
        { ...advertised, provider: 'codex', models: ['gpt-5.6-luna'], capabilities: ['code'] },
      ]);
      const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
        boot: async () => {},
        ask: async () => ({ text: 'ok', stopReason: 'completed' }),
        shutdown: async () => {},
      });
      const options: SpawnOptions = {
        agentId,
        provider: 'claude',
        runtimeMetadata: {
          ...(mode === 'adaptive'
            ? { provider_strategy: mode }
            : { requested_selection: { mode } }),
          required_capabilities: ['code'],
          task_model_hint: {
            model_id: 'openai:gpt-5.6-luna',
            tier: 'small',
            effort: 'low',
            route_reason: 'test',
          },
        },
      };
      try {
        for (const constraint of [
          { fallback_providers: ['another'] },
          { required_capabilities: ['unavailable'] },
          { requested_selection: { mode: 'fixed', provider: 'claude' } },
        ]) {
          await expect(
            agentLifecycle.spawn({
              ...options,
              runtimeMetadata: { ...options.runtimeMetadata, ...constraint },
            })
          ).rejects.toThrow(/AGENT_SELECTION_(MODEL_)?UNAVAILABLE/);
        }
        expect(create).not.toHaveBeenCalled();
        const handle = await agentLifecycle.spawn(options);
        expect(handle.getRecord()).toMatchObject({ provider: 'codex', modelId: 'gpt-5.6-luna' });
        expect(await agentLifecycle.spawn(options)).toBe(handle);
      } finally {
        await agentLifecycle.shutdown(agentId);
        vi.unstubAllEnvs();
      }
    }
  );

  it('serializes a delayed task rebind shutdown without letting stale handles tear down its replacement', async () => {
    const agentId = 'pending-rebind-shutdown';
    let releaseStop: () => void = () => {};
    let releaseBoot: () => void = () => {};
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const stopA = vi.fn(() => stopGate),
      stopB = vi.fn(async () => {});
    const bootB = vi.fn(() => bootGate);
    const scope = { tier: 'public' as const, mission_id: 'MSN-REBIND-SHUTDOWN', task_id: 'task-a' };
    const runtime = {
      binding: {
        scope,
        missionId: scope.mission_id,
        taskId: scope.task_id,
        capabilityProfile: 'explorer',
        externalEgress: 'allow',
      },
      assertCurrent: vi.fn(),
      assertComplete: vi.fn(),
    } as unknown as taskTools.TaskToolRuntime;
    vi.spyOn(taskTools, 'createRuntimeForTask').mockReturnValue(runtime);
    const create = vi
      .spyOn(execAdapterBridge, 'createAgentExecAdapter')
      .mockResolvedValueOnce({
        boot: async () => {},
        shutdown: stopA,
        ask: async () => ({ text: 'old result', stopReason: 'completed' }),
      })
      .mockResolvedValueOnce({
        boot: bootB,
        shutdown: stopB,
        ask: async () => ({ text: 'replacement result', stopReason: 'completed' }),
      });
    const base: SpawnOptions = {
      agentId,
      provider: 'codex',
      modelId: 'fixture',
      missionId: scope.mission_id,
      scope,
      runtimeMetadata: {
        skip_provider_resolution: true,
        work_item_id: 'work-a',
        lease_id: 'lease-a',
        capability_profile: 'explorer',
      },
    };
    const replacement: SpawnOptions = {
      ...base,
      runtimeMetadata: { ...base.runtimeMetadata, lease_id: 'lease-b' },
    };
    const oldHandle = await agentLifecycle.spawn(base);
    const rebind = agentLifecycle.spawn(replacement);
    try {
      await vi.waitFor(() => expect(stopA).toHaveBeenCalledOnce());
      const repeatedStop = agentLifecycle.shutdown(agentId);
      await expect(
        agentLifecycle.spawn({
          ...replacement,
          runtimeMetadata: { ...replacement.runtimeMetadata, lease_id: 'lease-c' },
        })
      ).rejects.toThrow('AGENT_RUNTIME_STOPPING');
      expect(stopA).toHaveBeenCalledOnce();
      releaseStop();
      await repeatedStop;
      await vi.waitFor(() => expect(bootB).toHaveBeenCalledOnce());
      await expect(
        agentLifecycle.spawn({
          ...replacement,
          runtimeMetadata: { ...replacement.runtimeMetadata, lease_id: 'lease-c' },
        })
      ).rejects.toThrow('AGENT_RUNTIME_BINDING_CONFLICT');
      const same = agentLifecycle.spawn(replacement);
      releaseBoot();
      const current = await rebind;
      expect(await same).toBe(current);
      await oldHandle.shutdown();
      expect(agentLifecycle.getHandle(agentId)).toBe(current);
      expect(stopB).not.toHaveBeenCalled();
      expect(await current.ask('Current task only')).toBe('replacement result');
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      releaseStop();
      releaseBoot();
      await rebind.catch(() => undefined);
      await agentLifecycle.shutdown(agentId);
    }
  });

  it('replaces prewarm and fresh task leases without retaining stale tool authority', async () => {
    const agentId = 'task-tool-rebind-agent';
    const boot = vi.fn(async () => {});
    const shutdown = vi.fn(async () => {});
    const runtime = {
      binding: { capabilityProfile: 'explorer' },
      assertCurrent: vi.fn(),
    } as unknown as taskTools.TaskToolRuntime;
    vi.spyOn(taskTools, 'createRuntimeForTask').mockImplementation((metadata) =>
      metadata.work_item_id ? runtime : undefined
    );
    const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
      boot,
      shutdown,
      ask: async () => ({ text: 'ok', stopReason: 'completed' }),
    });
    const base = {
      agentId,
      provider: 'codex' as const,
      modelId: 'fixture',
      runtimeMetadata: { skip_provider_resolution: true },
    };
    try {
      await agentLifecycle.spawn(base);
      const task = {
        ...base,
        runtimeMetadata: {
          ...base.runtimeMetadata,
          work_item_id: 'work-a',
          lease_id: 'lease-a',
          capability_profile: 'explorer',
        },
      };
      await agentLifecycle.spawn(task);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0].taskToolRuntime).toBe(runtime);
      agentRegistry.updateStatus(agentId, 'busy');
      await expect(
        agentLifecycle.spawn({
          ...task,
          runtimeMetadata: { ...task.runtimeMetadata, lease_id: 'lease-b' },
        })
      ).rejects.toThrow('AGENT_TASK_RUNTIME_BUSY');
      expect(create).toHaveBeenCalledTimes(2);
      agentRegistry.updateStatus(agentId, 'ready');
      await agentLifecycle.spawn({
        ...task,
        runtimeMetadata: { ...task.runtimeMetadata, lease_id: 'lease-b' },
      });
      expect(create).toHaveBeenCalledTimes(3);
      expect(shutdown).toHaveBeenCalledTimes(2);
    } finally {
      await agentLifecycle.shutdown(agentId);
    }
  });

  it('spawn issues a durable identity, binds the instance, and stamps the registry; shutdown releases the instance but keeps the identity', async () => {
    const agentId = 'ni01-wired-agent';
    await agentLifecycle.spawn({
      agentId,
      provider: 'agy',
      modelId: 'Gemini 3.6 Flash (Medium)',
      missionId: 'MSN-NI01-WIRE-001',
      runtimeMetadata: { skip_provider_resolution: true },
    });

    const nhiId = agentRegistry.getRuntimeIdentity(agentId);
    expect(nhiId).toMatch(
      /^kyberion:\/\/agent\/(?:_\/_|[a-z][a-z0-9-]*\/(?:_|[a-z][a-z0-9-]*))\/ni01-wired-agent$/
    );

    const identity = getAgentIdentity(nhiId!);
    expect(identity).not.toBeNull();
    expect(identity?.lifecycle_status).toBe('active');
    expect(identity?.affiliation.mission_id).toBe('MSN-NI01-WIRE-001');
    expect(identity?.runtime_instances?.map((entry) => entry.instance_id)).toEqual([agentId]);

    await agentLifecycle.shutdown(agentId);

    // Instance binding released; the durable identity survives until retired.
    const afterShutdown = getAgentIdentity(nhiId!);
    expect(afterShutdown?.lifecycle_status).toBe('active');
    expect(afterShutdown?.runtime_instances).toBeUndefined();
    expect(agentRegistry.get(agentId)).toBeUndefined();
  });

  it('spawn still succeeds when the identity ledger refuses the write (non-allowlisted context)', async () => {
    delete process.env.MISSION_ROLE; // resolveRole falls back to a non-allowlisted proc name
    const agentId = 'ni01-ungoverned-agent';
    const handle = await agentLifecycle.spawn({
      agentId,
      provider: 'agy',
      modelId: 'Gemini 3.6 Flash (Medium)',
      runtimeMetadata: { skip_provider_resolution: true },
    });
    expect(handle.agentId).toBe(agentId);

    // The canonical name is still stamped (deterministic derivation) but no
    // ledger record was created — NI-02 warn-mode surfaces such names later.
    const nhiId = agentRegistry.getRuntimeIdentity(agentId);
    expect(nhiId).toMatch(/ni01-ungoverned-agent$/);
    expect(getAgentIdentity(nhiId!)).toBeNull();

    await agentLifecycle.shutdown(agentId);
  });

  it('registers the propagated supervisor owner at runtime creation', async () => {
    const agentId = 'ni01-runtime-owner-agent';
    await agentLifecycle.spawn({
      agentId,
      provider: 'agy',
      modelId: 'Gemini 3.6 Flash (Medium)',
      missionId: 'MSN-NI01-RUNTIME-OWNER',
      runtimeOwnerId: 'agent-runtime-supervisor:request-1',
      runtimeOwnerType: 'agent-runtime-supervisor',
      runtimeMetadata: { skip_provider_resolution: true },
    });

    expect(runtimeSupervisor.get(agentId)).toMatchObject({
      ownerId: 'agent-runtime-supervisor:request-1',
      ownerType: 'agent-runtime-supervisor',
    });
    await agentLifecycle.shutdown(agentId);
  });
  it('launches, asks and restarts a fake adapter with the exact fixed model', async () => {
    const agentId = 'fixed-exact-adapter-agent';
    vi.spyOn(providerDiscovery, 'discoverProviders').mockReturnValue([
      {
        provider: 'codex',
        installed: true,
        healthy: true,
        version: 'test',
        protocol: 'exec',
        models: ['exact', 'alternative'],
        capabilities: ['terminal'],
        modelCapabilities: { exact: ['code'], alternative: ['code'] },
      },
    ]);
    const boot = vi.fn(async () => undefined);
    const ask = vi.fn(async () => ({ text: 'exact response', stopReason: 'completed' }));
    const shutdown = vi.fn(async () => undefined);
    vi.spyOn(execAdapterBridge, 'hasAgentExecAdapter').mockResolvedValue(true);
    const create = vi
      .spyOn(execAdapterBridge, 'createAgentExecAdapter')
      .mockResolvedValue({ boot, ask, shutdown });
    vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'advisory');
    try {
      const firstHandle = await agentLifecycle.spawn({
        agentId,
        provider: 'codex',
        modelId: 'exact',
        runtimeMetadata: {
          requested_selection: { mode: 'preferred', provider: 'codex', model_id: 'exact' },
          required_capabilities: ['code', 'terminal'],
        },
      });
      agentRegistry.updateStatus(agentId, 'busy');
      const handle = await agentLifecycle.spawn({
        agentId,
        provider: 'codex',
        modelId: 'alternative',
        runtimeMetadata: {
          requested_selection: {
            mode: 'fixed',
            agent_id: agentId,
            provider: 'codex',
            model_id: 'exact',
          },
          required_capabilities: ['code', 'terminal'],
          skip_provider_resolution: true,
          task_model_hint: {
            tier: 'large',
            effort: 'high',
            model_id: 'alternative',
            route_reason: 'test',
          },
        },
      });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'codex', modelId: 'exact' })
      );
      expect(boot).toHaveBeenCalledOnce();
      expect(handle).toBe(firstHandle);
      expect(shutdown).not.toHaveBeenCalled();
      expect(handle.getRecord()?.metadata?.requested_selection).toMatchObject({
        mode: 'fixed',
        model_id: 'exact',
      });
      await expect(
        agentLifecycle.spawn({
          agentId,
          provider: 'codex',
          modelId: 'alternative',
          runtimeMetadata: {
            requested_selection: { mode: 'fixed', provider: 'codex', model_id: 'alternative' },
            required_capabilities: ['code'],
          },
        })
      ).rejects.toThrow(/AGENT_SELECTION_RUNTIME_CONFLICT/);
      expect(shutdown).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledOnce();
      expect(await handle.ask('use the selected model')).toBe('exact response');
      expect(ask).toHaveBeenCalledWith('use the selected model', {
        signal: expect.any(AbortSignal),
      });
      expect(handle.getRecord()).toMatchObject({ provider: 'codex', modelId: 'exact' });
      await agentLifecycle.restart(agentId);
      expect(create).toHaveBeenCalledTimes(2);
      expect(
        create.mock.calls.every(
          ([request]) => request.provider === 'codex' && request.modelId === 'exact'
        )
      ).toBe(true);
    } finally {
      await agentLifecycle.shutdown(agentId);
      vi.unstubAllEnvs();
    }
  });

  it('cannot bypass explicit fixed availability using skip_provider_resolution', async () => {
    vi.spyOn(providerDiscovery, 'discoverProviders').mockReturnValue([]);
    await expect(
      agentLifecycle.spawn({
        agentId: 'fixed-unavailable-agent',
        provider: 'claude',
        modelId: 'exact',
        runtimeMetadata: {
          skip_provider_resolution: true,
          requested_selection: { mode: 'fixed', provider: 'claude', model_id: 'exact' },
          required_capabilities: [],
        },
      })
    ).rejects.toThrow(/AGENT_SELECTION_PROVIDER_UNAVAILABLE/);
    expect(ACPMediator.prototype.boot).not.toHaveBeenCalled();
    expect(agentRegistry.get('fixed-unavailable-agent')).toBeUndefined();
  });

  it('keeps fixed agent identity distinct from a provider target', async () => {
    await expect(
      agentLifecycle.spawn({
        agentId: 'actual-agent',
        provider: 'codex',
        modelId: 'exact',
        runtimeMetadata: { requested_selection: { mode: 'fixed', agent_id: 'different-agent' } },
      })
    ).rejects.toThrow(/AGENT_SELECTION_IDENTITY_CONFLICT/);
    expect(ACPMediator.prototype.boot).not.toHaveBeenCalled();
  });

  it('fails closed when a tool-less runtime is requested from a provider that cannot disable tools', async () => {
    await expect(
      agentLifecycle.spawn({
        agentId: 'lockdown-agy-agent',
        provider: 'agy',
        modelId: 'Gemini 3.6 Flash (Medium)',
        toolAccess: 'none',
        runtimeMetadata: { skip_provider_resolution: true },
      })
    ).rejects.toThrow(/TOOL_LOCKDOWN_UNSUPPORTED/);
    expect(ACPMediator.prototype.boot).not.toHaveBeenCalled();
    // Refused before registration: nothing is left behind.
    expect(agentRegistry.get('lockdown-agy-agent')).toBeUndefined();
  });

  it('cancels and removes an exec runtime when its dispatch deadline expires', async () => {
    const agentId = 'deadline-exec-agent';
    let signal: AbortSignal | undefined;
    const shutdown = vi.fn(async () => undefined);
    vi.spyOn(execAdapterBridge, 'hasAgentExecAdapter').mockResolvedValue(true);
    vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
      boot: vi.fn(async () => undefined),
      ask: vi.fn(async (_prompt, options) => {
        signal = options?.signal;
        return new Promise(() => {});
      }),
      shutdown,
    });
    const handle = await agentLifecycle.spawn({
      agentId,
      provider: 'codex',
      runtimeMetadata: { skip_provider_resolution: true },
    });
    vi.useFakeTimers();
    try {
      const assertion = expect(handle.ask('bounded task', { timeoutMs: 5 })).rejects.toThrow(
        'AGENT_TURN_TIMEOUT'
      );
      await vi.advanceTimersByTimeAsync(5);
      await assertion;
      expect(signal?.aborted).toBe(true);
      expect(shutdown).toHaveBeenCalledOnce();
      expect(agentRegistry.get(agentId)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when a tool-less runtime is requested on the pane backend', async () => {
    await expect(
      agentLifecycle.spawn({
        agentId: 'lockdown-pane-agent',
        provider: 'claude',
        runtimeBackend: 'pane',
        toolAccess: 'none',
        runtimeMetadata: { skip_provider_resolution: true },
      })
    ).rejects.toThrow(/TOOL_LOCKDOWN_UNSUPPORTED/);
    expect(agentRegistry.get('lockdown-pane-agent')).toBeUndefined();
  });

  it.each([
    ['agy (no verified read-only mode)', { provider: 'agy' }],
    ['the pane backend', { provider: 'claude', runtimeBackend: 'pane' as const }],
  ])('refuses a read-only runtime on %s instead of starting it writable', async (_label, extra) => {
    const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter');
    const agentId = `read-only-refused-${extra.provider}`;
    await expect(
      agentLifecycle.spawn({
        agentId,
        toolAccess: 'read-only',
        runtimeMetadata: { skip_provider_resolution: true },
        ...extra,
      })
    ).rejects.toThrow(/TOOL_READ_ONLY_UNSUPPORTED/);
    expect(create).not.toHaveBeenCalled();
    expect(ACPMediator.prototype.boot).not.toHaveBeenCalled();
    expect(agentRegistry.get(agentId)).toBeUndefined();
  });

  it('launches a read-only runtime through an exec bridge with readOnly set', async () => {
    const create = vi.spyOn(execAdapterBridge, 'createAgentExecAdapter').mockResolvedValue({
      boot: vi.fn(async () => undefined),
      ask: vi.fn(async () => ({ text: 'ok', stopReason: 'completed' })),
      shutdown: vi.fn(async () => undefined),
    });
    await agentLifecycle.spawn({
      agentId: 'read-only-claude-agent',
      provider: 'claude',
      toolAccess: 'read-only',
      runtimeMetadata: { skip_provider_resolution: true },
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'claude', readOnly: true })
    );
    expect(create.mock.calls[0]![0].taskToolRuntime).toBeUndefined();
    expect(agentRegistry.get('read-only-claude-agent')?.metadata?.tool_access).toBe('read-only');
  });

  it('recreates an idle runtime when only its read-only tool mode changes, in either direction', async () => {
    const shutdowns: string[] = [];
    const create = vi
      .spyOn(execAdapterBridge, 'createAgentExecAdapter')
      .mockImplementation(async (request) => ({
        boot: vi.fn(async () => undefined),
        ask: vi.fn(async () => ({ text: 'ok', stopReason: 'completed' })),
        shutdown: vi.fn(async () => {
          shutdowns.push(request.readOnly ? 'read-only' : 'default');
        }),
      }));
    const agentId = 'tool-mode-swap-agent';
    const spawnAs = (toolAccess?: 'read-only') =>
      agentLifecycle.spawn({
        agentId,
        provider: 'claude',
        ...(toolAccess ? { toolAccess } : {}),
        runtimeMetadata: { skip_provider_resolution: true },
      });
    await spawnAs('read-only');
    await spawnAs();
    await spawnAs('read-only');
    expect(create.mock.calls.map(([request]) => Boolean(request.readOnly))).toEqual([
      true,
      false,
      true,
    ]);
    expect(shutdowns).toEqual(['read-only', 'default']);
    expect(agentRegistry.get(agentId)?.metadata?.tool_access).toBe('read-only');
    await agentLifecycle.shutdown(agentId);
  });
});
