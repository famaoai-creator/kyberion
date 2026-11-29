import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { A2AMessage } from './a2a-bridge.js';
import AjvModule from 'ajv';
import * as addFormatsModule from 'ajv-formats';
import { compileSchemaFromPath } from '../schema-loader.js';

const mocks = vi.hoisted(() => {
  const warn = vi.fn();
  const info = vi.fn();
  const record = vi.fn();
  const get = vi.fn();
  const getRuntimeIdentity = vi.fn();
  const ensureAgentRuntime = vi.fn();
  const getAgentRuntimeHandle = vi.fn();
  const askAgentRuntime = vi.fn();
  const stopAgentRuntime = vi.fn();
  const refreshAgentRuntime = vi.fn();
  const ensureAgentRuntimeViaDaemon = vi.fn();
  const createSupervisorBackedAgentHandle = vi.fn();
  const askAgentRuntimeViaDaemon = vi.fn();
  const shutdownAgentRuntimeViaDaemon = vi.fn();
  const toSupervisorEnsurePayload = vi.fn();
  const getAgentManifest = vi.fn();
  const resolveAgentSelectionHints = vi.fn();
  const logAction = vi.fn();
  const appendConversationTurn = vi.fn();
  const readConversationHistory = vi.fn();
  const rehydrateConversation = vi.fn();
  const appendSupervisorEvent = vi.fn();
  const readMissionTeamSelectionDispatch = vi.fn();
  const reserveMissionTeamSelectionDispatch = vi.fn();
  return {
    warn,
    info,
    record,
    get,
    getRuntimeIdentity,
    ensureAgentRuntime,
    getAgentRuntimeHandle,
    askAgentRuntime,
    stopAgentRuntime,
    refreshAgentRuntime,
    ensureAgentRuntimeViaDaemon,
    createSupervisorBackedAgentHandle,
    askAgentRuntimeViaDaemon,
    shutdownAgentRuntimeViaDaemon,
    toSupervisorEnsurePayload,
    getAgentManifest,
    resolveAgentSelectionHints,
    logAction,
    appendConversationTurn,
    readConversationHistory,
    rehydrateConversation,
    appendSupervisorEvent,
    readMissionTeamSelectionDispatch,
    reserveMissionTeamSelectionDispatch,
  };
});
const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

vi.mock('../core.js', () => ({
  logger: {
    debug: vi.fn(),
    warn: mocks.warn,
    info: mocks.info,
  },
}));

vi.mock('../agent/agent-registry', () => ({
  agentRegistry: {
    get: mocks.get,
    getRuntimeIdentity: mocks.getRuntimeIdentity,
  },
}));

vi.mock('../mission/mission-team-selection.js', () => ({
  readMissionTeamSelectionDispatch: mocks.readMissionTeamSelectionDispatch,
  reserveMissionTeamSelectionDispatch: mocks.reserveMissionTeamSelectionDispatch,
}));

vi.mock('../agent/agent-runtime-supervisor.js', () => ({
  ensureAgentRuntime: mocks.ensureAgentRuntime,
  getAgentRuntimeHandle: mocks.getAgentRuntimeHandle,
  askAgentRuntime: mocks.askAgentRuntime,
  stopAgentRuntime: mocks.stopAgentRuntime,
  refreshAgentRuntime: mocks.refreshAgentRuntime,
  appendSupervisorEvent: mocks.appendSupervisorEvent,
}));

vi.mock('./a2a-conversation-store.js', () => ({
  appendConversationTurn: mocks.appendConversationTurn,
  readConversationHistory: mocks.readConversationHistory,
  rehydrateConversation: mocks.rehydrateConversation,
}));

vi.mock('../agent/agent-runtime-supervisor-client.js', async () => ({
  ...(await vi.importActual<typeof import('../agent/agent-runtime-supervisor-client.js')>(
    '../agent/agent-runtime-supervisor-client.js'
  )),
  ensureAgentRuntimeViaDaemon: mocks.ensureAgentRuntimeViaDaemon,
  createSupervisorBackedAgentHandle: mocks.createSupervisorBackedAgentHandle,
  askAgentRuntimeViaDaemon: mocks.askAgentRuntimeViaDaemon,
  shutdownAgentRuntimeViaDaemon: mocks.shutdownAgentRuntimeViaDaemon,
  refreshAgentRuntimeViaDaemon: vi.fn(async () => {
    throw new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED');
  }),
  toSupervisorEnsurePayload: mocks.toSupervisorEnsurePayload,
}));

vi.mock('../agent/agent-manifest', () => ({
  getAgentManifest: mocks.getAgentManifest,
  resolveAgentSelectionHints: mocks.resolveAgentSelectionHints,
  loadAgentManifests: vi.fn(),
}));

vi.mock('../governance/audit-chain', () => ({
  auditChain: {
    record: mocks.record,
  },
}));

vi.mock('../governance/governance-action-recorder.js', () => ({
  recordGovernanceAction: (agentId: string, operation: string, reason: string, violation = false) =>
    mocks.logAction(agentId, `${operation}:${reason}`, violation),
}));

// No vi.resetModules(): a2a-bridge and the secure-io / tier-guard / authority
// stack under it are imported once per file (the first `await import`; later
// ones hit the module cache). Re-importing that stack per test repeated its
// module initialisation every test (operations-hygiene-runbook §5). The
// a2aBridge singleton lives on globalThis; per-test state is reset through
// _resetA2ABridgeForTests() (handles, runtime contexts, per-agent semaphores),
// the mocks re-armed below, and the seams reset in the nested describes.
describe('a2a-bridge', () => {
  beforeEach(async () => {
    const { _resetA2ABridgeForTests } = await import('./a2a-bridge.js');
    _resetA2ABridgeForTests();
    // Reset, not just clear: queued mock*Once values and implementations a
    // test set must not leak into whichever test runs next.
    vi.resetAllMocks();
    mocks.getAgentRuntimeHandle.mockReturnValue(null);
    mocks.readMissionTeamSelectionDispatch.mockReturnValue(null);
    mocks.reserveMissionTeamSelectionDispatch.mockReturnValue(null);
    mocks.toSupervisorEnsurePayload.mockImplementation((payload: any) => payload);
    mocks.resolveAgentSelectionHints.mockImplementation((manifest: any) => ({
      provider: manifest.selection_hints?.preferred_provider || manifest.provider || 'gemini',
      modelId:
        manifest.selection_hints?.preferred_modelId || manifest.modelId || 'gemini-2.5-flash',
    }));
  });

  describe('explicit requested selection', () => {
    beforeEach(async () => {
      const discovery = await import('../provider/provider-discovery.js');
      vi.spyOn(discovery, 'discoverProviders').mockReturnValue([
        {
          provider: 'claude',
          installed: true,
          healthy: true,
          version: 'test',
          protocol: 'print-json',
          models: ['small', 'large'],
          capabilities: [],
          modelCapabilities: { small: ['conversation'], large: ['code'] },
        },
        {
          provider: 'codex',
          installed: true,
          healthy: true,
          version: 'test',
          protocol: 'exec',
          models: ['exact'],
          capabilities: [],
          modelCapabilities: { exact: ['code'] },
        },
      ]);
      mocks.getAgentManifest.mockReturnValue({
        provider: 'claude',
        modelId: 'small',
        systemPrompt: 'agent',
        capabilities: ['agent-tag-only'],
      });
      mocks.get.mockReturnValue(undefined);
      mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
      mocks.ensureAgentRuntime.mockResolvedValue({ ask: vi.fn(async () => 'ok') });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    function payload(
      requestedSelection: Record<string, unknown>,
      context: Record<string, unknown> = {}
    ) {
      return {
        context: {
          provider: 'codex',
          provider_model_id: 'exact',
          required_capabilities: ['code'],
          requested_selection: requestedSelection,
          selection_resolution: { status: 'resolved' },
          ...context,
        },
      };
    }

    it('carries independent fixed provider/model constraints and hard requirements into lifecycle metadata', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const selection = {
        mode: 'fixed',
        agent_id: 'planner-agent',
        provider: 'codex',
        model_id: 'exact',
      };
      await a2aBridge.ensureAgent('planner-agent', undefined, payload(selection));
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'planner-agent',
          provider: 'codex',
          modelId: 'exact',
          runtimeMetadata: expect.objectContaining({
            requested_selection: selection,
            required_capabilities: ['code'],
            selection_resolution: { status: 'resolved' },
          }),
        })
      );
      expect(
        mocks.ensureAgentRuntime.mock.calls[0][0].runtimeMetadata.skip_provider_resolution
      ).toBeUndefined();
    });

    it('preserves claimed task tool identity through supervisor spawn and separates fresh leases', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const context = {
        work_item_id: 'work-a',
        task_id: 'task-a',
        mission_id: 'MSN-A',
        capability_profile: 'explorer',
        lease_id: 'lease-a',
        execution_mode: 'workitem',
      };
      const request = payload({ mode: 'fixed', provider: 'codex' }, context);
      await a2aBridge.ensureAgent('planner-agent', undefined, request);
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeMetadata: expect.objectContaining(context),
        })
      );
      const harness = a2aBridge as unknown as {
        getRuntimeContextKey(input: typeof request): string;
      };
      const first = harness.getRuntimeContextKey(request);
      const next = harness.getRuntimeContextKey(
        payload({ mode: 'fixed', provider: 'codex' }, { ...context, lease_id: 'lease-b' })
      );
      expect(first).not.toBe(next);
    });

    it('does not turn a provider-only fixed constraint into a fixed model or agent identity', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      await a2aBridge.ensureAgent(
        'planner-agent',
        undefined,
        payload({ mode: 'fixed', provider: 'claude' })
      );
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'planner-agent',
          provider: 'claude',
          modelId: 'large',
          runtimeMetadata: expect.objectContaining({
            requested_selection: { mode: 'fixed', provider: 'claude' },
          }),
        })
      );
    });

    it('loads canonical fixed policy when a legacy producer omits selection metadata', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const selection = {
        mode: 'fixed',
        agent_id: 'planner-agent',
        provider: 'codex',
        model_id: 'exact',
      };
      mocks.readMissionTeamSelectionDispatch.mockReturnValue({
        team_role: 'planner',
        agent_id: 'planner-agent',
        status: 'assigned',
        provider: 'codex',
        modelId: 'exact',
        requested_selection: selection,
        required_capabilities: ['code'],
        selection_resolution: { source: 'requested', reason: 'fixed request' },
      });
      await a2aBridge.ensureAgent('planner-agent', undefined, {
        context: { mission_id: 'MSN-SELECTION-TEST', team_role: 'planner' },
      });
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'codex',
          modelId: 'exact',
          runtimeMetadata: expect.objectContaining({ requested_selection: selection }),
        })
      );
      expect(mocks.reserveMissionTeamSelectionDispatch).toHaveBeenCalledWith({
        executionRoute: 'agent_runtime',
        missionId: 'MSN-SELECTION-TEST',
        teamRole: 'planner',
        agentId: 'planner-agent',
        provider: 'codex',
        modelId: 'exact',
        expectedRequestedSelection: selection,
      });
      expect(mocks.reserveMissionTeamSelectionDispatch.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.ensureAgentRuntimeViaDaemon.mock.invocationCallOrder[0]
      );
    });

    it('rejects canonical fixed reviewer-to-planner fallback before provider preflight when legacy transport omits selection metadata', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const discovery = await import('../provider/provider-discovery.js');
      const resolution = await import('../agent/agent-provider-resolution.js');
      const resolveProvider = vi.spyOn(resolution, 'resolveAgentProviderTarget');
      mocks.readMissionTeamSelectionDispatch.mockReturnValue({
        team_role: 'reviewer',
        agent_id: 'reviewer-agent',
        status: 'assigned',
        provider: 'codex',
        modelId: 'exact',
        requested_selection: {
          mode: 'fixed',
          agent_id: 'reviewer-agent',
          provider: 'codex',
          model_id: 'exact',
        },
        required_capabilities: ['code'],
        selection_resolution: { source: 'requested', reason: 'Fixed independent reviewer.' },
      });

      await expect(
        a2aBridge.ensureAgent('planner-agent', undefined, {
          context: { mission_id: 'MSN-SELECTION-TEST', team_role: 'reviewer' },
        })
      ).rejects.toThrow(/AGENT_SELECTION_STALE/);

      expect(mocks.readMissionTeamSelectionDispatch).toHaveBeenCalledWith({
        missionId: 'MSN-SELECTION-TEST',
        teamRole: 'reviewer',
      });
      expect(resolveProvider).not.toHaveBeenCalled();
      expect(discovery.discoverProviders).not.toHaveBeenCalled();
      expect(mocks.getAgentManifest).not.toHaveBeenCalled();
      expect(mocks.reserveMissionTeamSelectionDispatch).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    });

    it('does not reserve a canonical launch when fixed model preflight fails', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      mocks.readMissionTeamSelectionDispatch.mockReturnValue({
        team_role: 'planner',
        agent_id: 'planner-agent',
        status: 'assigned',
        provider: 'codex',
        modelId: 'missing',
        requested_selection: { mode: 'fixed', provider: 'codex', model_id: 'missing' },
        required_capabilities: ['code'],
      });
      await expect(
        a2aBridge.ensureAgent('planner-agent', undefined, {
          context: { mission_id: 'MSN-SELECTION-TEST', team_role: 'planner' },
        })
      ).rejects.toThrow(/AGENT_SELECTION_MODEL_UNAVAILABLE/);
      expect(mocks.reserveMissionTeamSelectionDispatch).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntimeViaDaemon).not.toHaveBeenCalled();
    });

    it('does not dispatch when canonical reservation detects a changed selection', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      mocks.reserveMissionTeamSelectionDispatch.mockImplementation(() => {
        throw new Error('[MISSION_TEAM_SELECTION_STALE] changed');
      });
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload(
            { mode: 'fixed', provider: 'codex', model_id: 'exact' },
            {
              mission_id: 'MSN-SELECTION-TEST',
              team_role: 'planner',
            }
          )
        )
      ).rejects.toThrow(/MISSION_TEAM_SELECTION_STALE/);
      expect(mocks.ensureAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    });

    it('retains an otherwise matching runtime while lifecycle adopts a fixed contract', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const preferred = { mode: 'preferred', provider: 'codex', model_id: 'exact' };
      const record = {
        status: 'ready',
        provider: 'codex',
        modelId: 'exact',
        metadata: {
          requested_selection: preferred,
          required_capabilities: ['code'],
        },
      };
      const handle = { ask: vi.fn(), getRecord: () => record };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      await a2aBridge.ensureAgent('planner-agent', undefined, payload(preferred));
      mocks.getAgentRuntimeHandle.mockReturnValue(handle);
      mocks.get.mockReturnValue(record);
      await a2aBridge.ensureAgent(
        'planner-agent',
        undefined,
        payload({ ...preferred, mode: 'fixed' })
      );
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledTimes(2);
      expect(mocks.shutdownAgentRuntimeViaDaemon).not.toHaveBeenCalled();
    });

    it('rejects a changed fixed target without stopping an active runtime or reserving a launch', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const original = { mode: 'fixed', provider: 'codex', model_id: 'exact' };
      const record = {
        status: 'busy',
        provider: 'codex',
        modelId: 'exact',
        metadata: {
          requested_selection: original,
          required_capabilities: ['code'],
        },
      };
      const handle = { ask: vi.fn(), getRecord: () => record };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      await a2aBridge.ensureAgent('planner-agent', undefined, payload(original));
      mocks.getAgentRuntimeHandle.mockReturnValue(handle);
      mocks.get.mockReturnValue(record);
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload(
            { mode: 'fixed', provider: 'claude', model_id: 'large' },
            {
              mission_id: 'MSN-SELECTION-TEST',
              team_role: 'planner',
            }
          )
        )
      ).rejects.toThrow(/AGENT_SELECTION_RUNTIME_CONFLICT/);
      expect(mocks.shutdownAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      expect(mocks.stopAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.reserveMissionTeamSelectionDispatch).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledTimes(1);
    });

    it('does not call the explicit selection parser for a legacy payload without selection metadata', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const resolution = await import('../agent/agent-provider-resolution.js');
      const parse = vi.spyOn(resolution, 'parseAgentRequestedSelection').mockImplementation(() => {
        throw new Error('Legacy requests must not invoke the explicit selection parser');
      });
      await a2aBridge.ensureAgent('planner-agent', undefined, { text: 'legacy request' });
      expect(parse).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledOnce();
    });

    it('rejects malformed null selection instead of silently using legacy defaults', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      await expect(
        a2aBridge.ensureAgent('planner-agent', undefined, {
          context: { requested_selection: null },
        })
      ).rejects.toThrow(/AGENT_SELECTION_INVALID/);
    });

    it('rejects unknown fixed models before creating a runtime', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload({
            mode: 'fixed',
            provider: 'codex',
            model_id: 'unknown',
          })
        )
      ).rejects.toThrow(/AGENT_SELECTION_MODEL_UNAVAILABLE/);
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntimeViaDaemon).not.toHaveBeenCalled();
    });

    it('rejects fixed agent identity mismatches rather than deriving identity from provider', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload({
            mode: 'fixed',
            agent_id: 'codex',
            provider: 'codex',
          })
        )
      ).rejects.toThrow(/AGENT_SELECTION_IDENTITY_CONFLICT/);
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    });

    it('rechecks fixed availability before reusing a cached runtime', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const selection = { mode: 'fixed', provider: 'codex', model_id: 'exact' };
      const record = { status: 'ready', provider: 'codex', modelId: 'exact' };
      const handle = { ask: vi.fn(), getRecord: () => record };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      await a2aBridge.ensureAgent('planner-agent', undefined, payload(selection));
      mocks.getAgentRuntimeHandle.mockReturnValue(handle);
      mocks.get.mockReturnValue(record);
      const discovery = await import('../provider/provider-discovery.js');
      vi.mocked(discovery.discoverProviders).mockReturnValue([]);
      await expect(
        a2aBridge.ensureAgent('planner-agent', undefined, payload(selection))
      ).rejects.toThrow(/AGENT_SELECTION_PROVIDER_UNAVAILABLE/);
      expect(mocks.ensureAgentRuntime).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, 'auto', 'preferred'] as const)(
      'checks exact enforced models before A2A cache reuse with selection %s',
      async (mode) => {
        vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'enforce');
        const { a2aBridge } = await import('./a2a-bridge.js');
        const record = {
          status: 'ready',
          provider: 'claude',
          modelId: 'large',
          metadata: { requested_selection: mode && { mode }, required_capabilities: ['code'] },
        };
        const handle = { ask: vi.fn(), getRecord: () => record };
        mocks.getAgentManifest.mockReturnValue({
          provider: 'claude',
          modelId: 'small',
          capabilities: ['code'],
          systemPrompt: 'agent',
        });
        mocks.ensureAgentRuntime.mockResolvedValue(handle);
        const ensure = (model_id: string) =>
          a2aBridge.ensureAgent(
            'planner-agent',
            undefined,
            {
              context: {
                requested_selection: mode && { mode },
                required_capabilities: ['code'],
                task_model_hint: {
                  tier: 'standard',
                  effort: 'medium',
                  route_reason: 'test',
                  model_id,
                },
              },
            },
            'workitem:same-lease'
          );
        await ensure('large');
        mocks.get.mockReturnValue(record);
        mocks.getAgentRuntimeHandle.mockReturnValue(handle);
        expect(await ensure('large')).toBe(handle);
        await expect(ensure('unavailable')).rejects.toThrow('AGENT_SELECTION_MODEL_UNAVAILABLE');
        record.status = 'busy';
        await expect(ensure('exact')).rejects.toThrow('AGENT_SELECTION_RUNTIME_CONFLICT');
        expect(mocks.shutdownAgentRuntimeViaDaemon).not.toHaveBeenCalled();
        expect(mocks.stopAgentRuntime).not.toHaveBeenCalled();
        expect(mocks.ensureAgentRuntime).toHaveBeenCalledTimes(1);
      }
    );

    it('fails before dispatch when enforced task routing conflicts with a fixed model', async () => {
      vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'enforce');
      const { a2aBridge } = await import('./a2a-bridge.js');
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload(
            {
              mode: 'fixed',
              provider: 'codex',
              model_id: 'exact',
            },
            {
              task_model_hint: {
                tier: 'large',
                effort: 'high',
                model_id: 'large',
                route_reason: 'test',
              },
            }
          )
        )
      ).rejects.toThrow(/AGENT_SELECTION_ROUTING_CONFLICT/);
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    });

    it('fails enforced task routing that cannot be satisfied by a fixed provider', async () => {
      vi.stubEnv('KYBERION_TASK_MODEL_ROUTING', 'enforce');
      const { a2aBridge } = await import('./a2a-bridge.js');
      await expect(
        a2aBridge.ensureAgent(
          'planner-agent',
          undefined,
          payload(
            {
              mode: 'fixed',
              provider: 'codex',
            },
            {
              task_model_hint: {
                tier: 'large',
                effort: 'high',
                model_id: 'large',
                route_reason: 'test',
              },
            }
          )
        )
      ).rejects.toThrow(/AGENT_SELECTION_ROUTING_CONFLICT/);
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    });
  });

  it('signs and verifies messages', async () => {
    const { signA2AMessage, verifyA2ASignature } = await import('./a2a-bridge.js');
    const message = {
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-1',
        sender: 'kyberion:surface',
        receiver: 'agent-x',
        performative: 'request' as const,
      },
      payload: { text: 'hello' },
    };

    const signature = signA2AMessage(message);
    expect(signature).toHaveLength(64);
    expect(
      verifyA2ASignature({
        ...message,
        header: {
          ...message.header,
          signature,
        },
      })
    ).toBe(true);
  });

  it('rejects missing receivers and missing manifests', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');

    await expect(
      a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-1',
          sender: 'sender-x',
          performative: 'request',
        },
        payload: { text: 'hello' },
      })
    ).rejects.toThrow('A2A message missing receiver');

    mocks.getAgentManifest.mockReturnValue(undefined);
    await expect(a2aBridge.ensureAgent('missing-agent')).rejects.toThrow('no agent manifest found');
  });

  it('routes messages, auto-spawns allowed agents, and notifies response handlers', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockImplementation((agentId: string) =>
      agentId === 'codex-nerve'
        ? {
            provider: 'codex',
            modelId: 'gpt-5',
            systemPrompt: 'You are nerve',
            capabilities: ['delegate'],
          }
        : undefined
    );
    const handle = { ask: vi.fn(async (prompt: string) => `echo:${prompt}`) };
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
      agentId === 'codex-nerve' ? handle : null
    );
    mocks.askAgentRuntime.mockImplementation(
      async (_agentId: string, prompt: string) => `echo:${prompt}`
    );
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );
    mocks.get.mockImplementation((agentId: string) => {
      if (agentId === 'sender-x') return { status: 'ready' };
      if (agentId === 'codex-nerve') return { status: 'ready' };
      return undefined;
    });

    const envelope = {
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-1',
        sender: 'sender-x',
        receiver: 'kyberion:nerve:codex',
        conversation_id: 'CONV-1',
        performative: 'request' as const,
      },
      payload: { text: 'delegate this' },
    };
    const responses: unknown[] = [];
    a2aBridge.onResponse('sender-x', (response) => responses.push(response));

    const result = await a2aBridge.route(envelope);

    expect(mocks.ensureAgentRuntime).toHaveBeenCalled();
    expect(mocks.askAgentRuntime).toHaveBeenCalledWith(
      'codex-nerve',
      'delegate this',
      'a2a_bridge',
      expect.objectContaining({
        correlationId: expect.any(String),
      })
    );
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'a2a_route',
        result: 'completed',
      })
    );
    expect(mocks.logAction).toHaveBeenCalledWith('sender-x', 'a2a_route:codex-nerve', false);
    expect(result.header.sender).toBe('codex-nerve');
    expect(result.header.receiver).toBe('sender-x');
    expect(result.payload).toEqual({ text: 'echo:delegate this' });
    expect(responses).toHaveLength(1);
  });

  it('routes a bare surface handoff without holding it to the mission-task contract', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockImplementation((agentId: string) =>
      agentId === 'codex-nerve'
        ? { provider: 'codex', modelId: 'gpt-5', systemPrompt: 'You are nerve', capabilities: [] }
        : undefined
    );
    const handle = { ask: vi.fn(async (prompt: string) => `echo:${prompt}`) };
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
      agentId === 'codex-nerve' ? handle : null
    );
    mocks.askAgentRuntime.mockImplementation(
      async (_agentId: string, prompt: string) => `echo:${prompt}`
    );
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );
    mocks.get.mockImplementation((agentId: string) =>
      agentId === 'sender-x' || agentId === 'codex-nerve' ? { status: 'ready' } : undefined
    );

    await expect(
      a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-HANDOFF',
          sender: 'sender-x',
          receiver: 'kyberion:nerve:codex',
          conversation_id: 'CONV-HANDOFF',
          performative: 'request' as const,
        },
        payload: { intent: 'surface_handoff', text: 'hand over' },
      })
    ).resolves.toBeDefined();
    expect(mocks.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'a2a_task_contract_invalid' })
    );
    expect(mocks.askAgentRuntime).toHaveBeenCalled();
  });

  it('includes intent and context when routing structured payloads', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    const handle = { ask: vi.fn(async () => 'ok') };
    mocks.getAgentManifest.mockReturnValue({
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
      agentId === 'nerve-agent' ? handle : null
    );
    mocks.askAgentRuntime.mockResolvedValue('ok');
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );
    mocks.get.mockImplementation((agentId: string) => {
      if (agentId === 'sender-x' || agentId === 'nerve-agent') return { status: 'ready' };
      return undefined;
    });

    await a2aBridge.route({
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-CTX-1',
        sender: 'sender-x',
        receiver: 'nerve-agent',
        performative: 'request',
      },
      payload: {
        intent: 'request_marketing_material',
        task_model_hint: {
          tier: 'small',
          effort: 'low',
          model_id: 'openai:gpt-5.4-mini',
          route_reason: 'phase_kind=mechanical -> small/low',
        },
        objective: 'create a concise product brief',
        acceptance_criteria: ['brief is concise', 'brief is actionable'],
        expected_outputs: ['product brief markdown'],
        rationale: 'The requester needs a concise report',
        prior_decisions: ['Prefer summary-first output'],
        text: 'Kyberionの資料を作って欲しいんだけど可能かな？',
        context: {
          mission_id: 'MSN-A2A-1',
          team_role: 'mission-controller',
          channel: 'slack',
          execution_mode: 'conversation',
          correlation_id: 'corr-a2a-1',
          user_language: 'ja',
        },
      },
    });

    expect(mocks.askAgentRuntime).toHaveBeenCalledWith(
      'nerve-agent',
      expect.stringContaining('Objective: create a concise product brief'),
      'a2a_bridge',
      expect.objectContaining({
        correlationId: 'corr-a2a-1',
        taskModelHint: expect.objectContaining({
          model_id: 'openai:gpt-5.4-mini',
          tier: 'small',
          effort: 'low',
          route_reason: 'phase_kind=mechanical -> small/low',
        }),
      })
    );
    expect(mocks.askAgentRuntime.mock.calls[0][1]).toContain('Acceptance criteria:');
    expect(mocks.askAgentRuntime.mock.calls[0][1]).toContain('Expected outputs:');
    expect(mocks.askAgentRuntime.mock.calls[0][1]).toContain('Prior decisions:');

    expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeMetadata: expect.objectContaining({
          task_model_hint: expect.objectContaining({
            model_id: 'openai:gpt-5.4-mini',
            tier: 'small',
            effort: 'low',
            route_reason: 'phase_kind=mechanical -> small/low',
          }),
        }),
      })
    );
  });

  it('honors an explicit mission provider and model target over the agent manifest hint', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    const handle = { ask: vi.fn(async () => 'ok') };
    mocks.getAgentManifest.mockReturnValue({
      selection_hints: {
        preferred_provider: 'agy',
        preferred_modelId: 'Gemini 3.5 Flash (Medium)',
      },
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockReturnValue(null);
    mocks.askAgentRuntime.mockResolvedValue('ok');
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );
    mocks.get.mockReturnValue(undefined);

    await a2aBridge.route({
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-PROVIDER-TARGET-1',
        sender: 'kyberion:mission-orchestrator',
        receiver: 'planner-agent',
        performative: 'request',
      },
      payload: {
        intent: 'mission_task_execution',
        text: 'run the assigned mission task',
        context: {
          mission_id: 'MISSION-PROVIDER-TARGET-1',
          team_role: 'planner',
          execution_mode: 'task',
          provider: 'codex',
          provider_model_id: 'gpt-5.6-sol',
        },
      },
    });

    expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex',
        modelId: 'gpt-5.6-sol',
        runtimeMetadata: expect.objectContaining({
          provider_strategy: 'strict',
          skip_provider_resolution: true,
        }),
      })
    );
  });

  it('rejects structured task payloads that miss required contract fields', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockReturnValue({
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.ensureAgentRuntime.mockResolvedValue({ ask: vi.fn(async () => 'ok') });
    mocks.getAgentRuntimeHandle.mockReturnValue(null);
    mocks.get.mockReturnValue({ status: 'ready' });

    await expect(
      a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-BAD-1',
          sender: 'sender-x',
          receiver: 'nerve-agent',
          performative: 'request',
        },
        payload: {
          intent: 'request_marketing_material',
          text: 'Kyberionの資料を作って',
          context: {
            mission_id: 'MSN-1',
            execution_mode: 'conversation',
          },
        },
      })
    ).rejects.toThrow('A2A task contract validation failed');
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'a2a_task_contract_invalid',
        result: 'denied',
      })
    );
    expect(mocks.logAction).toHaveBeenCalledWith(
      'sender-x',
      'a2a_task_contract_invalid:system',
      true
    );
  });

  it('spawns conversation-mode agents inside a conversation sandbox cwd', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockReturnValue({
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    const handle = { ask: vi.fn(async () => 'ok') };
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
      agentId === 'nerve-agent' ? handle : null
    );
    mocks.askAgentRuntime.mockResolvedValue('ok');
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );
    mocks.get.mockReturnValue(undefined);

    await a2aBridge.route({
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-CWD-1',
        sender: 'sender-x',
        receiver: 'nerve-agent',
        performative: 'request',
      },
      payload: {
        intent: 'request_marketing_material',
        text: 'Kyberionのコンセプトを説明して',
        context: {
          mission_id: 'MSN-A2A-2',
          team_role: 'mission-controller',
          channel: 'slack',
          thread: '1773596301.435519',
          execution_mode: 'conversation',
        },
      },
    });

    expect(mocks.ensureAgentRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: expect.stringContaining(
          'active/shared/tmp/agent-runtime-roots/conversation/slack/1773596301.435519/nerve-agent'
        ),
      })
    );
  });

  it('denies invalid signatures and accepts unsigned internal senders', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockReturnValue({
      provider: 'gemini',
      modelId: 'gemini-1.5-pro',
      systemPrompt: 'agent',
      capabilities: [],
    });
    const handle = { ask: vi.fn(async () => 'ok') };
    mocks.ensureAgentRuntime.mockResolvedValue(handle);
    mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
    mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
      agentId === 'agent-y' ? handle : null
    );
    mocks.askAgentRuntime.mockResolvedValue('ok');
    mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
      new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
    );

    await expect(
      a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-2',
          sender: 'kyberion:gateway',
          receiver: 'agent-y',
          performative: 'request',
          signature: 'deadbeef',
        },
        payload: 'hello',
      })
    ).rejects.toThrow(/signature/);

    await expect(
      a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-3',
          sender: 'kyberion:gateway',
          receiver: 'agent-y',
          performative: 'request',
        },
        payload: 'hello',
      })
    ).resolves.toMatchObject({
      payload: { text: 'ok' },
    });
  });

  describe('performative handling', () => {
    function armRoutableAgent() {
      mocks.getAgentManifest.mockReturnValue({
        provider: 'gemini',
        modelId: 'gemini-1.5-pro',
        systemPrompt: 'agent',
        capabilities: [],
      });
      const handle = { ask: vi.fn(async () => 'ok') };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
      mocks.getAgentRuntimeHandle.mockImplementation((agentId: string) =>
        agentId === 'agent-y' ? handle : null
      );
      mocks.askAgentRuntime.mockResolvedValue('ok');
      mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
        new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
      );
    }
    function envelopeWith(performative: string) {
      const envelope = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-PERF',
          sender: 'kyberion:gateway',
          receiver: 'agent-y',
          conversation_id: 'CONV-PERF',
          correlation_id: 'CORR-PERF',
          performative,
        },
        payload: { text: 'do the thing' },
      } as unknown as A2AMessage;
      return envelope;
    }
    function expectNothingRan() {
      expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.ensureAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      expect(mocks.askAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.askAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      expect(mocks.appendConversationTurn).not.toHaveBeenCalled();
      expect(mocks.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'a2a_route' })
      );
    }

    it('declares the routable set as a subset of A2A_PERFORMATIVES', async () => {
      const { A2A_PERFORMATIVES, A2A_ROUTABLE_PERFORMATIVES } = await import('./a2a-bridge.js');
      expect([...A2A_ROUTABLE_PERFORMATIVES]).toEqual(['request', 'query', 'inform']);
      expect(Object.isFrozen(A2A_ROUTABLE_PERFORMATIVES)).toBe(true);
      for (const performative of A2A_ROUTABLE_PERFORMATIVES)
        expect(A2A_PERFORMATIVES).toContain(performative);
    });

    it.each([
      ['propose', 'propose'],
      ['accept', 'accept'],
      ['reject', 'reject'],
      ['result', 'result'],
      ['handoff', 'unknown'],
      ['REQUEST', 'unknown'],
      ['', 'unknown'],
      ['ECONNRESET', 'unknown'],
      ['socket hang up', 'unknown'],
    ])(
      'refuses performative %j before any spawn, turn or ask and audits it as %j',
      async (performative, recorded) => {
        const { a2aBridge, A2APerformativeNotRoutableError } = await import('./a2a-bridge.js');
        armRoutableAgent();

        const refusal = await a2aBridge.route(envelopeWith(performative)).then(
          () => undefined,
          (error: unknown) => error
        );

        expect(refusal).toBeInstanceOf(A2APerformativeNotRoutableError);
        expect((refusal as Error).message).toContain('[A2A_PERFORMATIVE_NOT_ROUTABLE]');
        expect((refusal as { code: string }).code).toBe('A2A_PERFORMATIVE_NOT_ROUTABLE');
        expect((refusal as { performative: string }).performative).toBe(recorded);
        expectNothingRan();
        expect(mocks.record).toHaveBeenCalledWith(
          expect.objectContaining({
            agentId: 'kyberion:gateway',
            action: 'a2a_performative_not_routable',
            operation: 'route',
            result: 'denied',
            correlationId: 'CORR-PERF',
            metadata: { receiver: 'agent-y', performative: recorded, signed: false },
          })
        );
        if (recorded === 'unknown') {
          // The caller's raw value reaches neither the error nor the audit record.
          const written = JSON.stringify([(refusal as Error).message, mocks.record.mock.calls]);
          if (performative) expect(written).not.toContain(performative);
        }
      }
    );

    it('does not count an unsigned refusal as a governance violation', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      armRoutableAgent();

      await expect(a2aBridge.route(envelopeWith('propose'))).rejects.toThrow(
        '[A2A_PERFORMATIVE_NOT_ROUTABLE]'
      );

      expect(mocks.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'a2a_performative_not_routable', result: 'denied' })
      );
      expect(mocks.logAction).not.toHaveBeenCalled();
    });

    it('counts a signed refusal as a governance violation of its sender', async () => {
      const { a2aBridge, signA2AMessage } = await import('./a2a-bridge.js');
      armRoutableAgent();
      const envelope = envelopeWith('propose');
      envelope.header.signature = signA2AMessage(envelope);

      await expect(a2aBridge.route(envelope)).rejects.toThrow('[A2A_PERFORMATIVE_NOT_ROUTABLE]');

      expectNothingRan();
      expect(mocks.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'a2a_performative_not_routable',
          result: 'denied',
          metadata: { receiver: 'agent-y', performative: 'propose', signed: true },
        })
      );
      expect(mocks.logAction).toHaveBeenCalledWith(
        'kyberion:gateway',
        'a2a_performative_not_routable:system',
        true
      );
    });

    it('refuses a missing or non-string performative', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      armRoutableAgent();
      for (const value of [undefined, 7]) {
        const envelope = envelopeWith('request');
        (envelope.header as { performative: unknown }).performative = value;
        await expect(a2aBridge.route(envelope)).rejects.toThrow('[A2A_PERFORMATIVE_NOT_ROUTABLE]');
      }
      expectNothingRan();
    });

    it('checks the signature before the performative, so a refusal is attributable', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      armRoutableAgent();
      const envelope = envelopeWith('propose');
      envelope.header.signature = 'deadbeef';
      await expect(a2aBridge.route(envelope)).rejects.toThrow(/signature/);
      expect(mocks.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'a2a_performative_not_routable' })
      );
    });

    it.each(['request', 'query', 'inform'])(
      'still routes performative %j',
      async (performative) => {
        const { a2aBridge } = await import('./a2a-bridge.js');
        armRoutableAgent();

        const result = await a2aBridge.route(envelopeWith(performative));

        expect(result.header.performative).toBe('result');
        expect(result.payload).toEqual({ text: 'ok' });
        expect(mocks.askAgentRuntime).toHaveBeenCalledTimes(1);
        expect(mocks.record).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'a2a_route',
            metadata: expect.objectContaining({ performative }),
          })
        );
        expect(mocks.record).not.toHaveBeenCalledWith(
          expect.objectContaining({ action: 'a2a_performative_not_routable' })
        );
      }
    );
  });

  it('prefers supervisor daemon for ensure and ask when available', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    const daemonHandle = { ask: vi.fn(async () => 'unused') };
    mocks.getAgentManifest.mockReturnValue({
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
      agent_id: 'nerve-agent',
      provider: 'gemini',
      model_id: 'gemini-2.5-pro',
      status: 'ready',
      session_id: 'sess-1',
    });
    mocks.createSupervisorBackedAgentHandle.mockReturnValue(daemonHandle);
    mocks.askAgentRuntimeViaDaemon.mockResolvedValue({
      text: 'daemon-ok',
      served_model: 'served-by-daemon',
    });
    mocks.get.mockImplementation((agentId: string) => {
      if (agentId === 'sender-x' || agentId === 'nerve-agent') return { status: 'ready' };
      return undefined;
    });

    const result = await a2aBridge.route({
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-DAEMON-1',
        sender: 'sender-x',
        receiver: 'nerve-agent',
        performative: 'request',
      },
      payload: { text: 'delegate this through daemon' },
    });

    expect(mocks.ensureAgentRuntimeViaDaemon).toHaveBeenCalledTimes(1);
    expect(mocks.createSupervisorBackedAgentHandle).toHaveBeenCalled();
    expect(mocks.askAgentRuntimeViaDaemon).toHaveBeenCalledWith({
      agentId: 'nerve-agent',
      prompt: 'delegate this through daemon',
      requestedBy: 'a2a_bridge',
      correlationId: expect.any(String),
    });
    expect(mocks.ensureAgentRuntime).not.toHaveBeenCalled();
    expect(result.payload).toEqual({ text: 'daemon-ok', served_model: 'served-by-daemon' });
  });

  it.each(['uncertain', 'remote-output-failure'] as const)(
    'never retries an accepted or uncertain daemon ask through a local provider: %s',
    async (kind) => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const { restoreSupervisorError } = await vi.importActual<
        typeof import('../agent/agent-runtime-supervisor-client.js')
      >('../agent/agent-runtime-supervisor-client.js');
      const original =
        kind === 'uncertain'
          ? new Error('supervisor_response_closed')
          : restoreSupervisorError(
              '[TASK_TOOL_OUTPUT_UNVERIFIED] Actual task output has not been verified'
            );
      const daemonHandle = { ask: vi.fn(async () => 'must not retry') };
      mocks.getAgentManifest.mockReturnValue({
        provider: 'gemini',
        modelId: 'gemini-2.5-pro',
        systemPrompt: 'agent',
        capabilities: ['delegate'],
      });
      mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
        agent_id: 'nerve-agent',
        provider: 'gemini',
        model_id: 'gemini-2.5-pro',
        status: 'ready',
        session_id: 'session-unknown',
      });
      mocks.createSupervisorBackedAgentHandle.mockReturnValue(daemonHandle);
      mocks.askAgentRuntimeViaDaemon.mockRejectedValue(original);
      mocks.get.mockImplementation((id: string) =>
        ['sender-x', 'nerve-agent'].includes(id) ? { status: 'ready' } : undefined
      );
      await expect(
        a2aBridge.route({
          a2a_version: '1.0',
          header: {
            msg_id: 'MSG-UNKNOWN',
            sender: 'sender-x',
            receiver: 'nerve-agent',
            performative: 'request',
          },
          payload: { text: 'single remote attempt' },
        })
      ).rejects.toBe(original);
      expect(mocks.askAgentRuntimeViaDaemon).toHaveBeenCalledTimes(1);
      expect(daemonHandle.ask).not.toHaveBeenCalled();
      expect(mocks.askAgentRuntime).not.toHaveBeenCalled();
    }
  );

  it('forwards a mission dispatch budget to the supervisor ask transport', async () => {
    const { a2aBridge } = await import('./a2a-bridge.js');
    mocks.getAgentManifest.mockReturnValue({
      provider: 'codex',
      modelId: 'gpt-5.6-luna',
      systemPrompt: 'agent',
      capabilities: ['delegate'],
    });
    mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
      agent_id: 'codex-nerve',
      provider: 'codex',
      model_id: 'gpt-5.6-luna',
      status: 'ready',
      session_id: 'sess-luna',
    });
    mocks.createSupervisorBackedAgentHandle.mockReturnValue({ ask: vi.fn() });
    mocks.askAgentRuntimeViaDaemon.mockResolvedValue({ text: 'task-result' });

    await a2aBridge.route({
      a2a_version: '1.0',
      header: {
        msg_id: 'MSG-DISPATCH-TIMEOUT-1',
        sender: 'sender-x',
        receiver: 'codex-nerve',
        performative: 'request',
      },
      payload: {
        intent: 'mission_task_execution',
        text: 'complete the bounded task',
        context: {
          mission_id: 'MSN-TIMEOUT',
          team_role: 'researcher',
          task_id: 'TASK-1',
          execution_mode: 'task',
          dispatch_timeout_ms: 180_000,
        },
      },
    });

    expect(mocks.askAgentRuntimeViaDaemon).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'codex-nerve',
        timeoutMs: 180_000,
      })
    );
  });

  it('emits a2a envelopes that satisfy the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(
      ajv,
      path.resolve(process.cwd(), 'knowledge/product/schemas/a2a-envelope.schema.json')
    );

    expect(
      validate({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-1',
          sender: 'sender-x',
          receiver: 'agent-y',
          performative: 'request',
        },
        payload: {
          text: 'hello',
        },
      }),
      JSON.stringify(validate.errors || [])
    ).toBe(true);
  });

  it('rejects invalid a2a envelopes', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(
      ajv,
      path.resolve(process.cwd(), 'knowledge/product/schemas/a2a-envelope.schema.json')
    );

    expect(
      validate({
        a2a_version: '2.0',
        header: {
          msg_id: 'MSG-1',
          sender: 'sender-x',
          performative: 'request',
        },
        payload: {},
      })
    ).toBe(false);
  });

  describe('NI-02 sender_nhi_id claim', () => {
    const savedSecret = process.env.KYBERION_A2A_SECRET;
    const savedActorMode = process.env.KYBERION_NHI_ACTOR;

    beforeEach(async () => {
      process.env.KYBERION_A2A_SECRET = 'ni02-bridge-test-secret';
      delete process.env.KYBERION_NHI_ACTOR;
      const { _resetA2ASecretCacheForTests } = await import('./a2a-envelope-signature.js');
      _resetA2ASecretCacheForTests();
    });

    afterEach(async () => {
      if (savedSecret === undefined) delete process.env.KYBERION_A2A_SECRET;
      else process.env.KYBERION_A2A_SECRET = savedSecret;
      if (savedActorMode === undefined) delete process.env.KYBERION_NHI_ACTOR;
      else process.env.KYBERION_NHI_ACTOR = savedActorMode;
      const { setNhiActorAuditSinkForTests, clearNhiActorVerificationCache } =
        await import('../agent/nhi-actor-verification.js');
      setNhiActorAuditSinkForTests(null);
      clearNhiActorVerificationCache();
      const { resetAgentIdentityServiceForTests } = await import('../agent/agent-identity.js');
      resetAgentIdentityServiceForTests();
      const { pathResolver } = await import('../path-resolver.js');
      const { safeExistsSync, safeRmSync } = await import('../secure-io.js');
      const tmpDir = pathResolver.rootResolve(`active/shared/tmp/ni02-bridge-tests-${process.pid}`);
      if (safeExistsSync(tmpDir)) safeRmSync(tmpDir, { recursive: true, force: true });
    });

    function baseRouteMocks(agentId: string) {
      mocks.getAgentManifest.mockReturnValue({
        provider: 'gemini',
        modelId: 'gemini-2.5-pro',
        systemPrompt: 'agent',
        capabilities: ['delegate'],
      });
      const handle = { ask: vi.fn(async () => 'ok') };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
      mocks.getAgentRuntimeHandle.mockImplementation((id: string) =>
        id === agentId ? handle : null
      );
      mocks.askAgentRuntime.mockResolvedValue('ok');
      mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
        new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
      );
      mocks.get.mockReturnValue({ status: 'ready' });
    }

    it('stamps the responder identity inside the signed response; tampering breaks verification', async () => {
      const { a2aBridge, verifyA2ASignature } = await import('./a2a-bridge.js');
      baseRouteMocks('nerve-agent');
      mocks.getRuntimeIdentity.mockImplementation((id: string) =>
        id === 'nerve-agent' ? 'kyberion://agent/ni02-org/nerve-agent' : undefined
      );

      const response = await a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI02-1',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request',
        },
        payload: { text: 'hello' },
      });

      expect(response.header.sender_nhi_id).toBe('kyberion://agent/ni02-org/nerve-agent');
      expect(verifyA2ASignature(response)).toBe(true);

      // Altering the claim after signing must break the signature.
      const tampered = {
        ...response,
        header: { ...response.header, sender_nhi_id: 'kyberion://agent/ni02-org/impostor' },
      };
      expect(verifyA2ASignature(tampered)).toBe(false);

      // Stripping the claim must break it too (claim is inside the HMAC).
      const stripped = { ...response, header: { ...response.header } };
      delete stripped.header.sender_nhi_id;
      expect(verifyA2ASignature(stripped)).toBe(false);
    });

    it('emits claim-less (still verifiable) envelopes when no identity is stamped in the registry', async () => {
      const { a2aBridge, verifyA2ASignature } = await import('./a2a-bridge.js');
      baseRouteMocks('nerve-agent');
      mocks.getRuntimeIdentity.mockReturnValue(undefined);

      const response = await a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI02-2',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request',
        },
        payload: { text: 'hello' },
      });

      expect(response.header.sender_nhi_id).toBeUndefined();
      expect(verifyA2ASignature(response)).toBe(true);
    });

    it('exposes the sender claim only when the signature is valid (extractVerifiedSenderNhiId)', async () => {
      const { signA2AMessage, extractVerifiedSenderNhiId } = await import('./a2a-bridge.js');
      const message = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI02-3',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request' as const,
          sender_nhi_id: 'kyberion://agent/ni02-org/worker-a',
        },
        payload: { text: 'hello' },
      };
      const signed = {
        ...message,
        header: { ...message.header, signature: signA2AMessage(message) },
      };
      expect(extractVerifiedSenderNhiId(signed)).toBe('kyberion://agent/ni02-org/worker-a');

      const tampered = {
        ...signed,
        header: { ...signed.header, sender_nhi_id: 'kyberion://agent/ni02-org/impostor' },
      };
      expect(extractVerifiedSenderNhiId(tampered)).toBeUndefined();
      expect(extractVerifiedSenderNhiId(message)).toBeUndefined(); // unsigned claim
    });

    it('rejects a retired sender identity under KYBERION_NHI_ACTOR=enforce with a typed error + audit event', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const { withExecutionContext } = await import('../authority.js');
      const identity = await import('../agent/agent-identity.js');
      const verification = await import('../agent/nhi-actor-verification.js');

      identity.resetAgentIdentityServiceForTests(
        `active/shared/tmp/ni02-bridge-tests-${process.pid}/agent-identities-${Date.now()}.jsonl`
      );
      const retired = withExecutionContext('mission_controller', () => {
        const record = identity.issueAgentIdentity({
          kind: 'agent',
          tenantSlug: 'ni02-tenant',
          organizationId: 'ni02-org',
          slug: 'retired-sender',
          accountableHumanId: 'human:founder',
        });
        return identity.retireAgentIdentity(record.nhi_id, 'ni02 test');
      });
      verification.clearNhiActorVerificationCache();
      const sinkEvents: unknown[] = [];
      verification.setNhiActorAuditSinkForTests((event) => sinkEvents.push(event));
      process.env.KYBERION_NHI_ACTOR = 'enforce';

      await expect(
        a2aBridge.route({
          a2a_version: '1.0',
          header: {
            msg_id: 'MSG-NI02-4',
            sender: 'kyberion:gateway',
            receiver: 'nerve-agent',
            performative: 'request',
            sender_nhi_id: retired.nhi_id,
          },
          payload: { text: 'hello' },
        })
      ).rejects.toThrow(verification.NhiActorPolicyError);

      expect(sinkEvents).toEqual([
        expect.objectContaining({
          action: 'nhi_actor_inactive',
          actor: retired.nhi_id,
          verdict: 'retired',
          context: 'a2a-bridge.route.sender_nhi_id',
          result: 'denied',
        }),
      ]);
    });
  });

  describe('NI-03 delegation_chain claim', () => {
    const savedSecret = process.env.KYBERION_A2A_SECRET;

    beforeEach(async () => {
      process.env.KYBERION_A2A_SECRET = 'ni03-bridge-test-secret';
      const { _resetA2ASecretCacheForTests } = await import('./a2a-envelope-signature.js');
      _resetA2ASecretCacheForTests();
    });

    afterEach(async () => {
      if (savedSecret === undefined) delete process.env.KYBERION_A2A_SECRET;
      else process.env.KYBERION_A2A_SECRET = savedSecret;
      const { _resetA2ASecretCacheForTests } = await import('./a2a-envelope-signature.js');
      _resetA2ASecretCacheForTests();
    });

    function baseRouteMocks(agentId: string) {
      mocks.getAgentManifest.mockReturnValue({
        provider: 'gemini',
        modelId: 'gemini-2.5-pro',
        systemPrompt: 'agent',
        capabilities: ['delegate'],
      });
      const handle = { ask: vi.fn(async () => 'ok') };
      mocks.ensureAgentRuntime.mockResolvedValue(handle);
      mocks.ensureAgentRuntimeViaDaemon.mockRejectedValue(new Error('offline'));
      mocks.getAgentRuntimeHandle.mockImplementation((id: string) =>
        id === agentId ? handle : null
      );
      mocks.askAgentRuntime.mockResolvedValue('ok');
      mocks.askAgentRuntimeViaDaemon.mockRejectedValue(
        new Error('[SUPERVISOR_PREASK_FAILED] method=health ECONNREFUSED')
      );
      mocks.get.mockReturnValue({ status: 'ready' });
    }

    function sampleChain() {
      return [
        {
          actor: 'kyberion://agent/ni03-org/mission-orchestrator',
          team_role: 'orchestrator',
          granted_scope: {},
          granted_at: '2026-07-26T00:00:00.000Z',
        },
        {
          actor: 'kyberion://agent/ni03-org/worker-a',
          team_role: 'implementer',
          granted_scope: { capability_tier: 'implementer' as const },
          granted_at: '2026-07-26T00:00:01.000Z',
        },
      ];
    }

    it('a signed chain survives route: validated on ingress, echoed inside the signed response, audited', async () => {
      const { a2aBridge, signA2AMessage, verifyA2ASignature, extractVerifiedDelegationChain } =
        await import('./a2a-bridge.js');
      const { serializeDelegationChain } = await import('../mission/delegation-chain.js');
      baseRouteMocks('nerve-agent');

      const chain = sampleChain();
      const message = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI03-1',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request' as const,
          delegation_chain: serializeDelegationChain(chain),
        },
        payload: { text: 'hello' },
      };
      const signed = {
        ...message,
        header: { ...message.header, signature: signA2AMessage(message) },
      };

      const response = await a2aBridge.route(signed);

      // Chain survived the round trip inside the signed result envelope.
      expect(response.header.delegation_chain).toBe(serializeDelegationChain(chain));
      expect(verifyA2ASignature(response)).toBe(true);
      expect(extractVerifiedDelegationChain(response)).toEqual(chain);

      // The a2a_route audit record attributes the routed work to the chain root.
      const routeRecord = mocks.record.mock.calls
        .map((call) => call[0])
        .find((entry) => entry.action === 'a2a_route');
      expect(routeRecord?.metadata).toMatchObject({
        delegation_root_actor: 'kyberion://agent/ni03-org/mission-orchestrator',
        delegation_chain_length: 2,
      });
    });

    it('tampering with the chain breaks the signature and hides the claim (extractVerifiedDelegationChain)', async () => {
      const { signA2AMessage, verifyA2ASignature, extractVerifiedDelegationChain } =
        await import('./a2a-bridge.js');
      const { serializeDelegationChain } = await import('../mission/delegation-chain.js');
      const chain = sampleChain();
      const message = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI03-2',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request' as const,
          delegation_chain: serializeDelegationChain(chain),
        },
        payload: { text: 'hello' },
      };
      const signed = {
        ...message,
        header: { ...message.header, signature: signA2AMessage(message) },
      };
      expect(extractVerifiedDelegationChain(signed)).toEqual(chain);

      const tamperedChain = sampleChain();
      tamperedChain[1].actor = 'kyberion://agent/ni03-org/impostor';
      const tampered = {
        ...signed,
        header: { ...signed.header, delegation_chain: serializeDelegationChain(tamperedChain) },
      };
      expect(verifyA2ASignature(tampered)).toBe(false);
      expect(extractVerifiedDelegationChain(tampered)).toBeUndefined();

      // Stripping a present chain also breaks the signature (claim is inside the HMAC).
      const stripped = { ...signed, header: { ...signed.header } };
      delete (stripped.header as { delegation_chain?: string }).delegation_chain;
      expect(verifyA2ASignature(stripped)).toBe(false);
    });

    it('chain-less envelopes stay byte-compatible: same signature with and without the (absent) field', async () => {
      const { signA2AMessage } = await import('./a2a-bridge.js');
      const legacy = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI03-3',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request' as const,
        },
        payload: { text: 'hello' },
      };
      const withUndefined = {
        ...legacy,
        header: { ...legacy.header, delegation_chain: undefined },
      };
      expect(signA2AMessage(withUndefined as never)).toBe(signA2AMessage(legacy));
    });

    it('rejects an attenuation-violating chain fail-closed before any dispatch', async () => {
      const { a2aBridge, signA2AMessage } = await import('./a2a-bridge.js');
      const { DelegationAttenuationError, serializeDelegationChain } =
        await import('../mission/delegation-chain.js');
      baseRouteMocks('nerve-agent');

      // Child (implementer) outranks its parent grant (explorer).
      const violating = sampleChain();
      violating[0].granted_scope = { capability_tier: 'explorer' as const };
      const message = {
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-NI03-4',
          sender: 'kyberion:gateway',
          receiver: 'nerve-agent',
          performative: 'request' as const,
          delegation_chain: serializeDelegationChain(violating),
        },
        payload: { text: 'hello' },
      };
      const signed = {
        ...message,
        header: { ...message.header, signature: signA2AMessage(message) },
      };

      await expect(a2aBridge.route(signed)).rejects.toThrow(DelegationAttenuationError);

      // Fail-closed BEFORE dispatch: the agent was never asked.
      expect(mocks.askAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.askAgentRuntimeViaDaemon).not.toHaveBeenCalled();
      const denial = mocks.record.mock.calls
        .map((call) => call[0])
        .find((entry) => entry.action === 'a2a_delegation_attenuation_violation');
      expect(denial?.result).toBe('denied');
    });

    it('rejects a malformed chain header fail-closed before any dispatch', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const { DelegationAttenuationError } = await import('../mission/delegation-chain.js');
      baseRouteMocks('nerve-agent');

      await expect(
        a2aBridge.route({
          a2a_version: '1.0',
          header: {
            msg_id: 'MSG-NI03-5',
            sender: 'kyberion:gateway',
            receiver: 'nerve-agent',
            performative: 'request',
            delegation_chain: '{not json[',
          },
          payload: { text: 'hello' },
        })
      ).rejects.toThrow(DelegationAttenuationError);
      expect(mocks.askAgentRuntime).not.toHaveBeenCalled();
      expect(mocks.askAgentRuntimeViaDaemon).not.toHaveBeenCalled();
    });
  });

  describe('AA-04 Conversation store and rehydration', () => {
    // Each test gets a ready nerve-agent runtime of its own instead of
    // inheriting the manifest / runtime mocks left by whichever test ran before.
    beforeEach(() => {
      const mockHandle = {
        agentId: 'nerve-agent',
        getRecord: () => ({ sessionId: 'sess-new' }),
      };
      mocks.getAgentManifest.mockReturnValue({
        provider: 'gemini',
        modelId: 'gemini-2.5-pro',
        systemPrompt: 'agent',
        capabilities: ['delegate'],
      });
      mocks.get.mockReturnValue({ status: 'ready' });
      mocks.getAgentRuntimeHandle.mockReturnValue(mockHandle);
      mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
        agent_id: 'nerve-agent',
        provider: 'gemini',
        session_id: 'sess-new',
      });
      mocks.createSupervisorBackedAgentHandle.mockReturnValue(mockHandle);
      mocks.readConversationHistory.mockReturnValue([]);
    });

    it('appends conversation turns and rehydrates on session change', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const mockHandle = {
        agentId: 'nerve-agent',
        getRecord: () => ({ sessionId: 'sess-new' }),
      };
      mocks.get.mockReturnValue({ status: 'ready' });
      mocks.getAgentRuntimeHandle.mockReturnValue(mockHandle);
      mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
        agent_id: 'nerve-agent',
        provider: 'gemini',
        session_id: 'sess-new',
      });
      mocks.createSupervisorBackedAgentHandle.mockReturnValue(mockHandle);
      mocks.askAgentRuntimeViaDaemon.mockResolvedValue({ text: 'gemini-ok' });

      // Mock conversation history with old session ID
      mocks.readConversationHistory.mockReturnValue([
        {
          sender: 'sender-x',
          receiver: 'nerve-agent',
          performative: 'request',
          prompt: 'hello',
          provider_session_id: 'sess-old',
        },
      ]);
      mocks.rehydrateConversation.mockReturnValue('REHYDRATE: ');

      const result = await a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-REHYDRATE-1',
          sender: 'sender-x',
          receiver: 'nerve-agent',
          performative: 'request',
          conversation_id: 'conv-123',
        },
        payload: { text: 'new prompt' },
      });

      expect(mocks.appendConversationTurn).toHaveBeenCalledTimes(2);
      expect(mocks.appendConversationTurn).toHaveBeenNthCalledWith(
        1,
        'conv-123',
        expect.objectContaining({
          prompt: 'new prompt',
        })
      );
      expect(mocks.rehydrateConversation).toHaveBeenCalledWith('conv-123');
      expect(result.payload.metadata.rehydrated).toBe(true);
      expect(mocks.askAgentRuntimeViaDaemon).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: 'REHYDRATE: new prompt',
        })
      );
    });

    it('rehydrates on AgentRuntimeCrashedError during ask', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const mockHandle = {
        agentId: 'nerve-agent',
        getRecord: () => ({ sessionId: 'sess-new' }),
      };
      mocks.get.mockReturnValue({ status: 'ready' });
      mocks.getAgentRuntimeHandle.mockReturnValue(mockHandle);
      mocks.ensureAgentRuntimeViaDaemon.mockResolvedValue({
        agent_id: 'nerve-agent',
        provider: 'gemini',
        session_id: 'sess-new',
      });
      mocks.createSupervisorBackedAgentHandle.mockReturnValue(mockHandle);

      const crashErr = new Error('crashed');
      crashErr.name = 'AgentRuntimeCrashedError';

      mocks.askAgentRuntimeViaDaemon
        .mockRejectedValueOnce(crashErr)
        .mockResolvedValueOnce({ text: 'recovered-ok' });

      mocks.readConversationHistory.mockReturnValue([]);
      mocks.rehydrateConversation.mockReturnValue('CRASH_RECOVERY: ');

      const result = await a2aBridge.route({
        a2a_version: '1.0',
        header: {
          msg_id: 'MSG-CRASH-1',
          sender: 'sender-x',
          receiver: 'nerve-agent',
          performative: 'request',
          conversation_id: 'conv-123',
        },
        payload: { text: 'try this' },
      });

      expect(result.payload.metadata.rehydrated).toBe(true);
      expect(mocks.appendSupervisorEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: 'a2a_conversation_rehydrated',
          conversation_id: 'conv-123',
        })
      );
    });

    it('rejects with AgentBusyError when daemon is overloaded', async () => {
      const { a2aBridge } = await import('./a2a-bridge.js');
      const busyErr = new Error('busy');
      (busyErr as any).errorDetail = { type: 'busy', retry_after_ms: 500 };
      mocks.askAgentRuntimeViaDaemon.mockRejectedValueOnce(busyErr);

      let thrown: any;
      try {
        await a2aBridge.route({
          a2a_version: '1.0',
          header: {
            msg_id: 'MSG-BUSY-1',
            sender: 'sender-x',
            receiver: 'nerve-agent',
            performative: 'request',
          },
          payload: { text: 'overload me' },
        });
      } catch (err: any) {
        thrown = err;
      }

      expect(thrown).toBeDefined();
      expect(thrown.name).toBe('AgentBusyError');
      expect(thrown.retryAfterMs).toBe(500);
    });
  });
});
